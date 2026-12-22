/**
 * MemoryStore — in-memory reference implementation of `EntityStore`.
 *
 * One flat `Map<uri, EntityRecord>` per provisioned entity, keyed by
 * the entity's name. `BYTES_ENTITY` is just another entity here — its
 * records sit in the same map as any custom entity.
 *
 * ## Lifecycle
 *
 * `entitySupport(schema)` is pure: it walks the schema's fields,
 * picks the first recognised `TYPE_TAGS` entry per field as the
 * canonical tag, and returns the operational handle (declared field
 * set, bytes-field set, signature for collision detection, support
 * report). `provisionEntity(meta)` allocates the bucket and stores
 * the meta's signature so future collisions can be detected.
 * `entityStatus(meta)` returns `"live"` only when the cached
 * signature matches `meta` exactly — a same-name-different-shape
 * schema reports `"unprovisioned"`, where "shape" includes the
 * canonical type tag of each field (so changing `["string"]` to
 * `["bigint"]` on an existing field name is a collision, mirroring
 * what SQL backends catch via column-type introspection).
 *
 * Writes/reads/deletes consume the meta directly: there is no
 * per-call cache lookup gate. If `meta`'s bucket does not exist on
 * this store, `write` and `delete` surface the medium's natural
 * "not provisioned" storage failure per entry; `read` returns misses.
 *
 * ## Validation
 *
 * A record under `meta` may only contain keys declared in
 * `meta.declared`. Extra keys produce a per-entry
 * `StoreWriteResult` failure. The store does not coerce.
 *
 * `payload: ReadableStream` (and any other field whose type tag is
 * `"bytes"`) is collected to `Uint8Array` via `toBytes` before the
 * record lands in the bucket. That coercion runs for every entity
 * that declares a bytes field; nothing about it is bytes-entity-
 * specific.
 *
 * ## Read pipeline
 *
 * `read()` routes through `dispatchRead` (same shell every other store
 * uses) with four handlers — `read`, `ls`, `count`, `find`. The
 * handlers are simple iterators over the bucket:
 * - `ls` / `count`: shallow walk (direct leaves only — the
 *   `rest.includes("/")` cutoff in `_walkShallow`).
 * - `find` (v2 §3.5): deep walk (every key under the prefix, any
 *   depth — `_walkRecursive`).
 *
 * `pushDownFind` is left **false**: memory has no engine to leverage
 * for push-down, so the handler returns the raw deep walk and dispatch
 * applies the glob, sort, cursor, limit, format, and appends the
 * cursor-as-trailing-slot. This keeps the ls/find shape symmetric
 * (shallow walk vs deep walk; dispatch post-processes both) and avoids
 * duplicating `applyReadParams` plumbing inside the find handler.
 *
 * `status().fns` advertises `["read", "ls", "count", "find"]`.
 */

import type {
  DeleteResult,
  Output,
  StatusResult,
} from "@bandeira-tech/b3nd-core/types";
import { dispatchRead } from "../dispatch.ts";
import { applyReadParams } from "../read.ts";
import { storageFailure } from "../errors.ts";
import { toBytes } from "../payload.ts";
import type { StoreCapabilities, StoreWriteResult } from "../types.ts";
import type { EntityStore } from "../entity-store.ts";
import {
  type JournalMedium,
  type JournalOp,
  type JournalPlan,
  seqKey,
  seqOf,
} from "../journal.ts";
import {
  type EntityMeta,
  type EntityRecord,
  type EntitySchema,
  type EntitySupport,
  TYPE_TAGS,
} from "../entity.ts";

const STORE_NAME = "MemoryStore";
const KNOWN_TAGS: ReadonlySet<string> = new Set(Object.values(TYPE_TAGS));

/**
 * MemoryStore-specific entity handle.
 *
 * `declared` and `bytesFields` drive the per-write extras check and
 * bytes-field normalisation. `signature` is the canonical string for
 * collision detection in `entityStatus` / `provisionEntity`.
 */
export interface MemoryEntityMeta extends EntityMeta {
  readonly declared: ReadonlySet<string>;
  readonly bytesFields: ReadonlySet<string>;
  readonly signature: string;
}

interface Bucket {
  readonly signature: string;
  readonly records: Map<string, EntityRecord>;
}

/**
 * A record sharing nothing mutable with `record`. Every other backend
 * gives this by serializing; here the caller's bytes would otherwise be
 * the store's, and a change to one a silent change to the other.
 */
function ownRecord<T>(record: T): T {
  if (record === null || typeof record !== "object") return record;
  return Object.fromEntries(
    Object.entries(record).map(([name, value]) => [
      name,
      // `slice` and not a structured clone, which would copy the whole
      // buffer behind a small view.
      value instanceof Uint8Array ? value.slice() : structuredClone(value),
    ]),
  ) as T;
}

export class MemoryStore
  implements EntityStore<MemoryEntityMeta>, JournalMedium<MemoryEntityMeta> {
  private readonly buckets = new Map<string, Bucket>();
  /** Each journal's newest number, per bucket, once asked. */
  private readonly journalHeads = new WeakMap<
    Map<string, EntityRecord>,
    Map<string, number>
  >();

  // ── Lifecycle ────────────────────────────────────────────────────

  entitySupport(schema: EntitySchema): MemoryEntityMeta {
    const supported: string[] = [];
    const unsupported: { name: string; reason: string }[] = [];
    const bytesFields = new Set<string>();
    // Per-field canonical tag — the first recognised TYPE_TAGS entry in
    // declaration order, matching how SQL backends pick a column type.
    // Two schemas that resolve to different canonical tags for the same
    // field name carry incompatible expectations and must collide.
    const canonical = new Map<string, string>();

    for (const field of schema.fields) {
      const first = field.type.find((t) => KNOWN_TAGS.has(t));
      if (first === undefined) {
        unsupported.push({
          name: field.name,
          reason: field.type.length === 0
            ? "field declares no type tags"
            : `no recognised tag in [${field.type.join(", ")}]`,
        });
        continue;
      }
      supported.push(field.name);
      canonical.set(field.name, first);
      if (first === TYPE_TAGS.BYTES) bytesFields.add(field.name);
    }

    const support: EntitySupport = {
      entity: schema.name,
      supported,
      unsupported,
    };
    return {
      support,
      declared: new Set(supported),
      bytesFields,
      signature: computeSignature(schema.name, canonical),
    };
  }

  // deno-lint-ignore require-await
  async entityStatus(
    meta: MemoryEntityMeta,
  ): Promise<"live" | "unprovisioned"> {
    const bucket = this.buckets.get(meta.support.entity);
    if (!bucket) return "unprovisioned";
    return bucket.signature === meta.signature ? "live" : "unprovisioned";
  }

  // deno-lint-ignore require-await
  async provisionEntity(meta: MemoryEntityMeta): Promise<void> {
    const existing = this.buckets.get(meta.support.entity);
    if (existing) {
      if (existing.signature !== meta.signature) {
        throw new Error(
          `${STORE_NAME}: entity '${meta.support.entity}' is already ` +
            `provisioned with a different shape`,
        );
      }
      return;
    }
    this.buckets.set(meta.support.entity, {
      signature: meta.signature,
      records: new Map(),
    });
  }

  // ── Write ────────────────────────────────────────────────────────

  async write(
    meta: MemoryEntityMeta,
    entries: { uri: string; record: EntityRecord }[],
  ): Promise<StoreWriteResult[]> {
    const bucket = this.buckets.get(meta.support.entity);
    const results: StoreWriteResult[] = [];

    for (const { uri, record } of entries) {
      if (!bucket) {
        results.push({
          success: false,
          ...storageFailure(
            new Error(
              `${STORE_NAME}: entity '${meta.support.entity}' is not provisioned`,
            ),
            "Entity not provisioned",
            uri,
          ),
        });
        continue;
      }
      const extras = Object.keys(record).filter((k) => !meta.declared.has(k));
      if (extras.length > 0) {
        results.push({
          success: false,
          ...storageFailure(
            new Error(
              `record contains keys not declared in schema '${meta.support.entity}': ${
                extras.join(", ")
              }`,
            ),
            "Schema mismatch",
            uri,
          ),
        });
        continue;
      }

      try {
        const normalised = needsBytesNormalisation(record, meta.bytesFields)
          ? await normaliseBytesFields(record, meta.bytesFields)
          : record;
        bucket.records.set(uri, ownRecord(normalised));
        results.push({ success: true });
      } catch (err) {
        results.push({
          success: false,
          ...storageFailure(err, "Write failed", uri),
        });
      }
    }
    return results;
  }

  // ── Read ─────────────────────────────────────────────────────────

  async read<T = EntityRecord | undefined>(
    meta: MemoryEntityMeta,
    urls: string[],
  ): Promise<Output<T>[]> {
    const bucket = this.buckets.get(meta.support.entity);
    const out = await dispatchRead<unknown>(urls, STORE_NAME, {
      read: (p) => bucket?.records.get(p.uri),
      ls: (p) =>
        applyReadParams(
          this._walkShallow(bucket?.records, p.uri),
          p.params,
          STORE_NAME,
        ),
      count: (p) => this._walkShallow(bucket?.records, p.uri).length,
      // v2 §3.5: find walks the entire bucket under the URI prefix
      // (no shallow `/` cutoff). With `pushDownFind: false`, dispatch
      // applies the glob, sort, cursor, limit, format, and appends the
      // cursor-as-trailing-slot. The handler's only job is to return
      // every Output under the prefix — routed through `applyReadParams`
      // so `format=uris` returns `string[]` (dispatch's post-filter
      // path inspects rows differently depending on format). By the
      // time the handler runs, dispatch has stripped pattern, cursor,
      // limit, page, and fields; `applyReadParams` ends up as a thin
      // format + uri-sort pass. Memory has no engine to leverage for
      // push-down — iteration IS the work — so the symmetric shape
      // (ls = shallow walk, find = deep walk; dispatch post-processes
      // both) keeps the code minimal.
      find: (p) =>
        applyReadParams(
          this._walkRecursive(bucket?.records, p.uri),
          p.params,
          STORE_NAME,
        ),
    });
    // Copied last, so a page copies the rows it answers and no others.
    return out.map(([url, payload]): Output<T> => [
      url,
      (Array.isArray(payload)
        ? payload.map((row) =>
          Array.isArray(row) ? [row[0], ownRecord(row[1])] : row
        )
        : ownRecord(payload)) as T,
    ]);
  }

  /**
   * Walk the bucket once and return every direct leaf under `uri` (the
   * key has no further `/` past the prefix). Powers `ls` and `count`.
   * The shallow `rest.includes("/")` cutoff is what makes this an `ls`
   * walk; `_walkRecursive` is the matching deep walk for `find`.
   */
  private _walkShallow(
    bucket: Map<string, EntityRecord> | undefined,
    uri: string,
  ): Output<EntityRecord>[] {
    if (!bucket) return [];
    const prefix = uri.endsWith("/") ? uri : `${uri}/`;
    const out: Output<EntityRecord>[] = [];
    for (const [k, rec] of bucket) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      if (rest.length === 0 || rest.includes("/")) continue;
      out.push([k, rec]);
    }
    return out;
  }

  /**
   * Walk the bucket once and return every record whose URI starts with
   * the prefix — at any depth. Powers `fn=find`. Unlike `_walkShallow`,
   * there is no `/` cutoff: keys with further slashes past the prefix
   * are kept. Dispatch applies the glob (and sort/cursor/limit/format)
   * on top.
   */
  private _walkRecursive(
    bucket: Map<string, EntityRecord> | undefined,
    uri: string,
  ): Output<EntityRecord>[] {
    if (!bucket) return [];
    // For find the prefix is whatever the parser produced. When the
    // caller wrote `mutable://room/**` the parser gives us
    // `mutable://room/` (trailing `/` from `splitLocatorGlob`); when
    // they wrote `mutable://room/alice/**` we get `mutable://room/alice/`.
    // Either way we include every key whose prefix matches, no further
    // truncation — that's what makes this the "deep" walk.
    const out: Output<EntityRecord>[] = [];
    for (const [k, rec] of bucket) {
      if (k.startsWith(uri) && k !== uri) out.push([k, rec]);
    }
    return out;
  }

  // ── Delete ───────────────────────────────────────────────────────

  delete(
    meta: MemoryEntityMeta,
    uris: string[],
  ): Promise<DeleteResult[]> {
    const bucket = this.buckets.get(meta.support.entity);
    const results: DeleteResult[] = [];
    for (const uri of uris) {
      if (!bucket) {
        results.push({
          success: false,
          ...storageFailure(
            new Error(
              `${STORE_NAME}: entity '${meta.support.entity}' is not provisioned`,
            ),
            "Entity not provisioned",
            uri,
          ),
        });
        continue;
      }
      try {
        bucket.records.delete(uri);
        results.push({ success: true });
      } catch (err) {
        results.push({
          success: false,
          ...storageFailure(err, "Delete failed", uri),
        });
      }
    }
    return Promise.resolve(results);
  }

  // ── Journal ──────────────────────────────────────────────────────

  /**
   * Carries a journal (`../journal.ts`) within this process. Records are
   * checked and their streams collected first; from the first change to
   * the last nothing awaits, so no other code in the process runs between
   * them: the changes and their entries land together, and numbers are
   * taken and written in one step, gap-free and in order. There is no
   * other process to promise anything to: the map dies with this one.
   */
  async writeJournalled(
    meta: MemoryEntityMeta,
    ops: JournalOp[],
    plan: JournalPlan,
  ): Promise<StoreWriteResult[]> {
    const bucket = this.buckets.get(meta.support.entity);
    const results: StoreWriteResult[] = new Array(ops.length);
    const ready: { i: number; op: JournalOp; record: EntityRecord | null }[] =
      [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (!bucket) {
        results[i] = {
          success: false,
          ...storageFailure(
            new Error(
              `${STORE_NAME}: entity '${meta.support.entity}' is not provisioned`,
            ),
            "Entity not provisioned",
            op.uri,
          ),
        };
        continue;
      }
      if (op.record === null) {
        ready.push({ i, op, record: null });
        continue;
      }
      const bad = undeclared(meta, op.record);
      if (bad !== null) {
        results[i] = {
          success: false,
          ...storageFailure(new Error(bad), "Schema mismatch", op.uri),
        };
        continue;
      }
      try {
        const record = needsBytesNormalisation(op.record, meta.bytesFields)
          ? await normaliseBytesFields(op.record, meta.bytesFields)
          : { ...op.record };
        ready.push({ i, op, record });
      } catch (err) {
        results[i] = {
          success: false,
          ...storageFailure(err, "Write failed", op.uri),
        };
      }
    }
    if (!bucket || ready.length === 0) return results;

    // From here on nothing awaits. Every change is worked out first, so
    // an entry the codec cannot make leaves the bucket as it was.
    const records = bucket.records;
    let heads = this.journalHeads.get(records);
    if (!heads) this.journalHeads.set(records, heads = new Map());
    const next = new Map<string, number>();
    const changes: [string, EntityRecord | null][] = [];
    try {
      for (const { op, record } of ready) {
        changes.push([op.uri, record]);
        for (const prefix of op.journals) {
          const seq = (next.get(prefix) ?? heads.get(prefix) ??
            newestSeq(records, prefix)) + 1;
          next.set(prefix, seq);
          const entry = plan.entry({
            seq,
            uri: op.uri,
            op: record === null ? "delete" : "write",
          });
          const bad = undeclared(meta, entry) ?? unbuffered(entry, meta);
          if (bad !== null) throw new Error(`journal entry: ${bad}`);
          changes.push([seqKey(prefix, seq), { ...entry }]);
          if (seq - plan.retain >= 1) {
            changes.push([seqKey(prefix, seq - plan.retain), null]);
          }
        }
      }
    } catch (err) {
      const failure = storageFailure(err, "Journal failed");
      for (const { i } of ready) results[i] = { success: false, ...failure };
      return results;
    }
    for (const [uri, record] of changes) {
      if (record === null) records.delete(uri);
      else records.set(uri, record);
    }
    for (const [prefix, seq] of next) heads.set(prefix, seq);
    for (const { i } of ready) results[i] = { success: true };
    return results;
  }

  // ── Status / capabilities ────────────────────────────────────────

  status(): Promise<StatusResult> {
    return Promise.resolve({
      status: "healthy",
      schema: [...this.buckets.keys()].map((n) => `entity:${n}`),
      fns: ["read", "ls", "count", "find"],
    });
  }

  capabilities(): StoreCapabilities {
    return { atomicBatch: false };
  }
}

/**
 * Canonical signature for collision detection. Two metas produced
 * from semantically-identical schemas (same name, same set of
 * supported fields, same canonical type tag per field) yield the same
 * string; any shape difference — including a field whose tag changed
 * from `"string"` to `"bigint"` — yields a different one.
 *
 * Matches the granularity SQL backends get for free via column-type
 * introspection: a tag swap on an existing field is a collision even
 * though the field name is unchanged.
 */
function computeSignature(
  name: string,
  canonical: ReadonlyMap<string, string>,
): string {
  const fields = [...canonical.entries()]
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify({ name, fields });
}

/** Why `record` does not fit `meta`'s declared fields; null: it does. */
function undeclared(
  meta: MemoryEntityMeta,
  record: EntityRecord,
): string | null {
  const extras = Object.keys(record).filter((k) => !meta.declared.has(k));
  return extras.length === 0
    ? null
    : `record contains keys not declared in schema '${meta.support.entity}': ${
      extras.join(", ")
    }`;
}

/** Why an entry's bytes fields are not bytes already; null: they are. */
function unbuffered(record: EntityRecord, meta: MemoryEntityMeta) {
  for (const name of meta.bytesFields) {
    const v = record[name];
    if (v !== undefined && v !== null && !(v instanceof Uint8Array)) {
      return `field '${name}' must be Uint8Array`;
    }
  }
  return null;
}

/** The newest entry's number under `prefix` (0: none), by walking the map. */
function newestSeq(records: Map<string, EntityRecord>, prefix: string): number {
  let newest = 0;
  for (const uri of records.keys()) {
    if (!uri.startsWith(prefix)) continue;
    const seq = seqOf(prefix, uri);
    if (seq > newest) newest = seq;
  }
  return newest;
}

/**
 * Quick predicate: does the record have a `ReadableStream` (or a
 * non-bytes value that needs to be rejected) on any of its bytes
 * fields? Lets the write hot path skip the async normalisation step
 * when every value is already a `Uint8Array`.
 */
function needsBytesNormalisation(
  record: EntityRecord,
  bytesFields: ReadonlySet<string>,
): boolean {
  for (const name of bytesFields) {
    const v = record[name];
    if (v === undefined || v === null) continue;
    if (v instanceof Uint8Array) continue;
    return true;
  }
  return false;
}

/**
 * Collect any `ReadableStream` values on `bytes`-tagged fields into
 * `Uint8Array` and return a shallow-copied record. Non-stream values
 * pass through; this is the same coercion every backend with a
 * non-streaming write path performs, generalised across fields.
 */
async function normaliseBytesFields(
  record: EntityRecord,
  bytesFields: ReadonlySet<string>,
): Promise<EntityRecord> {
  const out: EntityRecord = { ...record };
  for (const name of bytesFields) {
    const v = out[name];
    if (v === undefined || v === null) continue;
    if (v instanceof Uint8Array) continue;
    if (v instanceof ReadableStream) {
      out[name] = await toBytes(v);
      continue;
    }
    throw new Error(
      `field '${name}' must be Uint8Array or ReadableStream, got ${typeof v}`,
    );
  }
  return out;
}
