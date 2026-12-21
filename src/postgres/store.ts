/**
 * PostgresStore — PostgreSQL implementation of `EntityStore`.
 *
 * One layout for every schema: `{prefix}_{entity}_data` with `uri TEXT
 * PRIMARY KEY` and one column per supported field, typed by the
 * canonical `TYPE_TAGS` it carries (see `./columns.ts`). `BYTES_ENTITY`
 * is just an entity with one `payload BYTEA` column — no legacy
 * special case.
 *
 * ## Lifecycle
 *
 * `entitySupport(schema)` is pure — it runs `planColumns` and returns
 * a `PostgresEntityMeta` with the target table name, column plans,
 * bytes-column set, and the support report. No IO.
 *
 * `provisionEntity(meta)` runs `CREATE TABLE IF NOT EXISTS` and then
 * verifies the live shape matches the meta (catches same-name-
 * different-shape collisions). `entityStatus(meta)` performs the same
 * check in isolation via `information_schema`.
 *
 * Writes/reads/deletes consume the meta directly: no per-call cache
 * gate. If the table is not provisioned, Postgres returns
 * `undefined_table` (`42P01`); the standard `storageFailure` wrap
 * surfaces it per entry.
 *
 * `fn=ls` / `fn=count` push down to SQL — the shallow-direct-leaves
 * predicate (`uri LIKE prefix% AND uri NOT LIKE prefix%/%`) is
 * enforced in the WHERE clause against the entity's table.
 *
 * `fn=find` (v2 §3.5) push down to SQL too — same shape minus the
 * `NOT LIKE %/%` shallow clause. With `pushDownFind: true` dispatch
 * trusts the backend to combine the URI-embedded glob with pagination,
 * cursor, and sort inside the query.
 *
 * `fn=count` honours deep (`**`) URLs by dropping the shallow clause
 * when `parsed.glob.includes("**")`. With `pushDownCount: true`,
 * dispatch routes every count shape — shallow and deep — to the
 * backend's own `COUNT(*)` (faster than walking-and-counting through
 * find).
 *
 * ## LIKE-injection safety
 *
 * Every value spliced into a SQL `LIKE` pattern via concatenation is
 * pre-escaped with `escapeSqlLike()` (`%` → `\%`, `_` → `\_`,
 * `\` → `\\`) and the surrounding clauses declare `ESCAPE '\\'`. This
 * prevents a URI prefix or cursor containing `%` or `_` from matching
 * siblings (e.g. `store://r/100%/` must NOT match `store://r/100x/...`
 * under `fn=ls`). The glob body produced by `globToSqlLike` already
 * encodes its own escaping for literal `%`/`_` in the pattern source.
 *
 * Writes are wrapped in a transaction (`capabilities.atomicBatch =
 * true`). Stream-shaped values on `BYTEA` columns are collected to
 * `Uint8Array` *before* the transaction opens, so a stream failure
 * can't leave a half-applied commit.
 */

import type {
  DeleteResult,
  Output,
  StatusResult,
} from "@bandeira-tech/b3nd-core/types";
import type { ParsedUrl } from "../url.ts";
import { dispatchRead } from "../dispatch.ts";
import { storageFailure } from "../errors.ts";
import { toBytes } from "../payload.ts";
import { validateReadParams } from "../read.ts";
import { globToSqlLike } from "../glob.ts";
import type { EntityStore } from "../entity-store.ts";
import type {
  EntityMeta,
  EntityRecord,
  EntitySchema,
  EntitySupport,
} from "../entity.ts";
import { IDENTIFIER_PATTERN, isValidIdentifier } from "../identifiers.ts";
import type { StoreCapabilities, StoreWriteResult } from "../types.ts";
import {
  type JournalMedium,
  type JournalOp,
  type JournalPlan,
  SEQ_DIGITS,
  seqKey,
  seqOf,
} from "../journal.ts";
import { type ColumnPlan, planColumns } from "./columns.ts";
import type { SqlExecutor } from "./mod.ts";

const STORE_NAME = "PostgresStore";

/**
 * PostgresStore-specific entity handle.
 *
 * `tableName` is the prefixed-and-suffixed target table; `columns`
 * are the planned user columns (without the always-present `uri`,
 * `created_at`, `updated_at`); `declared` is the set of user column
 * names for the per-write extras check; `bytesColumns` drives
 * pre-transaction stream normalisation.
 */
export interface PostgresEntityMeta extends EntityMeta {
  readonly tableName: string;
  readonly columns: readonly ColumnPlan[];
  readonly declared: ReadonlySet<string>;
  readonly bytesColumns: ReadonlySet<string>;
}

/** Map a `ColumnPlan.sqlType` to the `information_schema.columns.data_type` value. */
const INFO_SCHEMA_TYPE: Record<string, string> = {
  TEXT: "text",
  "DOUBLE PRECISION": "double precision",
  BIGINT: "bigint",
  BOOLEAN: "boolean",
  BYTEA: "bytea",
  TIMESTAMPTZ: "timestamp with time zone",
  JSONB: "jsonb",
};

/** Coerce a pg `bytea` row value into a `Uint8Array`. */
function rowToBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (typeof value === "string" && value.startsWith("\\x")) {
    const hex = value.slice(2);
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }
  throw new Error(`${STORE_NAME}: unexpected payload type ${typeof value}`);
}

/**
 * Escape a literal value for inclusion in a SQL `LIKE` pattern. The
 * surrounding query MUST declare `ESCAPE '\\'` for this to apply. The
 * three SQL-LIKE metacharacters are escaped:
 *   - `%` → `\%`
 *   - `_` → `\_`
 *   - `\` → `\\` (escape char itself)
 *
 * Without this, a URI prefix carrying `%` or `_` would broaden the
 * LIKE match — e.g. `store://r/100%/` would match every sibling under
 * `store://r/100x/...` (the `%` would act as wildcard inside the
 * concatenated pattern `prefix || '%'`).
 */
function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function entityTableName(tablePrefix: string, entityName: string): string {
  if (!isValidIdentifier(entityName)) {
    throw new Error(
      `${STORE_NAME}: entity name '${entityName}' must match ${IDENTIFIER_PATTERN.source}`,
    );
  }
  return `${tablePrefix}_${entityName}_data`;
}

/** What a `PostgresStore` does beyond storing, each named by the caller. */
export interface PostgresStoreOptions {
  /**
   * A channel to `NOTIFY` in each journalled write's transaction, with the
   * journal's prefix as payload. Postgres delivers it at commit, in commit
   * order, to every session that `LISTEN`s: `pgListenNudge` wakes an
   * `observeJournal` with it. Absent: no notification.
   */
  notify?: string;
}

export class PostgresStore
  implements
    EntityStore<PostgresEntityMeta>,
    JournalMedium<PostgresEntityMeta> {
  private readonly tablePrefix: string;
  private readonly executor: SqlExecutor;
  private readonly notify: string | null;

  constructor(
    tablePrefix: string,
    executor: SqlExecutor,
    options: PostgresStoreOptions = {},
  ) {
    if (!tablePrefix) throw new Error("tablePrefix is required");
    if (!isValidIdentifier(tablePrefix)) {
      throw new Error(
        `tablePrefix must match ${IDENTIFIER_PATTERN.source}; got '${tablePrefix}'`,
      );
    }
    if (!executor) throw new Error("executor is required");
    if (options.notify !== undefined && !isValidIdentifier(options.notify)) {
      throw new Error(
        `notify must match ${IDENTIFIER_PATTERN.source}; got '${options.notify}'`,
      );
    }

    this.tablePrefix = tablePrefix;
    this.executor = executor;
    this.notify = options.notify ?? null;
  }

  // ── Lifecycle ────────────────────────────────────────────────────

  entitySupport(schema: EntitySchema): PostgresEntityMeta {
    const { columns, unsupported } = planColumns(schema.fields);
    const support: EntitySupport = {
      entity: schema.name,
      supported: columns.map((c) => c.name),
      unsupported,
    };
    return {
      support,
      tableName: entityTableName(this.tablePrefix, schema.name),
      columns,
      declared: new Set(columns.map((c) => c.name)),
      bytesColumns: new Set(
        columns.filter((c) => c.sqlType === "BYTEA").map((c) => c.name),
      ),
    };
  }

  async entityStatus(
    meta: PostgresEntityMeta,
  ): Promise<"live" | "unprovisioned"> {
    const res = await this.executor.query(
      `SELECT column_name, data_type FROM information_schema.columns
       WHERE table_name = $1`,
      [meta.tableName],
    );
    const rows = (res.rows ?? []) as Array<
      { column_name: string; data_type: string }
    >;
    if (rows.length === 0) return "unprovisioned";
    const actual = new Map(rows.map((r) => [r.column_name, r.data_type]));
    for (const c of meta.columns) {
      const got = actual.get(c.name);
      if (got === undefined) return "unprovisioned";
      const expected = INFO_SCHEMA_TYPE[c.sqlType];
      if (expected !== undefined && got !== expected) return "unprovisioned";
    }
    // Reject collisions in the other direction: the live table carrying
    // user columns the meta does not declare is a different shape.
    for (const name of actual.keys()) {
      if (name === "uri" || name === "created_at" || name === "updated_at") {
        continue;
      }
      if (!meta.declared.has(name)) return "unprovisioned";
    }
    return "live";
  }

  async provisionEntity(meta: PostgresEntityMeta): Promise<void> {
    const colDdl = meta.columns
      .map((c) => `"${c.name}" ${c.sqlType}`)
      .join(",\n  ");
    const sql = `CREATE TABLE IF NOT EXISTS ${meta.tableName} (
  uri TEXT PRIMARY KEY${meta.columns.length > 0 ? ",\n  " + colDdl : ""},
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_${meta.tableName}_uri ON ${meta.tableName} (uri);`;
    await this.executor.query(sql);

    // If the table already existed with a different shape, the
    // CREATE IF NOT EXISTS was a no-op — surface the collision.
    const status = await this.entityStatus(meta);
    if (status !== "live") {
      throw new Error(
        `${STORE_NAME}: entity '${meta.support.entity}' is already ` +
          `provisioned with a different shape at table '${meta.tableName}'`,
      );
    }
  }

  // ── Write ────────────────────────────────────────────────────────

  async write(
    meta: PostgresEntityMeta,
    entries: { uri: string; record: EntityRecord }[],
  ): Promise<StoreWriteResult[]> {
    if (entries.length === 0) return [];
    const out: StoreWriteResult[] = new Array(entries.length);
    const accepted: { idx: number; uri: string; record: EntityRecord }[] = [];

    // Validate + collect stream-shaped bytes fields BEFORE the
    // transaction. Per-entry validation errors leak as failures in
    // their slots; everything else gets committed atomically below.
    for (let i = 0; i < entries.length; i++) {
      const { uri, record } = entries[i];
      const extras = Object.keys(record).filter((k) => !meta.declared.has(k));
      if (extras.length > 0) {
        out[i] = {
          success: false,
          ...storageFailure(
            new Error(
              `${STORE_NAME}: record contains keys not declared in schema '${meta.support.entity}': ${
                extras.join(", ")
              }`,
            ),
            "Schema mismatch",
            uri,
          ),
        };
        continue;
      }
      try {
        const normalised = await normaliseBytesFields(
          record,
          meta.bytesColumns,
        );
        accepted.push({ idx: i, uri, record: normalised });
      } catch (err) {
        out[i] = {
          success: false,
          ...storageFailure(err, "Invalid record", uri),
        };
      }
    }
    if (accepted.length === 0) return out;

    const cols = meta.columns;
    const colList = cols.map((c) => `"${c.name}"`).join(", ");
    const placeholders = cols.map((_, i) => `$${i + 2}`).join(", ");
    const updates = cols
      .map((c) => `"${c.name}" = EXCLUDED."${c.name}"`)
      .concat(["updated_at = CURRENT_TIMESTAMP"])
      .join(", ");

    try {
      await this.executor.transaction(async (tx) => {
        for (const { uri, record } of accepted) {
          const args: unknown[] = [uri];
          for (const c of cols) args.push(adaptForWrite(c, record[c.name]));
          await tx.query(
            `INSERT INTO ${meta.tableName} (uri${
              colList ? ", " + colList : ""
            }) VALUES ($1${placeholders ? ", " + placeholders : ""})
             ON CONFLICT (uri) DO UPDATE SET ${updates}`,
            args,
          );
        }
      });
      for (const { idx } of accepted) out[idx] = { success: true };
      return out;
    } catch (err) {
      // Atomic batch failure — every accepted entry shares the same failure.
      // An undefined_table from a not-yet-provisioned meta lands here too.
      const failure = storageFailure(err, "Write failed");
      for (const { idx } of accepted) out[idx] = { success: false, ...failure };
      return out;
    }
  }

  // ── Read ─────────────────────────────────────────────────────────

  read<T = EntityRecord | undefined>(
    meta: PostgresEntityMeta,
    urls: string[],
  ): Promise<Output<T>[]> {
    return dispatchRead<T>(urls, STORE_NAME, {
      read: (p) => this._readOne(meta, p.uri),
      ls: (p) => this._ls(meta, p),
      count: (p) => this._count(meta, p),
      find: (p) => this._find(meta, p),
      pushDownPattern: true,
      pushDownCursor: true,
      pushDownSortBy: true,
      pushDownFind: true,
      pushDownCount: true,
    });
  }

  async delete(
    meta: PostgresEntityMeta,
    uris: string[],
  ): Promise<DeleteResult[]> {
    if (uris.length === 0) return [];
    try {
      await this.executor.transaction(async (tx) => {
        for (const uri of uris) {
          await tx.query(
            `DELETE FROM ${meta.tableName} WHERE uri = $1`,
            [uri],
          );
        }
      });
      return uris.map(() => ({ success: true }));
    } catch (err) {
      const failure = storageFailure(err, "Delete failed");
      return uris.map(() => ({ success: false, ...failure }));
    }
  }

  /**
   * The journal's three promises (see `../journal.ts`), in one
   * transaction: a transaction-scoped advisory lock per journal touched,
   * taken in a fixed order before its newest entry is read, serializes
   * journalled writers per journal across sessions and processes, so the
   * numbers are gap-free and commit in sequence order. A `SEQUENCE` would
   * not do: its numbers are drawn outside the commit. The newest entry is
   * read with a range of the primary key, which needs the table's
   * collation to order as code points do (`C`), as every listing here
   * already does.
   */
  async writeJournalled(
    meta: PostgresEntityMeta,
    ops: JournalOp[],
    plan: JournalPlan,
  ): Promise<StoreWriteResult[]> {
    const out: StoreWriteResult[] = new Array(ops.length);
    const accepted: {
      idx: number;
      op: JournalOp;
      record: EntityRecord | null;
    }[] = [];
    const undeclared = (record: EntityRecord): string | null => {
      const extras = Object.keys(record).filter((k) => !meta.declared.has(k));
      return extras.length === 0
        ? null
        : `${STORE_NAME}: record contains keys not declared in schema '${meta.support.entity}': ${
          extras.join(", ")
        }`;
    };
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op.record === null) {
        accepted.push({ idx: i, op, record: null });
        continue;
      }
      const bad = undeclared(op.record);
      if (bad !== null) {
        out[i] = {
          success: false,
          ...storageFailure(new Error(bad), "Schema mismatch", op.uri),
        };
        continue;
      }
      try {
        const record = await normaliseBytesFields(op.record, meta.bytesColumns);
        accepted.push({ idx: i, op, record });
      } catch (err) {
        out[i] = {
          success: false,
          ...storageFailure(err, "Invalid record", op.uri),
        };
      }
    }
    if (accepted.length === 0) return out;

    const cols = meta.columns;
    const colList = cols.map((c) => `, "${c.name}"`).join("");
    const updates = cols
      .map((c) => `"${c.name}" = EXCLUDED."${c.name}"`)
      .concat(["updated_at = CURRENT_TIMESTAMP"])
      .join(", ");
    const width = cols.length + 1;
    const row = (n: number) =>
      `(${Array.from({ length: width }, (_, k) => `$${n * width + k + 1}`)})`;
    const args = (uri: string, record: EntityRecord) => [
      uri,
      ...cols.map((c) => adaptForWrite(c, record[c.name])),
    ];
    const journals = [...new Set(accepted.flatMap(({ op }) => op.journals))]
      .sort();
    try {
      await this.executor.transaction(async (tx) => {
        for (const prefix of journals) {
          await tx.query(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
            [
              `${meta.tableName} ${prefix}`,
            ],
          );
        }
        const next = new Map<string, number>();
        for (const prefix of journals) {
          const res = await tx.query(
            `SELECT uri FROM ${meta.tableName} WHERE uri > $1 AND uri <= $2 ORDER BY uri DESC LIMIT 1`,
            [prefix, prefix + "9".repeat(SEQ_DIGITS)],
          );
          const newest = (res.rows?.[0] as { uri?: string } | undefined)?.uri;
          next.set(prefix, newest === undefined ? 0 : seqOf(prefix, newest));
        }
        const entries: unknown[] = [];
        const trimmed: string[] = [];
        for (const { op, record } of accepted) {
          if (record === null) {
            await tx.query(`DELETE FROM ${meta.tableName} WHERE uri = $1`, [
              op.uri,
            ]);
          } else {
            await tx.query(
              `INSERT INTO ${meta.tableName} (uri${colList}) VALUES ${row(0)}
               ON CONFLICT (uri) DO UPDATE SET ${updates}`,
              args(op.uri, record),
            );
          }
          for (const prefix of op.journals) {
            const seq = next.get(prefix)! + 1;
            next.set(prefix, seq);
            const entry = plan.entry({
              seq,
              uri: op.uri,
              op: record === null ? "delete" : "write",
            });
            const bad = undeclared(entry);
            if (bad !== null) throw new Error(`journal entry: ${bad}`);
            for (const name of meta.bytesColumns) {
              const v = entry[name];
              if (v !== undefined && v !== null && !(v instanceof Uint8Array)) {
                throw new Error(
                  `journal entry: field '${name}' must be Uint8Array`,
                );
              }
            }
            entries.push(...args(seqKey(prefix, seq), entry));
            if (seq - plan.retain >= 1) {
              trimmed.push(seqKey(prefix, seq - plan.retain));
            }
          }
        }
        // A plain INSERT: a number taken twice fails the transaction.
        const per = Math.max(1, Math.floor(30_000 / width));
        for (let at = 0; at < entries.length; at += per * width) {
          const part = entries.slice(at, at + per * width);
          const rows = Array.from(
            { length: part.length / width },
            (_, n) => row(n),
          );
          await tx.query(
            `INSERT INTO ${meta.tableName} (uri${colList}) VALUES ${
              rows.join(", ")
            }`,
            part,
          );
        }
        if (trimmed.length > 0) {
          await tx.query(
            `DELETE FROM ${meta.tableName} WHERE uri = ANY($1::text[])`,
            [trimmed],
          );
        }
        if (this.notify !== null) {
          for (const prefix of journals) {
            await tx.query("SELECT pg_notify($1, $2)", [this.notify, prefix]);
          }
        }
      });
      for (const { idx } of accepted) out[idx] = { success: true };
      return out;
    } catch (err) {
      const failure = storageFailure(err, "Journalled write failed");
      for (const { idx } of accepted) out[idx] = { success: false, ...failure };
      return out;
    }
  }

  async status(): Promise<StatusResult> {
    try {
      await this.executor.query("SELECT 1");
      return {
        status: "healthy",
        message: "PostgreSQL store is operational",
        fns: ["read", "ls", "find", "count"],
        details: { tablePrefix: this.tablePrefix },
      };
    } catch (error) {
      return {
        status: "unhealthy",
        message: `PostgreSQL health check failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        fns: ["read", "ls", "find", "count"],
      };
    }
  }

  capabilities(): StoreCapabilities {
    return { atomicBatch: true };
  }

  // ── Internals ────────────────────────────────────────────────────

  private async _readOne(
    meta: PostgresEntityMeta,
    uri: string,
  ): Promise<EntityRecord | undefined> {
    if (meta.columns.length === 0) {
      // Empty schema: presence-only — return an empty record on hit.
      const res = await this.executor.query(
        `SELECT 1 FROM ${meta.tableName} WHERE uri = $1`,
        [uri],
      );
      return res.rows && res.rows.length > 0 ? {} : undefined;
    }
    const cols = meta.columns.map((c) => `"${c.name}"`).join(", ");
    const res = await this.executor.query(
      `SELECT ${cols} FROM ${meta.tableName} WHERE uri = $1`,
      [uri],
    );
    if (!res.rows || res.rows.length === 0) return undefined;
    return adaptRowForRead(meta, res.rows[0] as Record<string, unknown>);
  }

  private async _ls(
    meta: PostgresEntityMeta,
    parsed: ParsedUrl,
  ): Promise<Output[] | string[]> {
    return await this._listQuery(meta, parsed, /*deep*/ false);
  }

  /**
   * `fn=find` handler — deep walk under the prefix. Same query shape as
   * `_ls` minus the `NOT LIKE prefix || '%/%'` shallow clause: every
   * descendant URI matches the prefix; the URI-embedded glob (passed in
   * via `params.pattern` by the parser) tightens the set with a SQL
   * `LIKE` body. `pushDownFind: true` is declared so dispatch trusts the
   * backend with pattern + pagination + sort.
   */
  private async _find(
    meta: PostgresEntityMeta,
    parsed: ParsedUrl,
  ): Promise<Output[] | string[]> {
    return await this._listQuery(meta, parsed, /*deep*/ true);
  }

  /**
   * Shared SELECT for `_ls` and `_find`. The only structural difference
   * is the shallow clause: `_ls` includes `uri NOT LIKE prefix || '%/%'
   * ESCAPE '\\'`; `_find` drops it. Everything else — pattern body,
   * cursor, sort, pagination — is identical.
   *
   * LIKE-injection safety: `parsed.uri` is pre-escaped with
   * `escapeSqlLike()` before being bound. The bind value is the escaped
   * prefix; the surrounding `LIKE $1 || '%' ESCAPE '\\'` then treats
   * any `%`/`_` in the original prefix as literals.
   */
  private async _listQuery(
    meta: PostgresEntityMeta,
    parsed: ParsedUrl,
    deep: boolean,
  ): Promise<Output[] | string[]> {
    validateReadParams(parsed.params, STORE_NAME);
    const { params } = parsed;
    const format = params.format ?? "full";
    const cols = meta.columns.length > 0
      ? "uri, " + meta.columns.map((c) => `"${c.name}"`).join(", ")
      : "uri";
    const selectClause = format === "uris" ? "uri" : cols;
    // sortBy: "uri" sorts on the implicit URI column; any other value
    // must be a declared user field, or dispatch will have already
    // post-sorted and we should not double-sort here (dispatch strips
    // non-uri sortBy from the handler call unless pushDownSortBy is
    // true — which it is for this backend).
    const sortByCol = params.sortBy === "uri"
      ? "uri"
      : (params.sortBy !== undefined && meta.declared.has(params.sortBy)
        ? `"${params.sortBy}"`
        : "");
    const order = sortByCol
      ? ` ORDER BY ${sortByCol} ${params.sortOrder === "desc" ? "DESC" : "ASC"}`
      : "";

    // `$1` is the escaped prefix; `ESCAPE '\\'` is declared on every
    // LIKE clause that uses it so embedded `%`/`_` in the URI stay
    // literal. The shallow `NOT LIKE prefix || '%/%'` clause is dropped
    // for the find (deep) path. When `pattern` is set we tighten with
    // an additional `LIKE prefix || patternBody` clause (the body is
    // produced by `globToSqlLike` and already escapes its own
    // metacharacters). When `cursor` is set we add `uri > cursor` (or
    // `<` for desc) — cursor goes into a comparison op, not LIKE, so
    // no escaping needed there.
    let sql =
      `SELECT ${selectClause} FROM ${meta.tableName} WHERE uri LIKE $1 || '%' ESCAPE '\\'`;
    if (!deep) {
      sql += ` AND uri NOT LIKE $1 || '%/%' ESCAPE '\\'`;
    }
    const args: unknown[] = [escapeSqlLike(parsed.uri)];
    if (params.pattern !== undefined) {
      args.push(globToSqlLike(params.pattern));
      sql += ` AND uri LIKE $1 || $${args.length} ESCAPE '\\'`;
    }
    if (params.cursor !== undefined) {
      args.push(params.cursor);
      const op = params.sortOrder === "desc" ? "<" : ">";
      sql += ` AND uri ${op} $${args.length}`;
    }
    sql += order;
    if (params.limit !== undefined) {
      const page = params.page ?? 1;
      args.push(params.limit, (page - 1) * params.limit);
      sql += ` LIMIT $${args.length - 1} OFFSET $${args.length}`;
    }
    const res = await this.executor.query(sql, args);
    const rows = (res.rows ?? []) as Array<Record<string, unknown>>;
    if (format === "uris") return rows.map((r) => r.uri as string);
    return rows.map((r): Output => [
      r.uri as string,
      adaptRowForRead(meta, r),
    ]);
  }

  /**
   * `fn=count` handler. Honours both shallow (`*`/`?` or no glob) and
   * deep (`**`) URL shapes — the latter drops the `NOT LIKE %/%`
   * predicate so descendants at any depth get counted. With
   * `pushDownCount: true`, dispatch routes every count call through
   * here (no walk-then-length fallback).
   */
  private async _count(
    meta: PostgresEntityMeta,
    parsed: ParsedUrl,
  ): Promise<number> {
    const deep = parsed.glob.includes("**");
    let sql =
      `SELECT COUNT(*)::int AS n FROM ${meta.tableName} WHERE uri LIKE $1 || '%' ESCAPE '\\'`;
    if (!deep) {
      sql += ` AND uri NOT LIKE $1 || '%/%' ESCAPE '\\'`;
    }
    const args: unknown[] = [escapeSqlLike(parsed.uri)];
    if (parsed.params.pattern !== undefined) {
      args.push(globToSqlLike(parsed.params.pattern));
      sql += ` AND uri LIKE $1 || $${args.length} ESCAPE '\\'`;
    }
    if (parsed.params.cursor !== undefined) {
      args.push(parsed.params.cursor);
      const op = parsed.params.sortOrder === "desc" ? "<" : ">";
      sql += ` AND uri ${op} $${args.length}`;
    }
    const res = await this.executor.query(sql, args);
    const row = res.rows?.[0] as { n: number } | undefined;
    return row?.n ?? 0;
  }
}

/**
 * Collect any `ReadableStream` values on `BYTEA` columns into
 * `Uint8Array` and return a shallow-copied record. Runs before the
 * write transaction so stream failures can't leave a half-applied
 * commit. Non-stream values pass through verbatim.
 */
async function normaliseBytesFields(
  record: EntityRecord,
  bytesColumns: ReadonlySet<string>,
): Promise<EntityRecord> {
  if (bytesColumns.size === 0) return record;
  const out: EntityRecord = { ...record };
  for (const name of bytesColumns) {
    const v = out[name];
    if (v === undefined || v === null) continue;
    if (v instanceof Uint8Array) continue;
    if (v instanceof ReadableStream) {
      out[name] = await toBytes(v);
      continue;
    }
    throw new Error(
      `${STORE_NAME}: field '${name}' must be Uint8Array or ReadableStream, got ${typeof v}`,
    );
  }
  return out;
}

/** Coerce a record field value into something the driver will accept. */
function adaptForWrite(col: ColumnPlan, value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (col.sqlType === "JSONB") {
    return typeof value === "string" ? value : JSON.stringify(value);
  }
  if (col.sqlType === "TIMESTAMPTZ") {
    if (value instanceof Date) return value.toISOString();
    if (typeof value === "number") return new Date(value).toISOString();
    return value;
  }
  return value;
}

/** Reconstruct an EntityRecord from a Postgres row. */
function adaptRowForRead(
  meta: PostgresEntityMeta,
  row: Record<string, unknown>,
): EntityRecord {
  const rec: EntityRecord = {};
  for (const col of meta.columns) {
    const v = row[col.name];
    if (v === null || v === undefined) {
      rec[col.name] = undefined;
      continue;
    }
    if (col.sqlType === "BYTEA") rec[col.name] = rowToBytes(v);
    else if (col.sqlType === "JSONB") {
      rec[col.name] = typeof v === "string" ? JSON.parse(v) : v;
    } else if (col.sqlType === "TIMESTAMPTZ") {
      rec[col.name] = v instanceof Date ? v : new Date(v as string);
    } else rec[col.name] = v;
  }
  return rec;
}
