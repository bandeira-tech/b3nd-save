/**
 * @module
 * An FTS5 index written inside the store's own transaction.
 *
 *     const sqlite = new SqliteStore("t", executor);
 *     provisionFtsSearch(executor, "t_search", { prefixes: [], times: false });
 *     const store = indexed(sqlite, {
 *       executor,
 *       payload: (record) => record.payload,   // BYTES_ENTITY
 *       textOf,
 *       timeOf: null,              // or the protocol's time, with times: true
 *       scope: ["mutable://app/"],
 *       table: "t_search",
 *     });
 *     const records = new SaveClient(mapToBytes, BYTES_ENTITY, store);
 *     const node = ftsSearch(records, {
 *       executor, textOf, timeOf: null, scope: ["mutable://app/"],
 *       table: "t_search",
 *       receive: "pass",           // the index is written below, by the store
 *       deadlineMs: 2_000,
 *       batch: 40,
 *       cost: null,
 *     });
 *
 * `ftsSearch` with `receive: "index"` writes the index after the node
 * behind has kept the records, in a transaction of its own: two
 * transactions, and a window between them. `indexed` is the other way.
 * It wraps the store, as `journalled` does, and its `write` is the
 * store's write and the index's in ONE transaction, the store's own: the
 * records of a batch, whatever else the batch holds, and their words land
 * together or not at all; in an index that keeps times (`times: true`),
 * each record's time with them, in the same row. A write is found by the next search, and
 * nothing follows the store: no journal, no follower, no position kept.
 *
 * ## Mounting it on a node that is already there
 *
 * Nothing here owns the database or the node. The write side goes where
 * the store is made, the read side goes around whatever node reads it:
 *
 *   - **Write side: the store.** `indexed(new SqliteStore(prefix,
 *     executor), …)` over the executor the store was made with, whatever
 *     it is built on. Whoever writes through the store (a `SaveClient`, a
 *     wrapper in front of it that adds rows of its own to the batch) need
 *     not know: one `store.write` is one transaction, and the index is in
 *     it.
 *   - **Read side: the node.** `ftsSearch(node, { …, receive: "pass" })`
 *     answers `?search=` locators and passes every other locator, and
 *     every `receive`, `observe` and `status`, to `node` untouched. A
 *     wrapper that answers locators of its own (a tail, an observe) goes
 *     in front of it and passes the rest down, searches among them.
 *
 * ## Which rows are indexed
 *
 * A store sees every row of a batch, the application's records and the
 * rest: a position a wrapper keeps beside them, a leaf that repeats what
 * its children say. Two things keep a row out, both the caller's:
 *
 *   - `scope`: a row outside it is not looked at;
 *   - `textOf`: a row whose text is null or holds no words is not
 *     indexed, and is taken out if it was. With an index declaration
 *     (`interpret` in `./declaration.ts`), `covers` and `except` say
 *     which URIs have text at all, and `textOf` answers null for every
 *     other.
 *
 * So a record rewritten to a payload its text pointers find nothing in (a
 * tombstone, `{ "deleted": true }`) drops out of the index, as one
 * deleted does.
 *
 * ## The transaction
 *
 * The store opens it (`SqliteStore.writeWith`), and the index writes on
 * the executor that transaction hands it. Nothing here opens another, so
 * it runs the same on an executor whose `transaction` joins a transaction
 * already open and on one that does not: there is no transaction inside a
 * transaction to join. When the index cannot be written the transaction
 * is taken back, and the store answers every entry of the batch as failed
 * with what the index said.
 *
 * `executor` must be the one the store was made with: the index's tables
 * live in the store's database, or one transaction could not hold both.
 * It is read here once, to check the index's layout.
 *
 * Records written before the index was there, or past this store, are
 * filled in by `backfillFts`, as for any FTS5 index.
 */

import type {
  DeleteResult,
  StatusResult,
} from "@bandeira-tech/b3nd-core/types";
import type { EntityStore } from "../entity-store.ts";
import type { EntityMeta, EntityRecord } from "../entity.ts";
import type { SqliteExecutor } from "../sqlite/mod.ts";
import type { StoreWriteResult } from "../types.ts";
import { type FtsIndexOptions, openIndex } from "./fts5.ts";

/**
 * A store whose write can carry more work in its own transaction: what
 * `indexed` needs of the store it wraps. `SqliteStore` is one.
 */
export interface IndexedMedium<TMeta extends EntityMeta = EntityMeta> {
  /**
   * `write`, with `also` run in the same transaction, after the rows are
   * written: handed the transaction's executor and the entries accepted,
   * each record as stored. A throw from `also` takes the write back.
   */
  writeWith(
    meta: TMeta,
    entries: { uri: string; record: EntityRecord }[],
    also:
      | ((
        tx: SqliteExecutor,
        written: { uri: string; record: EntityRecord }[],
      ) => void)
      | null,
  ): Promise<StoreWriteResult[]>;
  /** `delete`, likewise: `also` is handed the URIs deleted. */
  deleteWith(
    meta: TMeta,
    uris: string[],
    also: ((tx: SqliteExecutor, deleted: string[]) => void) | null,
  ): Promise<DeleteResult[]>;
}

/** True when `store` can carry an index in its write's transaction. */
export function canIndex<TMeta extends EntityMeta>(
  store: EntityStore<TMeta>,
): store is EntityStore<TMeta> & IndexedMedium<TMeta> {
  const medium = store as Partial<IndexedMedium<TMeta>> | null;
  return typeof medium?.writeWith === "function" &&
    typeof medium?.deleteWith === "function";
}

export interface IndexedOptions extends FtsIndexOptions {
  /**
   * What of a stored record `textOf` is handed. The store keeps records;
   * a protocol says what a payload's text is. For `BYTES_ENTITY`, the
   * bytes: `(record) => record.payload`. Required: nothing here assumes
   * which field a record's payload is.
   */
  payload: (record: EntityRecord, uri: string) => unknown;
}

/**
 * `store`, with the FTS5 index in `options.table` written in the same
 * transaction as every write and delete. Reads pass through. Throws when
 * `store` cannot run more work in its write's transaction
 * (`IndexedMedium`), or when the index's tables are not there or are of
 * another layout (`provisionFtsSearch` makes them).
 */
export function indexed<TMeta extends EntityMeta>(
  store: EntityStore<TMeta>,
  options: IndexedOptions,
): EntityStore<TMeta> {
  const who = "indexed";
  if (!store || typeof store.write !== "function") {
    throw new Error(`${who}: store is required`);
  }
  if (!canIndex(store)) {
    throw new Error(
      `${who}: this store cannot write an index in its own transaction: it has no writeWith and deleteWith (SqliteStore has)`,
    );
  }
  if (typeof options?.payload !== "function") {
    throw new Error(
      `${who}: payload is required: what of a stored record textOf reads (for BYTES_ENTITY, (record) => record.payload)`,
    );
  }
  const { payload } = options;
  const index = openIndex(options, who);

  return {
    entitySupport: (schema) => store.entitySupport(schema),
    entityStatus: (meta) => store.entityStatus(meta),
    provisionEntity: (meta) => store.provisionEntity(meta),
    read: (meta, urls) => store.read(meta, urls),
    write: (meta, entries) =>
      store.writeWith(meta, entries, (tx, written) => {
        const changes = written
          .filter(({ uri }) => index.covers(uri))
          .map(({ uri, record }) => index.changeFor(uri, payload(record, uri)));
        if (changes.length > 0) index.apply(changes, undefined, tx);
      }),
    delete: (meta, uris) =>
      store.deleteWith(meta, uris, (tx, deleted) => {
        const changes = deleted
          .filter((uri) => index.covers(uri))
          .map((uri) => ({ uri, words: null }));
        if (changes.length > 0) index.apply(changes, undefined, tx);
      }),
    async status(): Promise<StatusResult> {
      const status = await store.status();
      return {
        ...status,
        details: {
          ...(status.details ?? {}),
          indexed: `writes and deletes under ${
            index.scope.join(", ")
          } are indexed in "${options.table}", in the write's own transaction`,
        },
      };
    },
    capabilities: () => store.capabilities?.() ?? {},
  };
}
