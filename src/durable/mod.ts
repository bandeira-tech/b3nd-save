/**
 * @module
 * A b3nd node inside a SQLite-backed Cloudflare Durable Object: the
 * records, a journal of their changes, and an FTS5 index a follower keeps
 * in step, all in the object's own database (`ctx.storage.sql`).
 *
 *     export class Node extends DurableObject {
 *       ready: Promise<DurableSearchNode>;
 *       constructor(ctx, env) {
 *         super(ctx, env);
 *         this.ready = durableSearchNode({
 *           storage: ctx.storage,
 *           meter: null,
 *           cost: null,
 *           table: "t",
 *           journal: { journals, entry, changeOf, retain: 10_000, limit: 500, poll: 60_000 },
 *           search: { textOf, scope: ["mutable://app/"], table: "t_search", prefixes: [], deadlineMs: 500 },
 *           follow: { prefix: "mutable://app/", batch: 200, retry: 1_000 },
 *         });
 *       }
 *       async read(locators) { return (await this.ready).node.read(locators); }
 *     }
 *
 * ## The executor
 *
 * `durableExecutor` is the `SqliteExecutor` seam over `ctx.storage.sql`.
 * `sql.exec` is synchronous, as the seam is, so every store and index in
 * this package that takes an executor runs on it unchanged. A transaction
 * is `ctx.storage.transactionSync`; a transaction asked for inside one
 * joins it, as the seam requires. `sql.exec` refuses `BEGIN` and
 * `SAVEPOINT`, so nothing here sends them.
 *
 * Each statement's cursor says how many rows it read and wrote; those are
 * the numbers a Durable Object is billed by. The executor hands them to
 * `meter`, statement by statement, and back with the statement's rows
 * (`SqliteExecutorResult.rowsRead`, `rowsWritten`). What a statement is
 * for is not the meter's business (see `SqliteExecutor`), and the meter
 * cannot say which read a statement belonged to when two are in flight.
 * The search node can: it counts its own statements read by read, and
 * tells `cost` (`../search/cost.ts`).
 *
 * ## The node
 *
 * `durableSearchNode` composes what `OBSERVE.md` recommends for one
 * writer, the object itself:
 *
 *   - `receive` writes through a `SaveClient` over a journalled
 *     `SqliteStore`: the records and one journal entry per change, in one
 *     transaction;
 *   - `observe` is supplied by the journal (`observeJournal`), resumable,
 *     nudged by that same `SaveClient`'s emitter, so a local write is seen
 *     at once and the poll is only a safety;
 *   - a follower (`followStore`) observes the journal and hands each change
 *     to an FTS5 index (`ftsSearch` over `alreadyKept`), and keeps its
 *     position in a table of its own, so an object woken from eviction
 *     reads the journal from where it stopped instead of sweeping;
 *   - `read` answers `?search=` from that index and passes every other
 *     locator to the records.
 *
 * A search answers what the follower has indexed: a write is found once
 * the follower has handed it on, moments after `receive` returns (the
 * nudge wakes it in the same object). `follower.caughtUp()` waits for it.
 *
 * While the follower sweeps (the first time it runs, and whenever the
 * journal let go of what it had not read), the index is not whole, and a
 * search is not answered from part of it: it is refused in its slot, with
 * `filling`, or with `engine` and the failure when the sweep is failing
 * (`refusal.ts`). Once the sweep ends, a search is answered; what lags
 * then is only the writes the follower has yet to hand on.
 *
 * Every knob is the caller's. The records are bytes (`BYTES_ENTITY`): the
 * node stores what it is sent and reads no payload, except through the
 * protocol's `textOf`.
 *
 * ## The clock
 *
 * Deployed, a Worker's clock does not move while its code runs; it moves
 * on I/O. `ftsSearch` keeps `deadlineMs` by reading the clock between
 * statements, and every statement here is synchronous, in-process SQLite.
 * Whether a Durable Object's clock moves across `sql.exec` is not
 * documented; if it does not, a deadline is only checked across awaits
 * that do I/O, and a slow search runs to its end. Locally (`workerd`,
 * `wrangler dev`) the clock moves, and the deadline holds as it does
 * anywhere else.
 */

import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../clients/mod.ts";
import { BYTES_ENTITY, type EntityRecord } from "../entity.ts";
import { isValidIdentifier } from "../identifiers.ts";
import {
  type JournalChange,
  type JournalLayout,
  journalled,
  observeJournal,
} from "../journal.ts";
import { observeNudge, withObserve } from "../observe/mod.ts";
import type { SqliteExecutor } from "../sqlite/mod.ts";
import { SqliteStore } from "../sqlite/store.ts";
import {
  backfillFts,
  ftsSearch,
  type FtsSearchOptions,
  gatedFtsSearch,
  provisionFtsSearch,
} from "../search/fts5.ts";
import { checkCost, type SearchCostSink } from "../search/cost.ts";
import { type SearchRefusal, searchRefusal } from "../search/refusal.ts";
import {
  alreadyKept,
  type Follower,
  type FollowPosition,
  followStore,
} from "../search/follow.ts";
import type { TextOf } from "../search/text.ts";

/**
 * The most terms a compound `SELECT` may hold in a Durable Object's
 * SQLite: a statement of more is refused ("too many terms in compound
 * SELECT"). The index asks about this many searches in one statement
 * (`FtsSearchOptions.batch`). Measured in `workerd`, where the suite asks
 * the engine for it; SQLite as it ships takes 500.
 */
export const DURABLE_COMPOUND_SELECT = 5;

/** A statement's cursor, as much of it as the executor reads. */
export interface DurableSqlCursor {
  toArray(): Record<string, unknown>[];
  /** Rows read so far; final once the cursor is read to its end. */
  readonly rowsRead: number;
  /** Rows written so far; final once the cursor is read to its end. */
  readonly rowsWritten: number;
}

/** The parts of `ctx.storage` the executor uses. */
export interface DurableStorage {
  readonly sql: {
    exec(query: string, ...bindings: unknown[]): DurableSqlCursor;
  };
  transactionSync<T>(fn: () => T): T;
}

/** What one statement cost, as its cursor says. */
export interface SqlCost {
  rowsRead: number;
  rowsWritten: number;
}

/** Told what each statement cost; null: nobody is told. */
export type SqlMeter = ((cost: SqlCost) => void) | null;

/**
 * The `SqliteExecutor` seam over a Durable Object's SQL storage. `meter`
 * is required: pass null to count nothing.
 */
export function durableExecutor(
  storage: DurableStorage,
  meter: SqlMeter,
): SqliteExecutor {
  if (
    !storage || typeof storage.sql?.exec !== "function" ||
    typeof storage.transactionSync !== "function"
  ) {
    throw new Error(
      "durableExecutor: storage is required, with sql.exec and transactionSync (a SQLite-backed Durable Object)",
    );
  }
  if (meter !== null && typeof meter !== "function") {
    throw new Error("durableExecutor: meter is a function, or null");
  }
  let depth = 0;
  const executor: SqliteExecutor = {
    query(sql, args = []) {
      const cursor = storage.sql.exec(sql, ...args);
      const rows = cursor.toArray();
      const cost = {
        rowsRead: cursor.rowsRead,
        rowsWritten: cursor.rowsWritten,
      };
      meter?.(cost);
      // The same counts go back with the rows, so that whoever ran the
      // statement can count it to the read it ran it for.
      return { rows, rowCount: cursor.rowsWritten, ...cost };
    },
    transaction(fn) {
      if (depth > 0) return fn(executor);
      depth++;
      try {
        return storage.transactionSync(() => fn(executor));
      } finally {
        depth--;
      }
    },
  };
  return executor;
}

/** The journal the node keeps, and how its observe reads it. */
export interface DurableJournalOptions {
  /** As given to `journalled`: at least one; `follow.prefix` under a scope. */
  journals: JournalLayout[];
  /** The record an entry is kept as, in `BYTES_ENTITY`. */
  entry: (change: JournalChange) => EntityRecord;
  /** The URI an entry names, as the node reads the entry. */
  changeOf: (entry: Output) => string;
  /** Entries each journal keeps. */
  retain: number;
  /** Entries read per tail. */
  limit: number;
  /**
   * Milliseconds between looks once the journal's head is reached. The
   * emitter nudge wakes it on every local write; the poll finds writes
   * made past this node. A pending timer keeps the object awake.
   */
  poll: number;
}

/** The FTS5 index, as `provisionFtsSearch` and `ftsSearch` take it. */
export interface DurableSearchOptions {
  textOf: TextOf;
  scope: string[];
  table: string;
  /** FTS5 prefix lists, in letters; `[]` keeps none. */
  prefixes: number[];
  deadlineMs: number;
}

/** The follower that keeps the index in step. */
export interface DurableFollowOptions {
  /** Followed: ends in "/", literal, under one of `journal.journals`. */
  prefix: string;
  /** URIs handed on per round, and records per backfill run. */
  batch: number;
  /** Milliseconds to wait after a failed round. */
  retry: number;
}

export interface DurableSearchNodeOptions {
  storage: DurableStorage;
  /** See `durableExecutor`. */
  meter: SqlMeter;
  /**
   * Told what each read of the node cost: the index's statements and
   * their rows (read and written as this object's cursors count them),
   * the rows answered, by search where that is exact. Required: `null`
   * tells nobody. See `../search/cost.ts`.
   */
  cost: SearchCostSink;
  /** The records' table prefix (`SqliteStore`). */
  table: string;
  journal: DurableJournalOptions;
  search: DurableSearchOptions;
  follow: DurableFollowOptions;
}

export interface DurableSearchNode {
  /** `receive`, `read` (with `?search=`), `observe`, `status`. */
  node: ProtocolInterfaceNode;
  /** The follower; `caughtUp()` waits until the index holds every write. */
  follower: Follower;
  /** The executor every part uses. */
  executor: SqliteExecutor;
  /** Stop the follower. The position saved last is where a wake resumes. */
  stop(): Promise<void>;
}

function required(who: string, what: string, value: unknown): void {
  if (value === undefined) throw new Error(`${who}: ${what} is required`);
}

/**
 * Make the tables, start the follower from its saved position, and answer
 * the node. Call it once per object, before it serves a request (inside
 * `ctx.blockConcurrencyWhile`, or awaited by each request).
 */
export async function durableSearchNode(
  options: DurableSearchNodeOptions,
): Promise<DurableSearchNode> {
  const who = "durableSearchNode";
  const o = options ?? ({} as DurableSearchNodeOptions);
  for (
    const key of ["meter", "cost", "table", "journal", "search", "follow"]
  ) {
    required(who, key, (o as unknown as Record<string, unknown>)[key]);
  }
  if (!isValidIdentifier(o.table)) {
    throw new Error(`${who}: table must be an identifier: ${o.table}`);
  }
  const executor = durableExecutor(o.storage, o.meter);
  const { journal, search, follow } = o;
  for (
    const key of [
      "journals",
      "entry",
      "changeOf",
      "retain",
      "limit",
      "poll",
    ] as const
  ) required(who, `journal.${key}`, journal[key]);
  for (
    const key of ["textOf", "scope", "table", "prefixes", "deadlineMs"] as const
  ) required(who, `search.${key}`, search[key]);
  for (const key of ["prefix", "batch", "retry"] as const) {
    required(who, `follow.${key}`, follow[key]);
  }

  const sqlite = new SqliteStore(o.table, executor);
  await sqlite.provisionEntity(sqlite.entitySupport(BYTES_ENTITY));
  provisionFtsSearch(executor, search.table, { prefixes: search.prefixes });
  const positions = `${search.table}_follow`;
  executor.query(
    `CREATE TABLE IF NOT EXISTS "${positions}" (id INTEGER PRIMARY KEY CHECK (id = 1), position TEXT NOT NULL)`,
  );

  const store = journalled(sqlite, {
    journals: journal.journals,
    entry: journal.entry,
    retain: journal.retain,
  });
  // One client writes; its emitter is the nudge. Another reads, so that
  // observe through it is the journal's, never the emitter's.
  const writer = new SaveClient(mapToBytes, BYTES_ENTITY, store);
  const plain = new SaveClient(mapToBytes, BYTES_ENTITY, store);
  const reader = withObserve(
    plain,
    observeJournal({
      node: plain,
      journals: journal.journals,
      changeOf: journal.changeOf,
      limit: journal.limit,
      poll: journal.poll,
      nudge: observeNudge(writer, `${follow.prefix}**`),
    }),
  );

  const ftsOptions: FtsSearchOptions = {
    executor,
    textOf: search.textOf,
    scope: search.scope,
    table: search.table,
    deadlineMs: search.deadlineMs,
    // Not the caller's to choose: it is what this engine takes.
    batch: DURABLE_COMPOUND_SELECT,
    cost: checkCost(o.cost, who),
  };
  const saved = executor.query(`SELECT position FROM "${positions}"`).rows[0];
  const position: FollowPosition | null = saved === undefined
    ? null
    : JSON.parse(String(saved.position));
  // Whole from the start: it resumes a journal it has followed, and owes
  // no sweep. Otherwise a sweep must begin and end first.
  const resumed = position !== null && position.resume !== null &&
    !position.sweeping;
  /** Why the index cannot be searched now; null: it is whole. */
  const unfilled = (): SearchRefusal | null => {
    const lag = follower.lag();
    if (!lag.sweeping && (resumed || lag.sweeps > 0)) return null;
    if (lag.lastError !== null) {
      return searchRefusal(
        "engine",
        `${who}: the index's fill failed, and it is not answered part-filled: ${lag.lastError}`,
        "the index's fill",
      );
    }
    return searchRefusal(
      "filling",
      `${who}: the index is filling (${lag.sweepRecords} records listed, at ${
        lag.sweepMark ?? "the head"
      }); it is answered once its fill completes, never part-filled`,
    );
  };
  const searching = gatedFtsSearch(reader, ftsOptions, unfilled);

  const follower = followStore({
    store: reader,
    prefix: follow.prefix,
    // The follower's own node answers no read: nobody to tell.
    target: ftsSearch(alreadyKept(reader, follow.prefix), {
      ...ftsOptions,
      cost: null,
    }),
    backfill: ({ from, budget }) =>
      backfillFts(reader, ftsOptions, { from, budget }),
    position,
    savePosition: (p) => {
      executor.query(
        `INSERT INTO "${positions}" (id, position) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET position = excluded.position`,
        [JSON.stringify(p)],
      );
      return Promise.resolve();
    },
    batch: follow.batch,
    retry: follow.retry,
  });

  // The writer as any node: what it is sent is checked by its store.
  const writes = writer as unknown as ProtocolInterfaceNode;
  const node: ProtocolInterfaceNode = {
    receive: (outputs) => writes.receive(outputs),
    read: (locators) => searching.read(locators),
    observe: (locators, signal) => reader.observe(locators, signal),
    async status() {
      const status = await searching.status();
      const lag = follower.lag();
      return {
        ...status,
        details: {
          ...(status.details ?? {}),
          follower: {
            inStep: lag.inStep,
            pending: lag.pending,
            sweeping: lag.sweeping,
            lastError: lag.lastError,
          },
        },
      };
    },
  };
  return { node, follower, executor, stop: () => follower.stop() };
}
