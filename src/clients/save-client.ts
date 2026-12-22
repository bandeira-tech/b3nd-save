/**
 * SaveClient — unified ProtocolInterfaceNode adapter over an EntityStore.
 *
 * Construction shape:
 *
 *     new SaveClient(mapper, entity, store)
 *
 * Reads on the rig: "receive payloads X, map as Y into entity E,
 * store on S". All three are explicit; the client does not invent
 * defaults.
 *
 * - **mapper** — a {@link SaveMapper}: a bidirectional codec between
 *   wire (uri, payload) and store (uri, record). Runs on every URI hop
 *   in both directions. {@link mapToBytes} and {@link passThroughRecord}
 *   cover the common identity-URI cases.
 * - **entity** — the {@link EntitySchema} of the *store record*. This
 *   is what the store's `entitySupport` inspects and what
 *   `mapper.toStore` must produce records matching. Use
 *   {@link BYTES_ENTITY} for opaque-bytes stores.
 * - **store** — any {@link EntityStore}. Every backend in this
 *   package implements it.
 *
 * ## Lifecycle
 *
 * SaveClient is pure: it computes its `EntityMeta` once at
 * construction (via `store.entitySupport(target)`, which is a pure
 * function) and reuses it on every `receive`/`read`/`delete`. There
 * is no lifecycle method on the client — provisioning the underlying
 * store is the **caller's** job, handled out of band (app boot for
 * production, test setup for tests):
 *
 *     await store.provisionEntity(store.entitySupport(target));
 *     const client = new SaveClient(mapper, target, store);
 *
 * If the caller skips provisioning, the backend surfaces its natural
 * failure on first IO (storage error for write/delete, throw or miss
 * for read) — same as calling any other `EntityStore` method against
 * an unprovisioned entity.
 *
 * ## URI translation
 *
 * Every wire URI hitting SaveClient goes through `mapper.toStore` before
 * reaching the store; every URI coming back out goes through
 * `mapper.fromStore`. The store never sees wire URIs — it only ever
 * sees store URIs. Observe emissions are keyed on the wire URI so
 * downstream consumers see the vocabulary the rig routes in.
 *
 * Wire shape: a `receive` message is `Output<TIn | null>` —
 * `[uri, payload]` where `payload === null` is the delete-by-convention.
 *
 * A `SaveClient` is a one-shot, isolated thing: each one routes one
 * entity, and routing a different entity means constructing a
 * different client.
 */

import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
  StatusResult,
} from "@bandeira-tech/b3nd-core/types";
import { ObserveEmitter } from "@bandeira-tech/b3nd-core";
import type { EntityStore } from "../entity-store.ts";
import type { EntityMeta, EntityRecord, EntitySchema } from "../entity.ts";
import type { StorePayload } from "../types.ts";

/** A value or a Promise for that value. */
type MaybeAsync<T> = T | Promise<T>;

/**
 * Bidirectional codec between the wire vocabulary
 * `(wireUri, wirePayload)` and the store vocabulary
 * `(storeUri, storeRecord)`.
 *
 * - **`toStore(wireUri, payload?)`** runs on every request going into
 *   the store (write, read, delete). When `payload` is present, both
 *   URI and record are transformed; when absent (URI-only ops), only
 *   the URI is meaningful and `record` MAY be omitted from the return.
 * - **`fromStore(storeUri, record?)`** runs on every result coming out
 *   of the store. Return `null` to drop a foreign entry (a store URI
 *   the mapper does not recognize — e.g. a stray file the app did not
 *   write). When `record` is absent (URI-only op / miss), only the
 *   translated URI is meaningful.
 *
 * The mapper is the single "opinion" locus: URI shape choices,
 * on-medium encoding, and any per-schema validation all live here.
 * The store below never sees a wire URI and never coerces its bytes.
 */
export interface SaveMapper<TIn = unknown, TOut = TIn> {
  toStore(wireUri: string, payload?: TIn): MaybeAsync<{
    uri: string;
    record?: EntityRecord;
  }>;
  fromStore(storeUri: string, record?: EntityRecord): MaybeAsync<
    { uri: string; payload?: TOut } | null
  >;
}

/**
 * Built-in mapper for opaque-bytes wires. URI passes through
 * unchanged; the wire byte payload is wrapped as `{ payload: bytes }`
 * on the way in, unwrapped on the way out. Pair with
 * {@link BYTES_ENTITY}.
 */
export const mapToBytes: SaveMapper<StorePayload, StorePayload> = {
  toStore: (uri, bytes) => ({
    uri,
    record: bytes !== undefined ? { payload: bytes } : undefined,
  }),
  fromStore: (uri, record) => ({
    uri,
    payload: record === undefined
      ? undefined
      : (record.payload as StorePayload | undefined),
  }),
};

/**
 * Built-in mapper for wires that already carry the store's record
 * shape. URI and record pass through unchanged in both directions.
 * Use when the protocol upstream produces a valid `EntityRecord`
 * matching the target schema.
 */
export const passThroughRecord: SaveMapper<EntityRecord, EntityRecord> = {
  toStore: (uri, record) => ({ uri, record }),
  fromStore: (uri, record) => ({ uri, payload: record }),
};

/**
 * True when `row` looks like an `Output` tuple `[uri, payload]`.
 * Used in `read` to distinguish tuple results from `format=uris`
 * (`string[]`) or `fn=count` (`number[]`) return shapes.
 */
function isOutputTuple(row: unknown): row is [string, unknown] {
  return (
    Array.isArray(row) &&
    row.length === 2 &&
    typeof (row as unknown[])[0] === "string"
  );
}

/**
 * True when `arr` is a list of `Output` tuples — the shape ls/find
 * return in their outer payload slot (`[[uri, record], ...]`).
 */
function isOutputArray(arr: unknown): arr is Array<[string, unknown]> {
  return Array.isArray(arr) && (arr.length === 0 || isOutputTuple(arr[0]));
}

/** The slot a listing asked for with `limit=` ends in (see `dispatch.ts`). */
type CursorSlot = [string, { next: string | null }];

/**
 * True when `url` asked for a page: its listing then ends in a cursor
 * slot, whatever else is in it. Asked of the request and not guessed from
 * the answer, because a record may itself look like `{ next }`.
 */
function askedForPage(url: string): boolean {
  const mark = url.indexOf("?");
  return mark >= 0 && new URLSearchParams(url.slice(mark + 1)).has("limit");
}

function isCursorSlot(entry: unknown): entry is CursorSlot {
  if (!isOutputTuple(entry)) return false;
  const slot = entry[1];
  if (slot === null || typeof slot !== "object" || Array.isArray(slot)) {
    return false;
  }
  const next = (slot as { next?: unknown }).next;
  return Object.keys(slot).length === 1 &&
    (typeof next === "string" || next === null);
}

interface PendingDelete {
  wireUri: string;
  storeUri: string;
  /** Its place in the batch received. */
  index: number;
}

interface PendingWrite<TIn> extends PendingDelete {
  record: EntityRecord;
  wire: TIn;
}

export class SaveClient<TIn = unknown, TOut = TIn> extends ObserveEmitter
  implements ProtocolInterfaceNode {
  readonly mapper: SaveMapper<TIn, TOut>;
  readonly target: EntitySchema;
  readonly store: EntityStore;
  /**
   * The store-compiled meta for `target`. Derived once at construction
   * via `store.entitySupport(target)` (pure). Exposed so callers can
   * inspect `meta.support` to see which fields the medium accepted.
   */
  readonly meta: EntityMeta;

  constructor(
    mapper: SaveMapper<TIn, TOut>,
    target: EntitySchema,
    store: EntityStore,
  ) {
    super();
    this.mapper = mapper;
    this.target = target;
    this.store = store;
    this.meta = store.entitySupport(target);
  }

  /**
   * Outputs on one URI apply in the order given. The store takes writes
   * and deletes in separate calls, so an output that would overtake an
   * earlier one on its URI starts a new pair of calls: a delete and a
   * write of the same URI always, two writes of it where the store does
   * not say (`atomicBatch`) that one call applies them in order.
   */
  async receive(msgs: Output<TIn | null>[]): Promise<ReceiveResult[]> {
    const results: ReceiveResult[] = new Array(msgs.length);
    let writes: PendingWrite<TIn>[] = [];
    let deletes: PendingDelete[] = [];
    let pending = new Map<string, "write" | "delete">();
    const ordersWrites = this.store.capabilities?.().atomicBatch === true;
    const inTurn = async (storeUri: string, kind: "write" | "delete") => {
      const before = pending.get(storeUri);
      if (
        before !== undefined &&
        (before !== kind || (kind === "write" && !ordersWrites))
      ) {
        await this._apply(writes, deletes, results);
        writes = [];
        deletes = [];
        pending = new Map();
      }
      pending.set(storeUri, kind);
    };

    for (let i = 0; i < msgs.length; i++) {
      const [wireUri, wirePayload] = msgs[i];
      if (!wireUri || typeof wireUri !== "string") {
        results[i] = { accepted: false, error: "URI is required" };
        continue;
      }
      try {
        if (wirePayload === null) {
          // Delete — URI-only translation.
          const { uri: storeUri } = await this.mapper.toStore(wireUri);
          await inTurn(storeUri, "delete");
          deletes.push({ wireUri, storeUri, index: i });
        } else {
          const { uri: storeUri, record } = await this.mapper.toStore(
            wireUri,
            wirePayload as TIn,
          );
          if (record === undefined) {
            throw new Error(
              "mapper.toStore returned no record for a non-null payload",
            );
          }
          await inTurn(storeUri, "write");
          writes.push({
            wireUri,
            storeUri,
            record,
            wire: wirePayload as TIn,
            index: i,
          });
        }
      } catch (e) {
        results[i] = {
          accepted: false,
          error: e instanceof Error ? e.message : String(e),
        };
      }
    }

    await this._apply(writes, deletes, results);
    return results;
  }

  /** Hand the store one call of writes and one of deletes. */
  private async _apply(
    writes: readonly PendingWrite<TIn>[],
    deletes: readonly PendingDelete[],
    results: ReceiveResult[],
  ): Promise<void> {
    if (writes.length > 0) {
      const writeResults = await this.store.write(
        this.meta,
        writes.map(({ storeUri, record }) => ({ uri: storeUri, record })),
      );
      for (let j = 0; j < writeResults.length; j++) {
        const w = writes[j];
        const r = writeResults[j];
        results[w.index] = { accepted: r.success, error: r.error };
        if (r.success) this._emit(w.wireUri, w.wire);
      }
    }

    if (deletes.length > 0) {
      const delResults = await this.store.delete(
        this.meta,
        deletes.map((d) => d.storeUri),
      );
      const deletedUris: string[] = [];
      for (let j = 0; j < delResults.length; j++) {
        const d = deletes[j];
        const r = delResults[j];
        results[d.index] = { accepted: r.success, error: r.error };
        if (r.success) deletedUris.push(d.wireUri);
      }
      if (deletedUris.length > 0) this._emitDeletes(deletedUris);
    }
  }

  async read<T = TOut | undefined>(urls: string[]): Promise<Output<T>[]> {
    // Translate each wire URI to a store URI up front.
    const storeUris = await Promise.all(
      urls.map(async (u) => (await this.mapper.toStore(u)).uri),
    );

    const rows = await this.store.read<EntityRecord | undefined>(
      this.meta,
      storeUris,
    );

    const out: Output<T>[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      // Output-tuple shape: `[storeUri, payload]`. `payload` is either
      // a leaf (an `EntityRecord` for fn=read; a `string[]` for
      // fn=ls&format=uris; a number for fn=count) or an inner
      // Output-array (fn=ls&format=full / fn=find&format=full).
      if (isOutputTuple(row)) {
        const [storeUri, answered] = row;
        // A listing asked for with `limit=` ends in a cursor slot,
        // `[cursorUri, { next }]`. It is neither a row nor a URI, so it
        // is set aside here and put back after the rows are mapped.
        // Left in, it made a page of URIs look like a single record
        // (`mapToBytes` then answered a miss for the whole page), and
        // in a page of records its `next` was read as a record and lost.
        let slot: CursorSlot | undefined;
        let storePayload: unknown = answered;
        if (
          Array.isArray(answered) && askedForPage(storeUris[i]) &&
          isCursorSlot(answered[answered.length - 1])
        ) {
          slot = answered[answered.length - 1] as CursorSlot;
          storePayload = answered.slice(0, -1);
        }
        const slotBack = async (): Promise<CursorSlot[]> => {
          if (!slot) return [];
          const at = await this.mapper.fromStore(slot[0]);
          if (at === null) return [];
          const next = slot[1].next === null
            ? null
            : (await this.mapper.fromStore(slot[1].next))?.uri ?? null;
          return [[at.uri, { next }]];
        };
        // Nested Output-array (ls/find with format=full) — recurse
        // into each inner tuple so wire URIs and payloads come back
        // out of the mapper on both levels. An empty page is this
        // shape too.
        if (
          isOutputArray(storePayload) &&
          !(storePayload.length > 0 && typeof storePayload[0] === "string")
        ) {
          const inner: Output<unknown>[] = [];
          for (const [innerStoreUri, innerRecord] of storePayload) {
            const innerBack = await this.mapper.fromStore(
              innerStoreUri,
              innerRecord as EntityRecord | undefined,
            );
            if (innerBack === null) continue;
            inner.push([innerBack.uri, innerBack.payload]);
          }
          // The outer URI is typically a prefix (`store://…/`) and the
          // mapper's URI mapping applies to it too. Callers only care
          // about the inner rows on this path but we still translate
          // for symmetry with the leaf branch.
          const outerBack = await this.mapper.fromStore(storeUri);
          if (outerBack === null) continue;
          out.push([outerBack.uri, [...inner, ...await slotBack()] as T]);
          continue;
        }
        // format=uris leaves the outer payload as `string[]` — inner
        // strings are store URIs we need to translate back.
        if (
          Array.isArray(storePayload) &&
          storePayload.every((x) => typeof x === "string")
        ) {
          const inner: string[] = [];
          for (const innerStoreUri of storePayload as string[]) {
            const innerBack = await this.mapper.fromStore(innerStoreUri);
            if (innerBack === null) continue;
            inner.push(innerBack.uri);
          }
          const outerBack = await this.mapper.fromStore(storeUri);
          if (outerBack === null) continue;
          out.push([outerBack.uri, [...inner, ...await slotBack()] as T]);
          continue;
        }
        // fn=count answers a number, not a record. Translate the URI
        // and pass the number through: handing it to `fromStore` as a
        // record loses it under any mapper that unwraps a field
        // (`mapToBytes` read `(n).payload` and answered a miss).
        if (typeof storePayload === "number") {
          const back = await this.mapper.fromStore(storeUri);
          if (back === null) continue;
          out.push([back.uri, storePayload as T]);
          continue;
        }
        // Leaf case: single-URI read.
        const back = await this.mapper.fromStore(
          storeUri,
          storePayload as EntityRecord | undefined,
        );
        if (back === null) continue;
        out.push([back.uri, back.payload as T]);
        continue;
      }
      // Bare-string result (rare — some ls implementations return
      // `string[]` at the top level instead of `[[prefix, uris]]`).
      if (typeof row === "string") {
        const back = await this.mapper.fromStore(row);
        if (back === null) continue;
        out.push([back.uri, undefined as T]);
        continue;
      }
      // Anything else (aggregate numbers, etc.) passes through.
      out.push(row as unknown as Output<T>);
    }
    return out;
  }

  status(): Promise<StatusResult> {
    return this.store.status();
  }
}
