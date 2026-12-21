/**
 * An inline index mounted on a store and a node that are already there:
 * the composition `src/search/indexed.ts` describes, built the way an
 * operator who owns the object would build it, and checked. It runs over
 * a Durable Object's `ctx.storage` in `workerd` and over a stand-in for it
 * in the unit suite.
 *
 * Nothing of the operator's is handed over to be owned:
 *
 *   - their executor: the `SqliteExecutor` seam and no more, a transaction
 *     being `storage.transactionSync(() => fn(executor))`, with no guard
 *     of its own against a transaction inside one, and a count of every
 *     row it drains;
 *   - their store and client: `new SaveClient(…, new SqliteStore(prefix,
 *     executor))`;
 *   - their wrapper in front, which adds rows of its own to every batch
 *     (a position per record, and a head), answers `fn=tail` itself and
 *     passes the rest down.
 *
 * Mounting adds two lines: `indexed(store, …)` where the store is made,
 * and `ftsSearch(client, { …, receive: "pass" })` around the client,
 * inside the wrapper.
 */

import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../../src/clients/mod.ts";
import type { DurableStorage } from "../../src/durable/mod.ts";
import { BYTES_ENTITY } from "../../src/entity.ts";
import { searchConformance } from "../../src/search/conformance.ts";
import {
  type IndexDeclaration,
  interpret,
} from "../../src/search/declaration.ts";
import {
  backfillFts,
  type FtsIndexOptions,
  ftsSearch,
  provisionFtsSearch,
} from "../../src/search/fts5.ts";
import { indexed } from "../../src/search/indexed.ts";
import type { SearchCost } from "../../src/search/cost.ts";
import type { TextOf, TimeOf } from "../../src/search/text.ts";
import type { SqliteExecutor } from "../../src/sqlite/mod.ts";
import { SqliteStore } from "../../src/sqlite/store.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** What the operator's storage has done, as their own counters see it. */
export interface Ledger {
  /** Transactions begun. */
  transactions: number;
  /** True once a transaction was begun inside another. */
  nested: boolean;
  /** Rows drained by statements, all of them. */
  drained: number;
  /** Rows written, by the cursors' count. */
  written: number;
  /** A statement holding this text fails; "": none does. */
  failing: string;
}

/**
 * An executor as an operator writes one: the seam, exactly. Its
 * transaction is the storage's, with no guard against one inside another.
 * It charges every row it drains, and nothing tells it what a statement
 * is for.
 */
export function operatorExecutor(
  storage: DurableStorage,
  ledger: Ledger,
): SqliteExecutor {
  let open = false;
  const executor: SqliteExecutor = {
    query(sql, args = []) {
      if (ledger.failing !== "" && sql.includes(ledger.failing)) {
        throw new Error("disk I/O error");
      }
      const cursor = storage.sql.exec(sql, ...args);
      const rows = cursor.toArray();
      ledger.drained += rows.length;
      ledger.written += cursor.rowsWritten;
      return { rows, rowCount: cursor.rowsWritten };
    },
    transaction(fn) {
      if (open) ledger.nested = true;
      ledger.transactions++;
      const was = open;
      open = true;
      try {
        return storage.transactionSync(() => fn(executor));
      } finally {
        open = was;
      }
    },
  };
  return executor;
}

/**
 * A wrapper of the operator's own, in front of their node. To every batch
 * it adds a position row per record and a head row, so that the store's
 * one transaction lands a record and its position together. It answers
 * `fn=tail` itself and passes every other locator down.
 */
export function tailed(
  inner: ProtocolInterfaceNode,
  mount: string,
): ProtocolInterfaceNode {
  let position = 0;
  return {
    async receive(outputs) {
      const rows: Output[] = outputs.map(([uri]) => [
        `mutable://app/tail/${mount}/${String(++position).padStart(8, "0")}`,
        encoder.encode(uri),
      ]);
      rows.push([
        `mutable://app/tail-head/${mount}`,
        encoder.encode(String(position)),
      ]);
      const results = await inner.receive([...outputs, ...rows]);
      const rest = results.slice(outputs.length);
      // The batch is one transaction: its rows stand or fall with it.
      return results.slice(0, outputs.length).map((r) =>
        rest.every((x) => x.accepted) ? r : { ...r, accepted: false }
      );
    },
    async read<T = unknown>(locators: string[]): Promise<Output<T>[]> {
      const tails = locators.map((l) => l.includes("fn=tail"));
      const below = locators.some((_, i) => !tails[i])
        ? await inner.read<T>(locators.filter((_, i) => !tails[i]))
        : [];
      let b = 0;
      return locators.map((l, i): Output<T> =>
        tails[i] ? [l, { position } as T] : below[b++]
      );
    },
    observe: (locators, signal) => inner.observe(locators, signal),
    status: () => inner.status(),
  };
}

// One kind of payload is a frame of the app's own, not JSON: a tag, then
// the title and the body, each behind its length. A tombstone is a frame
// with the other tag and nothing after it.
const NOTE = 1;
const TOMBSTONE = 2;

/** A note, as the app frames it. */
export function frame(title: string, body: string): Uint8Array {
  const t = encoder.encode(title);
  const b = encoder.encode(body);
  return new Uint8Array([NOTE, t.length, ...t, b.length, ...b]);
}

/** A deleted note: in this app a delete is a rewrite, not a removal. */
export const tombstone = (): Uint8Array => new Uint8Array([TOMBSTONE]);

/** The app's decoder, as the operator registers it under `frame`. */
export function decodeFrame(payload: unknown): unknown {
  if (!(payload instanceof Uint8Array)) throw new Error("not a frame");
  if (payload[0] === TOMBSTONE) return { deleted: true };
  if (payload[0] !== NOTE) throw new Error("not a frame of ours");
  const t = payload[1];
  const b = payload[2 + t];
  return {
    title: decoder.decode(payload.subarray(2, 2 + t)),
    body: decoder.decode(payload.subarray(3 + t, 3 + t + b)),
  };
}

/** The app's notes, as it declares them: frames, read by a named decoder. */
export const NOTES: IndexDeclaration = {
  name: "app.notes",
  version: 1,
  covers: ["mutable://app/accounts/{account}/notes/{id}"],
  // A leaf that folds a listing: it repeats what its children say.
  except: ["mutable://app/accounts/{account}/notes/index"],
  decode: "frame",
  text: ["/title", "/body"],
};

/** What mounting gives back, for the checks. */
export interface Mounted {
  /** The operator's node, the index mounted on it. */
  node: ProtocolInterfaceNode;
  /** Their client, under the wrapper. */
  client: ProtocolInterfaceNode;
  ledger: Ledger;
  index: FtsIndexOptions;
  /** The URIs the index holds. */
  indexedUris(): string[];
  /** What `cost` was told, read by read. */
  costs: SearchCost[];
}

/**
 * Build the operator's node over `storage`, and mount the index on it.
 * `table` names the store's and the index's tables.
 */
export async function mount(
  storage: DurableStorage,
  { table, textOf, timeOf, prefixes }: {
    table: string;
    textOf: TextOf;
    /** The records' time, kept by the index; null: it keeps none. */
    timeOf: TimeOf | null;
    prefixes: number[];
  },
): Promise<Mounted> {
  const ledger: Ledger = {
    transactions: 0,
    nested: false,
    drained: 0,
    written: 0,
    failing: "",
  };
  const costs: SearchCost[] = [];
  const executor = operatorExecutor(storage, ledger);

  // What was there: a store and a client over it.
  const sqlite = new SqliteStore(table, executor);
  await sqlite.provisionEntity(sqlite.entitySupport(BYTES_ENTITY));

  // Mounting, the write side: where the store is made.
  provisionFtsSearch(executor, `${table}_search`, {
    prefixes,
    times: timeOf !== null,
  });
  const index: FtsIndexOptions = {
    executor,
    textOf,
    timeOf,
    // Everything under the app's root is looked at; `textOf` (a
    // declaration's covers and except) says which of it has text.
    scope: ["mutable://app/"],
    table: `${table}_search`,
  };
  const store = indexed(sqlite, {
    ...index,
    payload: (record) => record.payload,
  });
  const client = new SaveClient(
    mapToBytes,
    BYTES_ENTITY,
    store,
  ) as unknown as ProtocolInterfaceNode;

  // Mounting, the read side: around the node, inside the wrapper.
  const searching = ftsSearch(client, {
    ...index,
    receive: "pass",
    deadlineMs: 30_000,
    // What the database takes as terms of a compound SELECT: 5 in a
    // Durable Object, which this must also run in.
    batch: 5,
    cost: (cost) => costs.push(cost),
  });
  return {
    node: tailed(searching, "m1"),
    client,
    ledger,
    index,
    costs,
    indexedUris: () =>
      storage.sql.exec(
        `SELECT uri FROM "${table}_search_docs" ORDER BY uri`,
      ).toArray().map((row) => String(row.uri)),
  };
}

const FOLDER = "mutable://app/accounts/ana/notes/";
const SEARCH = `${FOLDER}{id}?search=`;

function same(got: unknown, want: unknown, what: string): void {
  const a = JSON.stringify(
    got,
    (_k, v) => v instanceof Uint8Array ? [...v] : v,
  );
  const b = JSON.stringify(
    want,
    (_k, v) => v instanceof Uint8Array ? [...v] : v,
  );
  if (a !== b) throw new Error(`${what}: got ${a}, not ${b}`);
}

/** What `mountCheck` measured on the way. */
export interface MountReport {
  /** Rows written by one batch of each kind, the wrapper's own two included. */
  rowsWritten: {
    create: number;
    rewrite: number;
    tombstone: number;
    remove: number;
  };
  /** Rows the executor drained for one search of two matches, as records. */
  drainedBySearch: number;
}

/**
 * The mounted node, exercised: one transaction a batch and none inside
 * it; a write found by the next search; the rows that are not the app's
 * records stored and not indexed; everything that is not a search passed
 * down untouched; a tombstone and a delete taken out of the index; a
 * batch whose index cannot be written taken back whole; and the cost a
 * read reports being what the operator's executor drained for it.
 * Throws on the first thing that is not so.
 */
export async function mountCheck(
  storage: DurableStorage,
): Promise<MountReport> {
  const declared = interpret(NOTES, { decoders: { frame: decodeFrame } });
  const { node, client, ledger, indexedUris, costs } = await mount(storage, {
    table: "t",
    textOf: declared.textOf,
    timeOf: null,
    prefixes: [],
  });
  const batch = async (outputs: Output[], through = node) => {
    const before = { ...ledger };
    const results = await through.receive(outputs);
    same(ledger.transactions - before.transactions, 1, "one transaction");
    return { results, written: ledger.written - before.written };
  };

  // One batch: two records, a fold leaf beside them, and the rows the
  // wrapper adds. One transaction, and no transaction inside it.
  const first = await batch([
    [`${FOLDER}1`, frame("Dentist", "Tuesday, bring the forms")],
    [`${FOLDER}2`, frame("Groceries", "milk, dentist floss")],
    [`${FOLDER}index`, frame("Dentist Groceries", "everything, again")],
  ]);
  same(first.results.map((r) => r.accepted), [true, true, true], "accepted");

  // Found by the next search: nothing follows the store. What the read
  // reports having drained is what the operator's executor drained.
  ledger.drained = 0;
  const asked = [`${SEARCH}dent&format=records`];
  const [[, found]] = await node.read(asked);
  same((found as Output[]).map(([uri]) => uri), [
    `${FOLDER}1`,
    `${FOLDER}2`,
  ], "found at once");
  const cost = costs[costs.length - 1];
  same(cost.rowsDrained + cost.recordsRead, ledger.drained, "rows drained");
  same(cost.slots, [{ at: 0, rowsAnswered: 2, refused: null }], "slots");
  const drainedBySearch = ledger.drained;

  // The rows that are not the app's records were stored, and are not in
  // the index: the tail's rows by covers, the fold leaf by except.
  same(indexedUris(), [`${FOLDER}1`, `${FOLDER}2`], "indexed");
  const [[, tail], [, head], [, fold]] = await client.read([
    "mutable://app/tail/m1/00000001",
    "mutable://app/tail-head/m1",
    `${FOLDER}index`,
  ]);
  same(decoder.decode(tail as Uint8Array), `${FOLDER}1`, "the tail's row");
  same(decoder.decode(head as Uint8Array), "3", "the tail's head");
  if (!(fold instanceof Uint8Array)) throw new Error("the fold leaf is kept");

  // Everything that is not a search passes down untouched: a record, a
  // listing, and the wrapper's own locator, which it answers itself.
  const answers = await node.read([
    `${FOLDER}1`,
    `${FOLDER}?fn=ls&format=uris&sortBy=uri`,
    "mutable://app/accounts/ana/?fn=tail",
    `${SEARCH}floss`,
  ]);
  same(answers[0][1], frame("Dentist", "Tuesday, bring the forms"), "a read");
  same(answers[1][1], [
    `${FOLDER}1`,
    `${FOLDER}2`,
    `${FOLDER}index`,
  ], "a listing");
  same(answers[2][1], { position: 3 }, "the wrapper's own");
  same(answers[3][1], [`${FOLDER}2`], "a search beside them");

  // One more record, alone: what a new record writes.
  const create = await batch([[`${FOLDER}3`, frame("Passport", "renew it")]]);
  // Rewritten with other words.
  const rewrite = await batch([[`${FOLDER}3`, frame("Passport", "renewed")]]);
  same(
    (await node.read([`${SEARCH}renewed`]))[0][1],
    [`${FOLDER}3`],
    "rewrite",
  );
  same((await node.read([`${SEARCH}renew`]))[0][1], [`${FOLDER}3`], "prefix");
  same((await node.read([`${SEARCH}it`]))[0][1], [], "old words gone");

  // A rewrite to a tombstone: the text pointers find nothing in it, and
  // the record drops out of the index. The record itself is still there.
  const dropped = await batch([[`${FOLDER}3`, tombstone()]]);
  same(indexedUris(), [`${FOLDER}1`, `${FOLDER}2`], "tombstone dropped");
  same((await node.read([`${SEARCH}passport`]))[0][1], [], "not found");
  same((await client.read([`${FOLDER}3`]))[0][1], tombstone(), "still kept");
  // Written again with text, it is found again.
  await batch([[`${FOLDER}3`, frame("Passport", "collected")]]);
  same((await node.read([`${SEARCH}collect`]))[0][1], [`${FOLDER}3`], "back");
  // A frame that is not one of the app's has no text, and is no error.
  const odd = await batch([[`${FOLDER}9`, new Uint8Array([9, 9])]]);
  same(odd.results[0].accepted, true, "an odd frame is kept");
  same(indexedUris().includes(`${FOLDER}9`), false, "and not indexed");

  // A delete is one transaction too, and takes the record's words out.
  const remove = await batch([[`${FOLDER}3`, null]], client);
  same(indexedUris(), [`${FOLDER}1`, `${FOLDER}2`], "deleted");

  // The index cannot be written: the whole batch is taken back. The
  // record is not stored, nor are the rows the wrapper added with it.
  ledger.failing = `INSERT INTO "t_search_fts"`;
  const refused = await batch([[`${FOLDER}4`, frame("Visa", "apply in May")]]);
  ledger.failing = "";
  same(refused.results[0].accepted, false, "refused");
  const [[, record], [, position]] = await client.read([
    `${FOLDER}4`,
    "mutable://app/tail/m1/00000009",
  ]);
  same([record, position], [undefined, undefined], "taken back whole");
  same((await node.read([`${SEARCH}visa`]))[0][1], [], "not indexed either");
  // And the next batch lands whole.
  await batch([[`${FOLDER}4`, frame("Visa", "apply in May")]]);
  same((await node.read([`${SEARCH}visa`]))[0][1], [`${FOLDER}4`], "lands");

  if (ledger.nested) {
    throw new Error("a transaction was begun inside another");
  }
  return {
    rowsWritten: {
      create: create.written,
      rewrite: rewrite.written,
      tombstone: dropped.written,
      remove: remove.written,
    },
    drainedBySearch,
  };
}

/**
 * Records the store held before the index was mounted, filled in by
 * `backfillFts` through the mounted node.
 */
export async function mountFill(storage: DurableStorage): Promise<void> {
  const ledger: Ledger = {
    transactions: 0,
    nested: false,
    drained: 0,
    written: 0,
    failing: "",
  };
  const executor = operatorExecutor(storage, ledger);
  const sqlite = new SqliteStore("f", executor);
  await sqlite.provisionEntity(sqlite.entitySupport(BYTES_ENTITY));
  const before = new SaveClient(mapToBytes, BYTES_ENTITY, sqlite);
  await before.receive([
    [`${FOLDER}1`, frame("Dentist", "Tuesday")],
    [`${FOLDER}index`, frame("Dentist", "again")],
    ["mutable://app/tail/m1/00000001", encoder.encode(`${FOLDER}1`)],
  ]);
  const declared = interpret(NOTES, { decoders: { frame: decodeFrame } });
  const { node, client, index } = await mount(storage, {
    table: "f",
    textOf: declared.textOf,
    timeOf: null,
    prefixes: [],
  });
  same((await node.read([`${SEARCH}dent`]))[0][1], [], "not indexed yet");
  let mark: string | null = null;
  do {
    ({ mark } = await backfillFts(client, index, {
      from: mark ?? undefined,
      budget: 2,
    }));
  } while (mark !== null);
  same((await node.read([`${SEARCH}dent`]))[0][1], [`${FOLDER}1`], "filled");
}

let made = 0;

/** `searchConformance` over the mounted node: a write found by the next read. */
export async function mountConformance(
  storage: DurableStorage,
  { seed, prefixes, searches }: {
    seed: number;
    prefixes: number[];
    searches?: number;
  },
): Promise<{ searches: number; found: number }> {
  let nested = false;
  // With the check's timeOf: the index mounted in the store's write keeps
  // each record's time in that same transaction, and answers recent.
  const report = await searchConformance(async (textOf, timeOf) => {
    const { node, ledger } = await mount(storage, {
      table: `c${++made}`,
      textOf,
      timeOf,
      prefixes,
    });
    return {
      write: async (outputs) => {
        const results = await node.receive(
          outputs.map(([uri, payload]): Output => [
            uri,
            payload === null ? null : encoder.encode(JSON.stringify(payload)),
          ]),
        );
        if (!results.every((r) => r.accepted)) throw new Error("refused");
        nested ||= ledger.nested;
      },
      read: (locators) => node.read(locators),
    };
  }, { seed, globs: true, orders: ["relevance", "recent"], searches });
  if (nested) throw new Error("a transaction was begun inside another");
  return report;
}
