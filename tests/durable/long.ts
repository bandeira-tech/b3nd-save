/**
 * Long addresses, for the checks `worker.ts` runs in `workerd`.
 *
 * Durable Object SQLite refuses a `LIKE` or `GLOB` pattern over about 50
 * bytes, and real addresses are longer than that: an account root alone
 * can be 70 bytes and more (a segment of `u-` and 64 hex characters). A
 * shape here names how the corpus of `searchConformance` is laid out, so
 * the same check runs over addresses of that length:
 *
 *   - `p70`, `p100`, `p120`: the literal prefix every record lies under
 *     (where the corpus has `mutable://app/orgs/`) is 70, 100 or 120
 *     bytes, and so is the prefix its journal is kept under;
 *   - `seg66`: the literal segment after the corpus's two holes (where it
 *     has `notes`) is 66 characters, `u-` and 64 hex;
 *   - `p120seg66`: both.
 *
 * `out` writes a corpus URI or locator as the node under test is asked
 * it, and `back` reads one of the node's as the corpus wrote it. The
 * check itself is not changed: it asks what it always asks.
 *
 * The checks (`longSearch`, `longFill`, `longJournal`) take the storage
 * they run on: a Durable Object's `ctx.storage` in `workerd`, or a
 * stand-in over a local SQLite that refuses what a Durable Object
 * refuses, so the same checks run where no `workerd` is.
 */

import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../../src/clients/mod.ts";
import {
  durableExecutor,
  type DurableSearchNode,
  durableSearchNode,
  type DurableStorage,
} from "../../src/durable/mod.ts";
import { BYTES_ENTITY } from "../../src/entity.ts";
import type { JournalChange, JournalLayout } from "../../src/journal.ts";
import {
  observeConformance,
  type ObserveReport,
} from "../../src/observe/conformance.ts";
import { searchConformance } from "../../src/search/conformance.ts";
import { declaredSearch } from "../../src/search/declared.ts";
import {
  backfillFts,
  ftsSearch,
  type FtsSearchOptions,
  provisionFtsSearch,
} from "../../src/search/fts5.ts";
import { backfillReach, coversReach } from "../../src/search/reach.ts";
import { isSearchRefusal } from "../../src/search/refusal.ts";
import type { TextOf } from "../../src/search/text.ts";
import type { SqliteExecutor } from "../../src/sqlite/mod.ts";
import { SqliteStore } from "../../src/sqlite/store.ts";

/** The shapes checked, by name. */
export const LONG_SHAPES = [
  "p70",
  "p100",
  "p120",
  "seg66",
  "p120seg66",
] as const;

export type LongShape = typeof LONG_SHAPES[number];

/** Where the corpus of `searchConformance` lives, without its last "/". */
const CORPUS = "mutable://app/orgs";
/** The corpus's literal segment after its two holes. */
const NOTES = "notes";

/** `n` hex characters, the same every time for one `salt`. */
function hex(n: number, salt: number): string {
  let s = (salt * 2654435761) >>> 0;
  let out = "";
  while (out.length < n) {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    out += ((t ^ (t >>> 14)) >>> 0).toString(16).padStart(8, "0");
  }
  return out.slice(0, n);
}

/** One layout of the corpus. */
export interface Long {
  shape: LongShape;
  /** The literal prefix every record lies under; ends in "/". */
  root: string;
  /** The literal segment after the two holes. */
  segment: string;
  /** Where a journal of `root` keeps its entries; as long as `root`. */
  journal: string;
  /** The corpus's template, in this layout. */
  template: string;
  /** A corpus URI or locator, as the node is asked it. */
  out(text: string): string;
  /** A URI or locator of the node, as the corpus wrote it. */
  back(text: string): string;
  /** An answer of the node to `asked` (a corpus locator), read back. */
  answer(asked: string, payload: unknown): unknown;
}

/** The layout named `shape`. */
export function long(shape: LongShape): Long {
  if (!LONG_SHAPES.includes(shape)) {
    throw new Error(`long: no such shape: ${shape}`);
  }
  const bytes = /^p(\d+)/.exec(shape);
  // "mutable://app/" + filler + "/orgs/" is `bytes` long.
  const filler = bytes === null
    ? null
    : `u-${hex(Number(bytes[1]) - 20 - 2, Number(bytes[1]))}`;
  const head = filler === null ? CORPUS : `mutable://app/${filler}/orgs`;
  const journal = filler === null
    ? "mutable://ops/journal/orgs/"
    : `mutable://ops/${filler}/jrnl/`;
  const segment = shape.endsWith("seg66") ? `u-${hex(64, 66)}` : NOTES;

  const swap = (path: string, from: string, to: string, a: string, b: string) =>
    !path.startsWith(from) ? path : to +
      path.slice(from.length).replace(
        // The segment after two more: where the corpus says `notes`.
        /^([^/]*\/[^/]+\/[^/]+\/)(.*)$/s,
        (_all, lead: string, rest: string) =>
          lead + (rest.startsWith(a) ? b + rest.slice(a.length) : rest),
      );
  const path = (text: string, forth: boolean) =>
    forth
      ? swap(text, CORPUS, head, NOTES, segment)
      : swap(text, head, CORPUS, segment, NOTES);
  const locator = (text: string, forth: boolean): string => {
    const mark = text.indexOf("?");
    if (mark < 0) return path(text, forth);
    const query = text.slice(mark + 1);
    const params = new URLSearchParams(query);
    const cursor = params.get("cursor");
    if (cursor === null || cursor === "") {
      return `${path(text.slice(0, mark), forth)}?${query}`;
    }
    params.set("cursor", path(cursor, forth));
    return `${path(text.slice(0, mark), forth)}?${params}`;
  };

  const out = (text: string) => locator(text, true);
  const back = (text: string) => locator(text, false);
  return {
    shape,
    root: `${head}/`,
    segment,
    journal,
    template: out(`${CORPUS}/{org}/{account}/${NOTES}/{id}`),
    out,
    back,
    answer(asked, payload) {
      if (!Array.isArray(payload)) return payload;
      const mark = asked.indexOf("?");
      const paged = mark >= 0 &&
        new URLSearchParams(asked.slice(mark + 1)).has("limit");
      return payload.map((row, i) => {
        if (typeof row === "string") return back(row);
        if (!Array.isArray(row) || typeof row[0] !== "string") return row;
        if (paged && i === payload.length - 1) {
          const next = (row[1] as { next?: unknown } | null)?.next;
          return [back(row[0]), {
            next: typeof next === "string" ? back(next) : null,
          }];
        }
        return [back(row[0]), row[1]];
      });
    },
  };
}

// ── The checks ───────────────────────────────────────────────────────

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A journal entry as `BYTES_ENTITY` keeps it: the change, as JSON. */
const journalEntry = (change: JournalChange) => ({
  payload: encoder.encode(JSON.stringify({ uri: change.uri, op: change.op })),
});
const changeOf = ([, payload]: Output) =>
  JSON.parse(decoder.decode(payload as Uint8Array)).uri as string;
const text = (payload: unknown) => decoder.decode(payload as Uint8Array);

let made = 0;

/** The records alone, over fresh tables: a client, its executor, its table. */
async function freshRecords(storage: DurableStorage): Promise<{
  table: string;
  executor: SqliteExecutor;
  records: ProtocolInterfaceNode;
}> {
  const table = `l${++made}`;
  const executor = durableExecutor(storage, null);
  const sqlite = new SqliteStore(table, executor);
  await sqlite.provisionEntity(sqlite.entitySupport(BYTES_ENTITY));
  const records = new SaveClient(
    mapToBytes,
    BYTES_ENTITY,
    sqlite,
  ) as unknown as ProtocolInterfaceNode;
  return { table, executor, records };
}

/** A node whose follower keeps the index, over fresh tables. */
function following(
  storage: DurableStorage,
  o: {
    table: string;
    textOf: TextOf;
    scope: string[];
    prefixes: number[];
    journals: JournalLayout[];
    follow: string;
    poll: number;
  },
): Promise<DurableSearchNode> {
  return durableSearchNode({
    storage,
    meter: null,
    cost: null,
    table: o.table,
    index: "follow",
    journal: {
      journals: o.journals,
      entry: journalEntry,
      changeOf,
      retain: 1_000_000,
      limit: 64,
      poll: o.poll,
    },
    search: {
      textOf: o.textOf,
      timeOf: null,
      scope: o.scope,
      table: `${o.table}_search`,
      prefixes: o.prefixes,
      deadlineMs: 30_000,
    },
    follow: { prefix: o.follow, batch: 16, retry: 50 },
  });
}

/** Resolve `work`, or throw what `late()` says once `ms` have passed. */
function within<T>(ms: number, work: Promise<T>, late: () => string) {
  let timer: number | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(late())), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function put(
  node: ProtocolInterfaceNode,
  outputs: [string, unknown][],
): Promise<void> {
  const results = await node.receive(
    outputs.map(([uri, value]): Output => [
      uri,
      value === null ? null : encoder.encode(JSON.stringify(value)),
    ]),
  );
  const refused = results.find((r) => !r.accepted);
  if (refused) throw new Error(`refused: ${refused.error}`);
}

/**
 * `searchConformance` over the layout `shape`: the index kept in the same
 * `receive` (`inline`) or by the follower (`follow`). The index's scope
 * is the layout's root, which a search with holes in the org and the
 * account lies under.
 */
export async function longSearch(
  storage: DurableStorage,
  { shape, mode, seed, prefixes, searches }: {
    shape: LongShape;
    mode: "inline" | "follow";
    seed: number;
    prefixes: number[];
    /** Searches asked; absent: as many as the check asks by itself. */
    searches?: number;
  },
): Promise<{ searches: number; found: number }> {
  const l = long(shape);
  const stops: (() => Promise<void>)[] = [];
  try {
    return await searchConformance(async (textOf) => {
      // The corpus's own text and words; only the addresses differ.
      const said: TextOf = (uri, payload) => textOf(l.back(uri), payload);
      let node: ProtocolInterfaceNode;
      let ready = () => Promise.resolve();
      if (mode === "follow") {
        const d = await following(storage, {
          table: `l${++made}`,
          textOf: said,
          scope: [l.root],
          prefixes,
          journals: [{ scope: l.root, prefix: l.journal }],
          follow: l.root,
          poll: 5,
        });
        stops.push(() => d.stop());
        node = d.node;
        ready = () =>
          within(
            20_000,
            d.follower!.caughtUp(),
            () =>
              `the follower did not catch up: ${
                JSON.stringify(d.follower!.lag())
              }`,
          );
      } else {
        // Written in the write's own transaction: found by the next read.
        const d = await durableSearchNode({
          storage,
          meter: null,
          cost: null,
          table: `l${++made}`,
          index: "inline",
          journal: null,
          follow: null,
          search: {
            textOf: said,
            timeOf: null,
            scope: [l.root],
            table: `l${made}_search`,
            prefixes,
            deadlineMs: 30_000,
          },
        });
        node = d.node;
      }
      return {
        write: (outputs) =>
          put(node, outputs.map(([uri, payload]) => [l.out(uri), payload])),
        read: async (locators) => {
          await ready();
          const answers = await node.read(locators.map(l.out));
          return answers.map(([, payload], i): Output => [
            locators[i],
            l.answer(locators[i], payload),
          ]);
        },
      };
    }, { seed, globs: true, orders: ["relevance"], searches });
  } finally {
    for (const stop of stops) await stop();
  }
}

/**
 * Records written before their index was there, under the layout `shape`,
 * then filled in: by `backfillFts` (`scope`), by a declaration's fill
 * (`declared`), by the follower's first sweep (`follow`), or only listed
 * by `backfillReach` over the declaration's reach (`reach`).
 *
 * The scope filled is the template of the folders that hold the records
 * (`…/{org}/{account}/<segment>/`), so its reach is a prefix and a glob
 * that keeps the segment. Every record the template names must be found
 * afterwards, and none of those beside it.
 */
export async function longFill(
  storage: DurableStorage,
  { shape, kind }: {
    shape: LongShape;
    kind: "scope" | "declared" | "reach" | "follow";
  },
): Promise<{ named: number; runs: number; listed?: number }> {
  const l = long(shape);
  const scope = [l.template.slice(0, l.template.lastIndexOf("/") + 1)];
  const named: string[] = [];
  const outputs: [string, unknown][] = [];
  const asks: string[] = [];
  for (const org of ["acme", "beta", "c"]) {
    for (const account of ["u1", "u2", "u_9"]) {
      const here = l.template.replace("{org}", org)
        .replace("{account}", account);
      asks.push(`${here}?search=dent`);
      for (let i = 0; i < 9; i++) {
        const uri = here.replace("{id}", `n${i}`);
        named.push(uri);
        outputs.push([uri, { title: `dentist ${org} ${i}` }]);
      }
      // Beside the records, and not one of them.
      const folder = `${l.root}${org}/${account}/`;
      outputs.push(
        [`${folder}other/n1`, { title: "dentist elsewhere" }],
        [`${folder}${l.segment}x/n1`, { title: "dentist beside" }],
        [`${folder}${l.segment}/n1/status`, { title: "dentist below" }],
      );
    }
  }
  named.sort();
  const write = async (node: ProtocolInterfaceNode) => {
    for (let at = 0; at < outputs.length; at += 20) {
      await put(node, outputs.slice(at, at + 20));
    }
  };
  /** Every folder's answer to `dent`, or the first refusal met. */
  const ask = async (node: ProtocolInterfaceNode, suffix = "") => {
    const answers = await node.read(asks.map((a) => a + suffix));
    const refusal = answers.find(([, slot]) => isSearchRefusal(slot));
    return refusal
      ? refusal[1]
      : answers.flatMap(([, slot]) => slot as string[]);
  };
  const same = (found: unknown, what: string) => {
    if (!Array.isArray(found)) {
      throw new Error(`${what}: refused: ${JSON.stringify(found)}`);
    }
    const got = [...found].sort();
    if (JSON.stringify(got) !== JSON.stringify(named)) {
      throw new Error(
        `${what}: found ${got.length} of ${named.length}: ${
          JSON.stringify(got.slice(0, 3))
        }`,
      );
    }
  };
  const refusedAs = (found: unknown, code: string, what: string) => {
    if (!isSearchRefusal(found) || found.refused.code !== code) {
      throw new Error(
        `${what} answered ${JSON.stringify(found).slice(0, 200)}`,
      );
    }
  };
  const jsonTitle: TextOf = (_uri, payload) => JSON.parse(text(payload)).title;
  const { table, executor, records } = await freshRecords(storage);
  await write(records);
  let runs = 0;

  if (kind === "follow") {
    // The follower's first sweep is this fill. A search asked before it
    // ends must not be answered from a part-filled index.
    const d = await following(storage, {
      table,
      textOf: jsonTitle,
      scope,
      prefixes: [],
      journals: [{ scope: l.root, prefix: l.journal }],
      follow: l.root,
      poll: 5,
    });
    try {
      const early = await ask(d.node);
      await within(
        20_000,
        d.follower!.caughtUp(),
        () =>
          `the follower did not catch up: ${
            JSON.stringify(d.follower!.lag())
          }; a search meanwhile answered ${
            JSON.stringify(early).slice(0, 160)
          }`,
      );
      refusedAs(early, "filling", "a search asked while the index filled");
      same(await ask(d.node), "after the follower's sweep");
    } finally {
      await d.stop();
    }
    return { named: named.length, runs };
  }

  const options = (
    textOf: TextOf,
    receive: "index" | "pass",
  ): FtsSearchOptions => ({
    executor,
    textOf,
    timeOf: null,
    scope,
    table: `${table}_search`,
    receive,
    deadlineMs: 30_000,
    batch: 5,
    cost: null,
  });
  if (kind === "scope") {
    provisionFtsSearch(executor, `${table}_search`, {
      prefixes: [],
      times: false,
    });
    // The node only reads: the index is filled by `backfillFts` below.
    const node = ftsSearch(records, options(jsonTitle, "pass"));
    if (((await ask(node)) as unknown[]).length !== 0) {
      throw new Error("indexed before its fill");
    }
    let mark: string | null = null;
    do {
      ({ mark } = await backfillFts(records, options(jsonTitle, "pass"), {
        from: mark ?? undefined,
        budget: 7,
      }));
      if (++runs > 500) throw new Error("the fill does not finish");
    } while (mark !== null);
    same(await ask(node), "after backfillFts");
  } else if (kind === "declared") {
    const hashes = new Map<string, string>();
    const node = await declaredSearch(records, {
      declarations: [],
      decoders: {},
      cost: null,
      unnamed: "refuse",
      ledger: {
        recorded: (key) => Promise.resolve(hashes.get(key) ?? null),
        record: (key, hash) => {
          hashes.set(key, hash);
          return Promise.resolve();
        },
      },
      layer: (below, declared) => {
        provisionFtsSearch(executor, `${table}_search`, {
          prefixes: [],
          times: false,
        });
        return ftsSearch(below, options(declared.textOf, "index"));
      },
    });
    const declared = await node.declare({
      name: "long.notes",
      version: 1,
      covers: [l.template],
      text: ["/title"],
    });
    const index = `&x-search.index=${declared.key}`;
    refusedAs(await ask(node, index), "filling", "a filling index");
    let state;
    do {
      state = await node.fill(
        declared.key,
        (from) =>
          backfillFts(records, options(declared.textOf, "index"), {
            from,
            budget: 7,
          }),
      );
      if (++runs > 500) throw new Error("the fill does not finish");
    } while (state.state === "filling");
    same(await ask(node, index), "after the declared fill");
  } else {
    // What a fill by reach lists: every record the template names, each
    // once, and no more than the reach's glob lets in.
    const listed: string[] = [];
    let mark: string | null | undefined;
    do {
      const result = await backfillReach(
        coversReach([l.template]),
        { from: mark ?? undefined, budget: 7 },
        async (reach, run) => {
          const params = new URLSearchParams({
            fn: "find",
            format: "uris",
            limit: String(Math.min(5, run.budget ?? 5)),
          });
          if (run.from !== undefined) params.set("cursor", run.from);
          const [[, answer]] = await records.read([
            `${reach.prefix}${reach.glob}?${params}`,
          ]);
          const page = answer as unknown[];
          const uris = page.slice(0, -1) as string[];
          listed.push(...uris);
          const slot = page[page.length - 1] as [string, { next: unknown }];
          return {
            mark: slot[1].next === null ? null : uris[uris.length - 1],
            records: uris.length,
          };
        },
      );
      mark = result.mark;
      if (++runs > 500) throw new Error("the listing does not finish");
    } while (mark !== null);
    const names = new Set(named);
    same(listed.filter((uri) => names.has(uri)), "listed by reach");
    if (new Set(listed).size !== listed.length) {
      throw new Error("the reach listed a record twice");
    }
    return { named: named.length, runs, listed: listed.length };
  }
  return { named: named.length, runs };
}

/**
 * `observeConformance` over a journal of long addresses. With a long
 * segment after a hole, the journal is one per org
 * (`…/{org}/<segment>/`), and one org's is observed.
 */
export async function longJournal(
  storage: DurableStorage,
  { shape, seed, rounds, uris }: {
    shape: LongShape;
    seed: number;
    rounds: number;
    uris: number;
  },
): Promise<ObserveReport> {
  const l = long(shape);
  const holed = shape.endsWith("seg66");
  const journals = holed
    ? [{
      scope: `${l.root}{org}/${l.segment}/`,
      prefix: `${l.journal}{org}/${l.segment}/`,
    }]
    : [{ scope: l.root, prefix: l.journal }];
  const prefix = holed ? `${l.root}acme/${l.segment}/` : l.root;
  let d: DurableSearchNode | undefined;
  try {
    return await observeConformance(async () => {
      d = await following(storage, {
        table: `l${++made}`,
        textOf: (_uri, payload) => text(payload),
        scope: [l.root],
        prefixes: [],
        journals,
        follow: prefix,
        poll: 100,
      });
      const node = d.node;
      return {
        node,
        guarantee: "resumable",
        prefix,
        write: async (changes) => {
          const results = await node.receive(
            changes.map(([uri, v]): Output => [
              uri,
              v === null ? null : encoder.encode(v),
            ]),
          );
          const refused = results.find((r) => !r.accepted);
          if (refused) throw new Error(`refused: ${refused.error}`);
        },
        text,
        stepMs: 10_000,
      };
    }, { seed, rounds, uris });
  } finally {
    await d?.stop();
  }
}
