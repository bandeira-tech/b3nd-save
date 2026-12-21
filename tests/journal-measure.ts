/**
 * What a follower's restart costs, sweeping and from the journal, on a
 * SQLite file holding N records kept in step by FTS5:
 *
 *   1. write N records through a journalled store (and, beside it, the
 *      same N through a plain one, for what the journal adds to a write);
 *   2. the first follow: no position, so it sweeps everything;
 *   3. stop, change K records (rewrites and deletes), restart from the
 *      saved position: the journal is tailed from the cursor;
 *   4. change K more, restart sweeping (observing the client's emitter,
 *      which refuses a cursor, so the follower sweeps the whole prefix on
 *      every start).
 *
 * Rows are every row the follower's SQLite connection handed back (the
 * records, the journal, the FTS tables), counted at the executor. The
 * writers write through a connection of their own.
 *
 *     deno run -A tests/journal-measure.ts [records…] [--changes K]
 */

import type { Output } from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../src/clients/mod.ts";
import { BYTES_ENTITY } from "../src/entity.ts";
import { journalled, observeJournal } from "../src/journal.ts";
import { withObserve } from "../src/observe/mod.ts";
import { SqliteStore } from "../src/sqlite/store.ts";
import {
  alreadyKept,
  type Follower,
  type FollowPosition,
  followStore,
} from "../src/search/follow.ts";
import {
  backfillFts,
  ftsSearch,
  provisionFtsSearch,
} from "../src/search/fts5.ts";
import { jsonText } from "../src/search/text.ts";
import {
  changeOf,
  fileExecutor,
  JOURNAL_LAYOUT,
  journalEntry,
} from "./helpers/journal.ts";

const args = [...Deno.args];
const at = args.indexOf("--changes");
const CHANGES = at >= 0 ? Number(args.splice(at, 2)[1]) : 100;
const SIZES = args.length > 0 ? args.map(Number) : [16_000, 160_000];
const APP = JOURNAL_LAYOUT.scope;
const RETAIN = 10_000;
const BATCH = 500;
const encoder = new TextEncoder();

const WORDS = [
  "dentist",
  "invoice",
  "garden",
  "rehearsal",
  "visit",
  "follow",
  "insurance",
  "kitchen",
  "school",
  "payment",
  "travel",
  "notes",
];

function uriOf(i: number): string {
  return `${APP}orgs/o${i % 10}/u${i % 97}/notes/${String(i).padStart(7, "0")}`;
}

function noteOf(i: number, round: number): Uint8Array {
  const title = `${WORDS[i % WORDS.length]} ${WORDS[(i * 7) % WORDS.length]}`;
  return encoder.encode(JSON.stringify({ title, body: `round ${round} ${i}` }));
}

async function write(client: SaveClient, n: number): Promise<number> {
  const began = performance.now();
  for (let i = 0; i < n; i += BATCH) {
    const outputs: Output[] = [];
    for (let k = i; k < Math.min(n, i + BATCH); k++) {
      outputs.push([uriOf(k), noteOf(k, 0)]);
    }
    const results = await client.receive(outputs);
    if (results.some((r) => !r.accepted)) throw new Error("a write refused");
  }
  return performance.now() - began;
}

/** K changes spread over the corpus: four rewrites to one delete. */
async function change(client: SaveClient, n: number, round: number) {
  const outputs: Output[] = [];
  for (let c = 0; c < CHANGES; c++) {
    const i = Math.floor(((c + 0.5) * n) / CHANGES + round) % n;
    outputs.push([uriOf(i), c % 5 === 4 ? null : noteOf(i, round)]);
  }
  const results = await client.receive(outputs);
  if (results.some((r) => !r.accepted)) throw new Error("a change refused");
}

interface Cost {
  ms: number;
  rows: number;
  runs: number;
  sweeps: number;
}

async function run(
  start: () => { follower: Follower; runs: () => number },
  rows: { read: number },
): Promise<Cost> {
  const before = rows.read;
  const began = performance.now();
  const { follower, runs } = start();
  await follower.caughtUp();
  const ms = performance.now() - began;
  const lag = follower.lag();
  await follower.stop();
  if (lag.lastError) throw new Error(lag.lastError);
  return { ms, rows: rows.read - before, runs: runs(), sweeps: lag.sweeps };
}

async function measure(n: number) {
  // Left in the system's temporary directory, which the system clears.
  const dir = await Deno.makeTempDir({ prefix: "journal-measure-" });
  const path = `${dir}/records.db`;
  const writerSide = fileExecutor(path);
  const followerSide = fileExecutor(path);
  const plainSide = fileExecutor(`${dir}/plain.db`);
  try {
    const sqlite = new SqliteStore("t", writerSide.executor);
    await sqlite.provisionEntity(sqlite.entitySupport(BYTES_ENTITY));
    const writer = new SaveClient(
      mapToBytes,
      BYTES_ENTITY,
      journalled(sqlite, {
        journals: [JOURNAL_LAYOUT],
        entry: journalEntry,
        retain: RETAIN,
      }),
    );
    const plainStore = new SqliteStore("t", plainSide.executor);
    await plainStore.provisionEntity(plainStore.entitySupport(BYTES_ENTITY));
    const plain = new SaveClient(mapToBytes, BYTES_ENTITY, plainStore);

    const journalMs = await write(writer, n);
    const plainMs = await write(plain, n);

    // The follower's side: its own connection, the FTS index beside.
    const { executor, rows } = followerSide;
    provisionFtsSearch(executor, "t_search", { prefixes: [], times: false });
    const reader = new SaveClient(
      mapToBytes,
      BYTES_ENTITY,
      new SqliteStore("t", executor),
    );
    const options = {
      executor,
      textOf: jsonText,
      timeOf: null,
      scope: [APP],
      table: "t_search",
      receive: "index" as const,
      deadlineMs: 30_000,
      batch: 40,
      cost: null,
    };
    const common = () => {
      let runs = 0;
      return {
        count: () => runs,
        knobs: {
          prefix: APP,
          target: ftsSearch(alreadyKept(reader, APP), options),
          backfill: (r: { from?: string; budget: number }) => {
            runs++;
            return backfillFts(reader, options, {
              from: r.from,
              budget: r.budget,
            });
          },
          batch: BATCH,
          retry: 100,
        },
      };
    };
    let position: FollowPosition | null = null;
    const journalReader = withObserve(
      reader,
      observeJournal({
        node: reader,
        journals: [JOURNAL_LAYOUT],
        changeOf,
        limit: BATCH,
        poll: 50,
        nudge: null,
      }),
    );
    const fromJournal = () => {
      const c = common();
      const follower = followStore({
        ...c.knobs,
        store: journalReader,
        position,
        savePosition: (p) => {
          position = p;
          return Promise.resolve();
        },
      });
      return { follower, runs: c.count };
    };
    const sweeping = () => {
      const c = common();
      const follower = followStore({
        ...c.knobs,
        store: reader,
        position: null,
        savePosition: () => Promise.resolve(),
      });
      return { follower, runs: c.count };
    };

    const first = await run(fromJournal, rows);
    await change(writer, n, 1);
    const resumed = await run(fromJournal, rows);
    await change(writer, n, 2);
    const swept = await run(sweeping, rows);
    return { n, journalMs, plainMs, first, resumed, swept };
  } finally {
    writerSide.close();
    followerSide.close();
    plainSide.close();
  }
}

const fmt = (ms: number) => `${ms.toFixed(0)} ms`;
console.log(
  `restart cost, FTS5 over a SQLite file; ${CHANGES} changes while stopped; ` +
    `batch ${BATCH}; journal keeps ${RETAIN}\n`,
);
for (const n of SIZES) {
  const r = await measure(n);
  console.log(`## ${n.toLocaleString("en")} records`);
  console.log(
    `write N: ${fmt(r.plainMs)} plain, ${fmt(r.journalMs)} journalled ` +
      `(${(r.journalMs / r.plainMs).toFixed(2)}x)`,
  );
  console.log("| follow | ms | rows read | backfill runs | sweeps |");
  console.log("| --- | --: | --: | --: | --: |");
  for (
    const [name, c] of [
      ["first start (sweeps)", r.first],
      ["restart, journal", r.resumed],
      ["restart, sweep", r.swept],
    ] as const
  ) {
    console.log(
      `| ${name} | ${c.ms.toFixed(1)} | ${
        c.rows.toLocaleString("en")
      } | ${c.runs} | ${c.sweeps} |`,
    );
  }
  console.log();
}
