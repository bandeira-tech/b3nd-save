/// <reference lib="deno.ns" />
/**
 * `followStore` over a node whose `observe` the store's journal supplies
 * (`observeJournal`): it follows writes made through any client and in any
 * process, resumes from its resume point without a sweep, and sweeps only
 * when the stream says there is a gap: the first time, when the journal
 * has let go of the cursor, when the journal is behind it; and to finish a
 * sweep that was stopped. Held to `searchConformance` in `follow.test.ts`.
 */

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
} from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../clients/mod.ts";
import { BYTES_ENTITY } from "../entity.ts";
import type { EntityStore } from "../entity-store.ts";
import { journalled, observeJournal, seqKey } from "../journal.ts";
import { resumePoint, withObserve } from "../observe/mod.ts";
import { MemoryStore } from "../memory/mod.ts";
import { SqliteStore } from "../sqlite/store.ts";
import {
  changeOf,
  fileExecutor,
  JOURNAL_LAYOUT,
  journalEntry,
} from "../../tests/helpers/journal.ts";
import {
  type FollowBackfillResult,
  type Follower,
  type FollowOptions,
  type FollowPosition,
  type FollowRun,
  followStore,
} from "./follow.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const APP = JOURNAL_LAYOUT.scope;
const J = JOURNAL_LAYOUT.prefix;
/** The resume point after entry `seq`. */
const at = (seq: number) => resumePoint(`${APP}**`, seqKey(J, seq));

async function within<T>(p: Promise<T>, ms: number, what: () => string) {
  let timer: number | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${what()} did not happen in ${ms} ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function memoryJournal(retain: number) {
  const inner = new MemoryStore();
  await inner.provisionEntity(inner.entitySupport(BYTES_ENTITY));
  return journalled(inner, {
    journals: [JOURNAL_LAYOUT],
    entry: journalEntry,
    retain,
  });
}

const client = (store: EntityStore) =>
  new SaveClient(mapToBytes, BYTES_ENTITY, store);

/** A client over `store` whose observe the journal supplies. */
function observed(store: EntityStore, limit = 4): ProtocolInterfaceNode {
  const plain = client(store);
  return withObserve(
    plain,
    observeJournal({
      node: plain,
      journals: [JOURNAL_LAYOUT],
      changeOf,
      limit,
      poll: 5,
      nudge: null,
    }),
  );
}

async function put(
  node: ProtocolInterfaceNode,
  outputs: [string, string | null][],
) {
  const results = await node.receive(
    outputs.map(([uri, v]) => [uri, v === null ? null : encoder.encode(v)]),
  );
  const refused = results.find((r) => !r.accepted);
  if (refused) throw new Error(`refused: ${refused.error}`);
}

/** A target that keeps the last thing it was handed for each URI. */
function index() {
  const held = new Map<string, string | null>();
  const calls: Output[][] = [];
  return {
    held,
    calls,
    target: {
      receive(outputs: Output[]): Promise<ReceiveResult[]> {
        calls.push(outputs);
        for (const [uri, payload] of outputs) {
          held.set(
            uri,
            payload === null ? null : decoder.decode(payload as Uint8Array),
          );
        }
        return Promise.resolve(outputs.map(() => ({ accepted: true })));
      },
    },
  };
}

/** A backfill that lists the prefix and hands each record to `target`. */
function sweeping(
  store: ProtocolInterfaceNode,
  target: Pick<ProtocolInterfaceNode, "receive">,
  runs: FollowRun[],
) {
  return async (run: FollowRun): Promise<FollowBackfillResult> => {
    runs.push(run);
    const params = new URLSearchParams({
      fn: "find",
      limit: String(run.budget),
    });
    if (run.from !== undefined) params.set("cursor", run.from);
    const [[, page]] = await store.read([`${run.prefix}**?${params}`]);
    const answer = page as Output[];
    const slot = answer[answer.length - 1] as unknown as [
      string,
      { next: unknown },
    ];
    const rows = answer.slice(0, -1);
    if (rows.length > 0) await target.receive(rows);
    const done = rows.length === 0 || slot[1].next === null;
    return {
      mark: done ? null : rows[rows.length - 1][0],
      records: rows.length,
    };
  };
}

interface Run {
  follower: Follower;
  runs: FollowRun[];
  positions: FollowPosition[];
}

function follow(
  reader: ProtocolInterfaceNode,
  target: Pick<ProtocolInterfaceNode, "receive">,
  position: FollowPosition | null,
  extra: Partial<FollowOptions> = {},
): Run {
  const runs: FollowRun[] = [];
  const positions: FollowPosition[] = [];
  const follower = followStore({
    store: reader,
    prefix: APP,
    target,
    backfill: sweeping(reader, target, runs),
    position,
    savePosition: (p) => {
      positions.push(p);
      return Promise.resolve();
    },
    batch: 4,
    retry: 5,
    ...extra,
  });
  return { follower, runs, positions };
}

const caughtUp = (f: Follower) =>
  within(
    f.caughtUp(),
    10_000,
    () => `catching up (${JSON.stringify(f.lag())})`,
  );

/** What the store holds under APP, as text. */
async function holding(node: ProtocolInterfaceNode) {
  const [[, rows]] = await node.read([`${APP}**?fn=find`]);
  return new Map(
    (rows as Output[]).map((
      [uri, payload],
    ) => [uri, decoder.decode(payload as Uint8Array)]),
  );
}

/** The index agrees with the store: what it holds, and nothing deleted. */
function assertInStep(
  held: Map<string, string | null>,
  store: Map<string, string>,
) {
  const live = new Map([...held].filter(([, v]) => v !== null));
  assertEquals(
    [...live].sort(([a], [b]) => a < b ? -1 : 1),
    [...store].sort(([a], [b]) => a < b ? -1 : 1),
  );
}

Deno.test("follow journal - every knob of observeJournal is required; none has a default", () => {
  const full = {
    node: client(new MemoryStore()),
    journals: [JOURNAL_LAYOUT],
    changeOf,
    limit: 4,
    poll: 5,
    nudge: null,
  };
  for (
    const key of [
      "node",
      "journals",
      "changeOf",
      "limit",
      "poll",
      "nudge",
    ] as const
  ) {
    const partial: Partial<typeof full> = { ...full };
    delete partial[key];
    assertThrows(
      () => observeJournal(partial as typeof full),
      Error,
      key,
      `without ${key}`,
    );
  }
});

Deno.test("follow journal - a prefix no journal holds is refused; a narrower one is served", async () => {
  const store = await memoryJournal(100);
  const writer = client(store);
  const reader = observed(store);
  const stop = new AbortController();
  const iterate = (locator: string) =>
    reader.observe([locator], stop.signal)[Symbol.asyncIterator]();
  await assertRejects(
    () => iterate("mutable://other/**?cursor=").next(),
    Error,
    "no journal",
  );
  const narrow = iterate(`${APP}a/**?cursor=`);
  // A gap, then the resume point at the newest entry.
  assertEquals((await narrow.next()).value, [
    `${APP}a/**`,
    resumePoint(`${APP}a/**`, seqKey(J, 0)),
  ]);
  await put(writer, [[`${APP}b/1`, "b"], [`${APP}a/1`, "a"], [
    `${APP}a/1`,
    "A",
  ]]);
  // Only what lies under it, once per page.
  assertEquals((await narrow.next()).value, [
    `${APP}a/1`,
    resumePoint(`${APP}a/**`, seqKey(J, 3)),
  ]);
  stop.abort();
  await narrow.return?.();
});

Deno.test("follow journal - writes through two other clients are followed; observe sees neither", async () => {
  const store = await memoryJournal(1000);
  const a = client(store);
  const b = client(store);
  const reader = observed(store);
  const idx = index();
  const { follower } = follow(reader, idx.target, null);
  await caughtUp(follower);
  await Promise.all([
    put(a, [[`${APP}a/1`, "a1"], [`${APP}a/2`, "a2"]]),
    put(b, [[`${APP}b/1`, "b1"], [`${APP}b/2`, "b2"]]),
  ]);
  await put(b, [[`${APP}a/1`, null]]);
  await caughtUp(follower);
  assertInStep(idx.held, await holding(reader));
  assertEquals(idx.held.get(`${APP}a/1`), null);
  const lag = follower.lag();
  assertEquals(
    [lag.resumable, lag.sweeps, lag.sweepCause, lag.observing],
    [true, 1, null, true],
  );
  assertEquals(lag.resume, at(5));
  await follower.stop();

  // A client's own emitter saw none of it.
  const seen: string[] = [];
  const stop = new AbortController();
  const plain = client(store);
  const listening = (async () => {
    for await (const uris of plain.observe([`${APP}**`], stop.signal)) {
      seen.push(...uris);
    }
  })();
  await put(a, [[`${APP}a/3`, "a3"]]);
  await new Promise((r) => setTimeout(r, 10));
  stop.abort();
  await listening.catch(() => {});
  assertEquals(seen, []);
});

Deno.test("follow journal - two writer processes, followed from a third", async () => {
  // Left in the system's temporary directory, which the system clears.
  const dir = await Deno.makeTempDir({ prefix: "journal-follow-" });
  const path = `${dir}/shared.db`;
  const mine = fileExecutor(path);
  try {
    const sqlite = new SqliteStore("t", mine.executor);
    await sqlite.provisionEntity(sqlite.entitySupport(BYTES_ENTITY));
    const reader = observed(
      journalled(sqlite, {
        journals: [JOURNAL_LAYOUT],
        entry: journalEntry,
        retain: 1_000_000,
      }),
      50,
    );
    const idx = index();
    // Started first, on an empty store: everything after comes from the tail.
    const { follower, runs } = follow(reader, idx.target, null, { batch: 50 });
    await caughtUp(follower);
    const swept = runs.length;

    const writer = (tag: string) =>
      new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "-A",
          "tests/helpers/journal-writer.ts",
          path,
          `${APP}${tag}/`,
          "300",
          "7",
        ],
        cwd: new URL("../../", import.meta.url).pathname,
        stdout: "piped",
        stderr: "piped",
      }).output();
    const outs = await Promise.all([writer("one"), writer("two")]);
    const left = new Map<string, string | null>();
    for (const out of outs) {
      const err = decoder.decode(out.stderr);
      assert(out.success, `a writer failed: ${err}`);
      for (
        const [uri, v] of Object.entries(
          JSON.parse(decoder.decode(out.stdout)) as Record<
            string,
            string | null
          >,
        )
      ) left.set(uri, v);
    }
    await caughtUp(follower);
    const lag = follower.lag();
    await follower.stop();

    // Both writers' records, as they left them, and no sweep since the first.
    assertEquals(runs.length, swept);
    assertEquals(lag.sweeps, 1);
    for (const [uri, v] of left) assertEquals(idx.held.get(uri), v, uri);
    assertInStep(idx.held, await holding(reader));
    // 2 writers × (300 writes + 60 deletes), one gap-free sequence.
    assertEquals(lag.resume, at(720));
  } finally {
    mine.close();
  }
});

Deno.test("follow journal - a restart resumes from the cursor: no sweep, only what changed", async () => {
  const store = await memoryJournal(1000);
  const writer = client(store);
  const reader = observed(store);
  await put(
    writer,
    Array.from({ length: 40 }, (_, i) => [`${APP}n/${i}`, `v${i}`]),
  );
  const first = index();
  const one = follow(reader, first.target, null);
  await caughtUp(one.follower);
  assert(one.runs.length > 0, "the first start sweeps");
  await one.follower.stop();
  const saved = one.positions[one.positions.length - 1];
  assertEquals(saved, { resume: at(40), sweeping: false, sweepMark: null });

  // While no follower runs: rewrites, new records, deletes.
  await put(writer, [[`${APP}n/3`, "three"], [`${APP}n/40`, "new"]]);
  await put(writer, [[`${APP}n/7`, null], [`${APP}n/3`, "again"]]);

  const second = index();
  const two = follow(reader, second.target, saved);
  await caughtUp(two.follower);
  const lag = two.follower.lag();
  await two.follower.stop();
  assertEquals(two.runs, [], "the restart did not sweep");
  assertEquals([lag.sweeps, lag.sweepCause], [0, null]);
  assertEquals(
    [...second.held].sort(),
    [
      [`${APP}n/3`, "again"],
      [`${APP}n/40`, "new"],
      [`${APP}n/7`, null],
    ],
  );
  assertEquals(lag.resume, at(44));
});

Deno.test("follow journal - a cursor older than retention sweeps everything", async () => {
  const store = await memoryJournal(5);
  const writer = client(store);
  const reader = observed(store);
  await put(
    writer,
    Array.from({ length: 10 }, (_, i) => [`${APP}n/${i}`, `v${i}`]),
  );
  const idx = index();
  const one = follow(reader, idx.target, null);
  await caughtUp(one.follower);
  await one.follower.stop();
  const saved = one.positions[one.positions.length - 1];

  // More changes while stopped than the journal keeps, a delete among them.
  for (let i = 0; i < 8; i++) await put(writer, [[`${APP}m/${i}`, `m${i}`]]);
  await put(writer, [[`${APP}n/0`, null]]);

  const two = follow(reader, idx.target, saved);
  await caughtUp(two.follower);
  const lag = two.follower.lag();
  const sawCause = two.positions.find((p) => p.sweeping);
  await two.follower.stop();
  assert(two.runs.length > 0, "a sweep ran");
  assertEquals(two.runs[0].from, undefined, "from the head");
  assertEquals(lag.sweeps, 1);
  assert(sawCause, "the sweep was saved as owed before it ran");
  assertEquals(lag.sweepCause, null);
  assertEquals(lag.resume, at(19));
  // The sweep lists what is; the delete before retention is the backfill's
  // to take out (a strategy's backfill removes what the store no longer
  // holds). What the journal still had is handed on.
  assertEquals(idx.held.get(`${APP}n/0`), null);
  for (let i = 0; i < 8; i++) {
    assertEquals(idx.held.get(`${APP}m/${i}`), `m${i}`);
  }
});

Deno.test("follow journal - a journal behind the cursor sweeps everything", async () => {
  const store = await memoryJournal(100);
  const writer = client(store);
  const reader = observed(store);
  await put(writer, [[`${APP}n/1`, "one"], [`${APP}n/2`, "two"]]);
  const idx = index();
  // A cursor from a journal that is not this one.
  const { follower, runs } = follow(reader, idx.target, {
    resume: at(500),
    sweeping: false,
    sweepMark: null,
  });
  await caughtUp(follower);
  const lag = follower.lag();
  await follower.stop();
  assert(runs.length > 0);
  assertEquals(lag.sweeps, 1);
  assertEquals(lag.resume, at(2));
  assertInStep(idx.held, await holding(reader));
});

Deno.test("follow journal - a sweep stopped midway goes on from its mark, once", async () => {
  const store = await memoryJournal(1000);
  const writer = client(store);
  const reader = observed(store);
  await put(
    writer,
    Array.from(
      { length: 20 },
      (_, i) => [`${APP}n/${String(i).padStart(2, "0")}`, `v${i}`],
    ),
  );
  const idx = index();
  let calls = 0;
  let stopped: Promise<void> | null = null;
  const one: Run = follow(reader, idx.target, null, {
    backfill: async (run) => {
      const out = await sweeping(reader, idx.target, one.runs)(run);
      if (++calls === 2) stopped = one.follower.stop();
      return out;
    },
  });
  await within(
    (async () => {
      while (stopped === null) await new Promise((r) => setTimeout(r, 1));
      await stopped;
    })(),
    10_000,
    () => "stopping mid-sweep",
  );
  const saved = one.positions[one.positions.length - 1];
  assertEquals(saved.sweeping, true);
  assertEquals(saved.sweepMark, `${APP}n/07`);
  assertEquals(saved.resume, at(20));

  // Behind the mark and past it, while stopped.
  await put(writer, [[`${APP}n/01`, "early"], [`${APP}n/15`, "late"]]);
  await put(writer, [[`${APP}n/02`, null]]);

  const two = follow(reader, idx.target, saved);
  await caughtUp(two.follower);
  const lag = two.follower.lag();
  await two.follower.stop();
  assertEquals(two.runs[0].from, `${APP}n/07`, "on from the mark");
  assertEquals(
    two.runs.filter((r) => r.from === undefined).length,
    0,
    "never back to the head",
  );
  assertEquals(lag.sweeps, 1);
  assertInStep(idx.held, await holding(reader));
  assertEquals(idx.held.get(`${APP}n/01`), "early");
  assertEquals(idx.held.get(`${APP}n/02`), null);
});
