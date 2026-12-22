/**
 * SqliteStore — SQLite implementation of `EntityStore`.
 *
 * One layout for every schema: `{prefix}_{entity}_data` with `uri TEXT
 * PRIMARY KEY` and one column per supported field, typed by the
 * canonical `TYPE_TAGS` it carries (see `./columns.ts`). `BYTES_ENTITY`
 * is just an entity with one `payload BLOB` column — no legacy
 * special case.
 *
 * ## Lifecycle
 *
 * `entitySupport(schema)` is pure — it runs `planColumns` and returns
 * a `SqliteEntityMeta` with the target table name, column plans,
 * bytes-column set, and the support report. No IO.
 *
 * `provisionEntity(meta)` runs `CREATE TABLE IF NOT EXISTS` and then
 * verifies the live shape matches the meta (catches same-name-
 * different-shape collisions). `entityStatus(meta)` performs the same
 * check in isolation via `PRAGMA table_info`.
 *
 * Writes/reads/deletes consume the meta directly: no per-call cache
 * gate. Operations against a not-yet-provisioned meta surface
 * SQLite's natural failure per entry.
 *
 * `fn=ls` / `fn=count` push down to SQL: the prefix and the
 * direct-children test are both in the WHERE clause against the
 * entity's table, as exact comparisons and not as `LIKE` patterns (see
 * `EXACT_PREFIX_SQL`).
 *
 * `fn=find` (v2 spec §3.5; foundation PR #82) reuses the same `_ls`
 * SQL composition with a single branch: the direct-children test is
 * dropped, so the walk crosses `/` and matches the whole subtree. A
 * `?pattern=` is the one `LIKE` left, bound as its own parameter with
 * `ESCAPE '\'` and matched against the part below the prefix, and only
 * while its body is at most `LIKE_PATTERN_BYTES` long: a longer one is
 * matched here, after a walk that sends no pattern (see `./like.ts`).
 * `pushDownFind: true` is advertised so dispatch trusts the backend's
 * deep walk.
 *
 * Writes are wrapped in a transaction (`capabilities.atomicBatch =
 * true`). Stream-shaped values on `BLOB` columns are collected to
 * `Uint8Array` *before* the transaction opens.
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
import {
  type EntityMeta,
  type EntityRecord,
  type EntitySchema,
  type EntitySupport,
  TYPE_TAGS,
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
import type { SqliteExecutor } from "./mod.ts";
import { likeMatcher, likeStretches, tooLongForLike } from "./like.ts";
import { likeLead, walkRange } from "./range.ts";

const STORE_NAME = "SqliteStore";

/**
 * The most values one statement binds. SQLite's own limit is 32,766; on
 * Cloudflare Durable Objects and D1 it is 100, and a statement past it is
 * refused ("too many SQL variables"). The journal's batched statements are
 * cut to the lower one, so one store runs on all of them.
 */
const BIND_LIMIT = 100;

/**
 * SqliteStore-specific entity handle.
 *
 * `tableName` is the prefixed-and-suffixed target table; `columns`
 * are the planned user columns (without the always-present `uri`,
 * `created_at`, `updated_at`); `declared` is the set of user column
 * names for the per-write extras check; `bytesColumns` drives stream
 * normalisation; `jsonColumns`/`tsColumns`/`booleanColumns` drive
 * the per-tag adapt-for-write/read coercions.
 */
export interface SqliteEntityMeta extends EntityMeta {
  readonly tableName: string;
  readonly columns: readonly ColumnPlan[];
  readonly declared: ReadonlySet<string>;
  readonly bytesColumns: ReadonlySet<string>;
}

/**
 * The listing predicates. A prefix is an address, so it is compared
 * exactly and is never sent as a `LIKE` pattern:
 *
 *   - `LIKE` folds ASCII case in SQLite, so `…/Alice/` also listed
 *     `…/alice/…`.
 *   - `LIKE` caps the pattern length. On Cloudflare Durable Object
 *     SQLite the cap is about 50 bytes, and every listing with a longer
 *     prefix was refused ("LIKE or GLOB pattern too complex").
 *   - `%` and `_` in a prefix need no escaping when nothing treats them
 *     as wildcards.
 *
 * The exact test cannot use an index, so a range on the primary key
 * stands beside it and says where the walk starts and stops: from the
 * prefix to the first key past it (see `./range.ts`). A `?pattern=`'s
 * literal start and a keyset cursor narrow the same range. The range is
 * implied by the exact test where the table orders text by code point;
 * where it does not (a UTF-16 database), the walk keeps only its lower
 * end and the cursor stays a clause of its own (see `walk`).
 *
 * Binds, in order: the range's ends, EXACT_PREFIX_SQL the prefix twice,
 * DIRECT_SQL once, PATTERN_SQL the prefix and then the `LIKE` body of the
 * pattern. A `?pattern=` is still a `LIKE`, on the part below the prefix
 * only, while its body fits the cap every engine takes.
 *
 * A body over the cap (`LIKE_PATTERN_BYTES`, 50 bytes: a glob that keeps
 * a long literal segment, `*\/u-<64 hex>/notes/**`) is not sent as a
 * pattern at all. STRETCH_SQL stands in its place, once per literal
 * stretch of the body: the part below the prefix must hold that text,
 * ASCII case aside, which every match of the `LIKE` does. It binds the
 * prefix and the stretch in lower case, and `instr` takes text of any
 * length. The rows that pass are matched against the whole body here
 * (`likeMatcher`), so the listing answers what the `LIKE` would have.
 */
const EXACT_PREFIX_SQL = `substr(uri, 1, length(?)) = ?`;
const DIRECT_SQL = `instr(substr(uri, length(?) + 1), '/') = 0`;
const PATTERN_SQL = `substr(uri, length(?) + 1) LIKE ? ESCAPE '\\'`;
const STRETCH_SQL = `instr(lower(substr(uri, length(?) + 1)), ?) > 0`;

/** The most literal stretches of a long pattern a statement asks for. */
const STRETCHES = 4;

/**
 * One row, true when `lower()` folds ASCII letters and nothing else can
 * be in the way: what STRETCH_SQL relies on. SQLite's own `lower()` does;
 * one replaced by an extension under a locale of its own may not, and
 * then no stretch is asked for and every row of the walk is matched here.
 */
const LOWER_ASCII_SQL =
  `SELECT (lower('ABCDEFGHIJKLMNOPQRSTUVWXYZ') = 'abcdefghijklmnopqrstuvwxyz') AS n`;

/**
 * One row, true when the database compares text by code point: U+00FF
 * before U+0100 (false in UTF-16LE, which compares the low byte first)
 * and U+FFFF before U+10000 (false in any UTF-16, where the second is a
 * surrogate pair).
 */
const CODE_POINT_ORDER_SQL =
  `SELECT (char(255) < char(256) AND char(65535) < char(65536)) AS n`;

function rowToBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return new Uint8Array(value as number[]);
  throw new Error(`${STORE_NAME}: unexpected payload type ${typeof value}`);
}

function entityTableName(tablePrefix: string, entityName: string): string {
  if (!isValidIdentifier(entityName)) {
    throw new Error(
      `${STORE_NAME}: entity name '${entityName}' must match ${IDENTIFIER_PATTERN.source}`,
    );
  }
  return `${tablePrefix}_${entityName}_data`;
}

export class SqliteStore
  implements EntityStore<SqliteEntityMeta>, JournalMedium<SqliteEntityMeta> {
  private readonly tablePrefix: string;
  private readonly executor: SqliteExecutor;
  /** Asked once, on the first listing; see `ordersByCodePoint`. */
  private codePointOrder: boolean | undefined;
  /** Asked once, on the first long pattern; see `lowersAscii`. */
  private asciiLower: boolean | undefined;

  constructor(tablePrefix: string, executor: SqliteExecutor) {
    if (!tablePrefix) throw new Error("tablePrefix is required");
    if (!isValidIdentifier(tablePrefix)) {
      throw new Error(
        `tablePrefix must match ${IDENTIFIER_PATTERN.source}; got '${tablePrefix}'`,
      );
    }
    if (!executor) throw new Error("executor is required");

    this.tablePrefix = tablePrefix;
    this.executor = executor;
  }

  // ── Lifecycle ────────────────────────────────────────────────────

  entitySupport(schema: EntitySchema): SqliteEntityMeta {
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
        columns.filter((c) => c.sqlType === "BLOB").map((c) => c.name),
      ),
    };
  }

  // deno-lint-ignore require-await
  async entityStatus(
    meta: SqliteEntityMeta,
  ): Promise<"live" | "unprovisioned"> {
    const info = this.executor.query(
      `PRAGMA table_info("${meta.tableName}")`,
    );
    const rows = (info.rows ?? []) as Array<{ name: string; type: string }>;
    if (rows.length === 0) return "unprovisioned";
    const actual = new Map(
      rows.map((r) => [r.name, (r.type ?? "").toUpperCase()]),
    );
    for (const c of meta.columns) {
      const got = actual.get(c.name);
      if (got === undefined) return "unprovisioned";
      if (got !== c.sqlType) return "unprovisioned";
    }
    // Reject collisions in the other direction: extra user columns
    // present in the live table that the meta doesn't declare are a
    // different shape.
    for (const name of actual.keys()) {
      if (name === "uri" || name === "created_at" || name === "updated_at") {
        continue;
      }
      if (!meta.declared.has(name)) return "unprovisioned";
    }
    return "live";
  }

  async provisionEntity(meta: SqliteEntityMeta): Promise<void> {
    const colDdl = meta.columns
      .map((c) => `"${c.name}" ${c.sqlType}`)
      .join(",\n  ");
    const sql = `CREATE TABLE IF NOT EXISTS "${meta.tableName}" (
  uri TEXT PRIMARY KEY${meta.columns.length > 0 ? ",\n  " + colDdl : ""},
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS "idx_${meta.tableName}_uri" ON "${meta.tableName}" (uri);`;
    // SQLite drivers vary on whether `query` accepts multi-statement
    // SQL; split and run each.
    for (const stmt of sql.split(";").map((s) => s.trim()).filter(Boolean)) {
      this.executor.query(stmt);
    }
    const status = await this.entityStatus(meta);
    if (status !== "live") {
      throw new Error(
        `${STORE_NAME}: entity '${meta.support.entity}' is already ` +
          `provisioned with a different shape at table '${meta.tableName}'`,
      );
    }
  }

  // ── Write ────────────────────────────────────────────────────────

  write(
    meta: SqliteEntityMeta,
    entries: { uri: string; record: EntityRecord }[],
  ): Promise<StoreWriteResult[]> {
    return this.writeWith(meta, entries, null);
  }

  /**
   * `write`, with more work in the same transaction: `also` runs after
   * the rows are written and before the transaction commits, on the
   * transaction's own executor, and is handed the entries the store
   * accepted, each record as it was stored (a stream already collected).
   * What `also` writes lands with the rows or not at all: when it throws,
   * the transaction is taken back and every accepted entry is answered
   * failed, with what it threw.
   *
   * This is the seam an index kept in the same database writes through
   * (`indexed` in `../search/indexed.ts`), as `writeJournalled` is the
   * journal's. `also` is synchronous, as the transaction is, and must
   * open no transaction of its own: it is already in one.
   */
  async writeWith(
    meta: SqliteEntityMeta,
    entries: { uri: string; record: EntityRecord }[],
    also:
      | ((
        tx: SqliteExecutor,
        written: { uri: string; record: EntityRecord }[],
      ) => void)
      | null,
  ): Promise<StoreWriteResult[]> {
    if (entries.length === 0) return [];
    const out: StoreWriteResult[] = new Array(entries.length);
    const accepted: { idx: number; uri: string; record: EntityRecord }[] = [];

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

    const upsert = insertSql(meta, true);
    try {
      this.executor.transaction((tx) => {
        for (const { uri, record } of accepted) {
          tx.query(upsert, rowArgs(meta, uri, record));
        }
        also?.(tx, accepted.map(({ uri, record }) => ({ uri, record })));
      });
      for (const { idx } of accepted) out[idx] = { success: true };
      return out;
    } catch (err) {
      const failure = storageFailure(err, "Write failed");
      for (const { idx } of accepted) out[idx] = { success: false, ...failure };
      return out;
    }
  }

  // ── Read ─────────────────────────────────────────────────────────

  read<T = EntityRecord | undefined>(
    meta: SqliteEntityMeta,
    urls: string[],
  ): Promise<Output<T>[]> {
    return dispatchRead<T>(urls, STORE_NAME, {
      read: (p) => Promise.resolve(this._readOne(meta, p.uri) as T | undefined),
      ls: (p) =>
        Promise.resolve(this._ls(meta, p, false) as Output<T>[] | string[]),
      find: (p) =>
        Promise.resolve(this._ls(meta, p, true) as Output<T>[] | string[]),
      count: (p) => Promise.resolve(this._count(meta, p)),
      pushDownPattern: true,
      pushDownCursor: true,
      pushDownSortBy: true,
      pushDownFind: true,
    });
  }

  delete(meta: SqliteEntityMeta, uris: string[]): Promise<DeleteResult[]> {
    return this.deleteWith(meta, uris, null);
  }

  /**
   * `delete`, with more work in the same transaction: `also` runs after
   * the rows are deleted, and is handed their URIs. See `writeWith`.
   */
  deleteWith(
    meta: SqliteEntityMeta,
    uris: string[],
    also: ((tx: SqliteExecutor, deleted: string[]) => void) | null,
  ): Promise<DeleteResult[]> {
    if (uris.length === 0) return Promise.resolve([]);
    try {
      this.executor.transaction((tx) => {
        for (const uri of uris) {
          tx.query(
            `DELETE FROM "${meta.tableName}" WHERE uri = ?`,
            [uri],
          );
        }
        also?.(tx, [...uris]);
      });
      return Promise.resolve(uris.map(() => ({ success: true })));
    } catch (err) {
      const failure = storageFailure(err, "Delete failed");
      return Promise.resolve(
        uris.map(() => ({ success: false, ...failure })),
      );
    }
  }

  // ── Journal ──────────────────────────────────────────────────────

  /**
   * Carries a journal (`../journal.ts`): the records' writes and deletes,
   * their entries and the trim of each journal run in one transaction.
   * Each journal's next number is read inside that transaction, from its
   * newest entry. SQLite lets one transaction write at a time, across
   * connections and processes, and a transaction that read a number
   * another one has since taken does not commit; so numbers are gap-free,
   * and an entry is committed only after every entry before it. An entry
   * is a plain INSERT: were a number ever taken twice, the transaction
   * would fail rather than overwrite it.
   *
   * Under concurrent writers the executor's `transaction` should take the
   * write lock at once (`BEGIN IMMEDIATE`) and wait for it
   * (`PRAGMA busy_timeout`); otherwise a writer that lost the race is
   * told `SQLITE_BUSY` and its whole batch is refused.
   */
  async writeJournalled(
    meta: SqliteEntityMeta,
    ops: JournalOp[],
    plan: JournalPlan,
  ): Promise<StoreWriteResult[]> {
    const out: StoreWriteResult[] = new Array(ops.length);
    const accepted: {
      idx: number;
      op: JournalOp;
      record: EntityRecord | null;
    }[] = [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op.record === null) {
        accepted.push({ idx: i, op, record: null });
        continue;
      }
      const bad = undeclared(meta, op.record);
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

    const upsert = insertSql(meta, true);
    const insert = insertSql(meta, false);
    const remove = `DELETE FROM "${meta.tableName}" WHERE uri = ?`;
    try {
      this.executor.transaction((tx) => {
        const next = new Map<string, number>();
        const entries: unknown[][] = [];
        const trimmed: string[] = [];
        for (const { op, record } of accepted) {
          // The change first, so the write lock is taken before any number
          // is read.
          if (record === null) tx.query(remove, [op.uri]);
          else tx.query(upsert, rowArgs(meta, op.uri, record));
          for (const prefix of op.journals) {
            const seq = (next.get(prefix) ?? newestSeq(tx, meta, prefix)) + 1;
            next.set(prefix, seq);
            const entry = plan.entry({
              seq,
              uri: op.uri,
              op: record === null ? "delete" : "write",
            });
            const bad = undeclared(meta, entry);
            if (bad !== null) throw new Error(`journal entry: ${bad}`);
            for (const name of meta.bytesColumns) {
              const v = entry[name];
              if (v !== undefined && v !== null && !(v instanceof Uint8Array)) {
                throw new Error(
                  `journal entry: field '${name}' must be Uint8Array`,
                );
              }
            }
            entries.push(rowArgs(meta, seqKey(prefix, seq), entry));
            if (seq - plan.retain >= 1) {
              trimmed.push(seqKey(prefix, seq - plan.retain));
            }
          }
        }
        // The entries in as few statements as the variable limit allows,
        // then the ones past retention: a few statements a batch, not two a
        // change. A plain INSERT: a number taken twice fails the batch.
        const width = meta.columns.length + 1;
        const per = Math.max(1, Math.floor(BIND_LIMIT / width));
        const one = `(${Array.from({ length: width }, () => "?").join(", ")})`;
        for (let at = 0; at < entries.length; at += per) {
          const part = entries.slice(at, at + per);
          tx.query(
            insert.replace(
              /VALUES \(.*\)$/,
              `VALUES ${part.map(() => one).join(", ")}`,
            ),
            part.flat(),
          );
        }
        for (let at = 0; at < trimmed.length; at += BIND_LIMIT) {
          const part = trimmed.slice(at, at + BIND_LIMIT);
          tx.query(
            `DELETE FROM "${meta.tableName}" WHERE uri IN (${
              part.map(() => "?").join(", ")
            })`,
            part,
          );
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

  // ── Status / capabilities ────────────────────────────────────────

  status(): Promise<StatusResult> {
    try {
      this.executor.query("SELECT 1");
      return Promise.resolve({
        status: "healthy",
        message: "SQLite store is operational",
        schema: this._listProvisionedEntities().map((n) => `entity:${n}`),
        fns: ["read", "ls", "find", "count"],
        details: { tablePrefix: this.tablePrefix },
      });
    } catch (error) {
      return Promise.resolve({
        status: "unhealthy",
        message: error instanceof Error ? error.message : String(error),
        schema: [],
        fns: ["read", "ls", "find", "count"],
      });
    }
  }

  capabilities(): StoreCapabilities {
    return { atomicBatch: true };
  }

  // ── Internals ────────────────────────────────────────────────────

  private _readOne(
    meta: SqliteEntityMeta,
    uri: string,
  ): EntityRecord | undefined {
    try {
      if (meta.columns.length === 0) {
        // Empty schema: presence-only — return an empty record on hit.
        const res = this.executor.query(
          `SELECT 1 FROM "${meta.tableName}" WHERE uri = ?`,
          [uri],
        );
        return res.rows && res.rows.length > 0 ? {} : undefined;
      }
      const cols = meta.columns.map((c) => `"${c.name}"`).join(", ");
      const res = this.executor.query(
        `SELECT ${cols} FROM "${meta.tableName}" WHERE uri = ?`,
        [uri],
      );
      if (!res.rows || res.rows.length === 0) return undefined;
      return adaptRowForRead(meta, res.rows[0]);
    } catch (err) {
      // An entity not provisioned has no table, and reads as empty. Any
      // other failure is not a miss, and is not answered as one.
      const res = this.executor.query(
        `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`,
        [meta.tableName],
      );
      if (res.rows && res.rows.length > 0) throw err;
      return undefined;
    }
  }

  private _ls(
    meta: SqliteEntityMeta,
    parsed: ParsedUrl,
    deep: boolean,
  ): Output<EntityRecord>[] | string[] {
    validateReadParams(parsed.params, STORE_NAME);
    const { params } = parsed;
    const format = params.format ?? "full";
    const cols = meta.columns.length > 0
      ? "uri, " + meta.columns.map((c) => `"${c.name}"`).join(", ")
      : "uri";
    const selectClause = format === "uris" ? "uri" : cols;
    // sortBy: "uri" sorts on the implicit URI column; any other value
    // must be a declared user field (validated against meta.declared
    // to keep the column name out of arbitrary user input).
    const sortByCol = params.sortBy === "uri"
      ? "uri"
      : (params.sortBy !== undefined && meta.declared.has(params.sortBy)
        ? `"${params.sortBy}"`
        : "");
    const order = sortByCol
      ? ` ORDER BY ${sortByCol} ${params.sortOrder === "desc" ? "DESC" : "ASC"}`
      : "";
    // The prefix predicates, then the direct-children predicate under
    // `fn=ls` (deep=false). `fn=find` (deep=true) drops the second: its
    // whole purpose is to cross `/` and walk the subtree. See
    // EXACT_PREFIX_SQL for why neither is a LIKE.
    const walk = this.walk(parsed, deep);
    const from =
      `SELECT ${selectClause} FROM "${meta.tableName}" WHERE ${walk.sql}`;
    // An executor error RAISES. It is never caught into `[]`: an empty
    // listing is an answer about the rows, and a refusal is an answer
    // about the query — collapsing one into the other is how a refused
    // walk was reported to a caller as "this region is empty"
    // (the 2026-09-08 account-rooted find incident). A caller that
    // wants empty-on-error owns that policy above the store, where the
    // distinction is still visible.
    let rows: Array<Record<string, unknown>>;
    if (walk.match !== undefined) {
      rows = this.matched(from, walk, params, sortByCol, order);
    } else {
      let sql = from + order;
      const args = walk.args;
      if (params.limit !== undefined) {
        const page = params.page ?? 1;
        sql += ` LIMIT ? OFFSET ?`;
        args.push(params.limit, (page - 1) * params.limit);
      }
      rows = (this.executor.query(sql, args).rows ?? []) as Array<
        Record<string, unknown>
      >;
    }
    if (format === "uris") return rows.map((r) => r.uri as string);
    return rows.map((r): Output<EntityRecord> => [
      r.uri as string,
      adaptRowForRead(meta, r),
    ]);
  }

  /**
   * The rows of a listing whose pattern is too long to send (`walk.match`):
   * the walk's rows, matched here, and the page cut here.
   *
   * With a `limit`, in URI order, the walk is read a stretch at a time,
   * each from where the last stopped, until the page is whole or the walk
   * ends: the statement's own `LIMIT` would count rows the pattern does
   * not keep. In any other order, or with no `limit`, the walk is read
   * whole.
   */
  private matched(
    from: string,
    walk: { sql: string; args: unknown[]; match?: (uri: string) => boolean },
    params: ParsedUrl["params"],
    sortByCol: string,
    order: string,
  ): Array<Record<string, unknown>> {
    const match = walk.match!;
    const { limit } = params;
    const offset = limit === undefined ? 0 : ((params.page ?? 1) - 1) * limit;
    if (limit === undefined || (sortByCol !== "" && sortByCol !== "uri")) {
      const rows = (this.executor.query(from + order, walk.args).rows ?? [])
        .filter((row) => match(row.uri as string));
      return limit === undefined ? rows : rows.slice(offset, offset + limit);
    }
    const down = sortByCol === "uri" && params.sortOrder === "desc";
    const want = offset + limit;
    const kept: Array<Record<string, unknown>> = [];
    let after: string | undefined;
    let size = want;
    for (;;) {
      const sql = `${from}${
        after === undefined ? "" : ` AND uri ${down ? "<" : ">"} ?`
      } ORDER BY uri ${down ? "DESC" : "ASC"} LIMIT ?`;
      const args = [...walk.args];
      if (after !== undefined) args.push(after);
      args.push(size);
      const rows = this.executor.query(sql, args).rows ?? [];
      for (const row of rows) {
        if (!match(row.uri as string)) continue;
        kept.push(row);
        if (kept.length >= want) break;
      }
      if (kept.length >= want || rows.length < size) break;
      after = rows[rows.length - 1].uri as string;
      // Rows the stretches let through and the pattern did not: ask for
      // more at a time, so a pattern with no stretch to ask for still ends.
      size = Math.max(want - kept.length, size * 2);
    }
    return kept.slice(offset);
  }

  /**
   * True when this database compares text by code point, which is what
   * lets a range on the URI column stand for a prefix. Asked once. A
   * database that will not answer is treated as one that does not.
   */
  private ordersByCodePoint(): boolean {
    if (this.codePointOrder === undefined) {
      try {
        const res = this.executor.query(CODE_POINT_ORDER_SQL, []);
        const row = res.rows?.[0] as { n?: unknown } | undefined;
        this.codePointOrder = Number(row?.n) === 1;
      } catch {
        this.codePointOrder = false;
      }
    }
    return this.codePointOrder;
  }

  /**
   * True when `lower()` folds ASCII letters, as SQLite's own does: what a
   * stretch of a long pattern is asked for with. Asked once. A database
   * that will not answer is treated as one whose `lower()` does not.
   */
  private lowersAscii(): boolean {
    if (this.asciiLower === undefined) {
      try {
        const res = this.executor.query(LOWER_ASCII_SQL, []);
        const row = res.rows?.[0] as { n?: unknown } | undefined;
        this.asciiLower = Number(row?.n) === 1;
      } catch {
        this.asciiLower = false;
      }
    }
    return this.asciiLower;
  }

  /**
   * The WHERE clause of a listing or a count, and its binds: where the
   * walk starts and stops on the primary key, the exact prefix test,
   * direct children only unless `deep`, and the pattern if there is one.
   * `match` is there when the pattern was too long to send: the clause
   * then selects a superset, and `match` says which of its rows the
   * pattern keeps.
   */
  private walk(
    parsed: ParsedUrl,
    deep: boolean,
  ): { sql: string; args: unknown[]; match?: (uri: string) => boolean } {
    const prefix = parsed.uri;
    const { params } = parsed;
    const desc = params.sortOrder === "desc";
    const body = params.pattern === undefined
      ? undefined
      : globToSqlLike(params.pattern);
    const parts: string[] = [];
    const args: unknown[] = [];
    if (this.ordersByCodePoint()) {
      const { lower, upper } = walkRange(prefix, {
        lead: body === undefined ? "" : likeLead(body),
        cursor: params.cursor,
        desc,
      });
      parts.push(`uri ${lower.inclusive ? ">=" : ">"} ?`);
      args.push(lower.value);
      if (upper !== null) {
        parts.push(`uri < ?`);
        args.push(upper.value);
      }
    } else {
      // Only this much is true in every text encoding: a prefix sorts
      // before whatever it is a prefix of.
      parts.push(`uri >= ?`);
      args.push(prefix);
      if (params.cursor !== undefined) {
        parts.push(`uri ${desc ? "<" : ">"} ?`);
        args.push(params.cursor);
      }
    }
    parts.push(EXACT_PREFIX_SQL);
    args.push(prefix, prefix);
    if (!deep) {
      parts.push(DIRECT_SQL);
      args.push(prefix);
    }
    let match: ((uri: string) => boolean) | undefined;
    if (body !== undefined && !tooLongForLike(body)) {
      parts.push(PATTERN_SQL);
      args.push(prefix, body);
    } else if (body !== undefined) {
      // Too long for the engine's cap: never sent as a pattern.
      if (this.lowersAscii()) {
        for (const stretch of likeStretches(body).slice(0, STRETCHES)) {
          parts.push(STRETCH_SQL);
          args.push(prefix, stretch);
        }
      }
      const like = likeMatcher(body);
      match = (uri) => like(uri.slice(prefix.length));
    }
    return { sql: parts.join(" AND "), args, match };
  }

  private _count(meta: SqliteEntityMeta, parsed: ParsedUrl): number {
    // Same predicates as `_ls`, over direct children.
    const walk = this.walk(parsed, false);
    if (walk.match !== undefined) {
      // A pattern too long to send: the walk's URIs, counted here.
      const { match } = walk;
      const found = this.executor.query(
        `SELECT uri FROM "${meta.tableName}" WHERE ${walk.sql}`,
        walk.args,
      );
      return (found.rows ?? []).filter((row) => match(row.uri as string))
        .length;
    }
    const sql =
      `SELECT COUNT(*) AS n FROM "${meta.tableName}" WHERE ${walk.sql}`;
    const args = walk.args;
    // Same contract as `_ls`: an executor error raises, it never
    // becomes a count of 0.
    const res = this.executor.query(sql, args);
    const row = res.rows?.[0] as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * Enumerate every `{tablePrefix}_*_data` table currently in the
   * database. Used by `status()` to advertise the entities a peer can
   * talk to without per-entity bookkeeping.
   */
  private _listProvisionedEntities(): string[] {
    // Compared exactly, not as a `LIKE`: a pattern made from the table
    // prefix would be over the cap a long prefix reaches (see
    // `./like.ts`), and `_` in it would be read as a wildcard.
    const prefixWithU = `${this.tablePrefix}_`;
    const res = this.executor.query(
      `SELECT name FROM sqlite_master WHERE type='table' AND substr(name, 1, length(?)) = ?`,
      [prefixWithU, prefixWithU],
    );
    const out: string[] = [];
    for (const row of res.rows ?? []) {
      const name = (row as { name: string }).name;
      const suffix = "_data";
      // `<prefix>_<entity>_data`: the two underscores are two characters,
      // so `<prefix>_data` is not this store's.
      if (
        !name.startsWith(prefixWithU) || !name.endsWith(suffix) ||
        name.length < prefixWithU.length + suffix.length
      ) continue;
      out.push(name.slice(prefixWithU.length, name.length - suffix.length));
    }
    return out;
  }
}

// ── Statements ──────────────────────────────────────────────────────

/**
 * The INSERT of one row of `meta`: an upsert when `upsert`, a plain
 * INSERT otherwise (which fails on a key already there). Binds: `rowArgs`.
 */
function insertSql(meta: SqliteEntityMeta, upsert: boolean): string {
  const cols = meta.columns;
  const colList = cols.map((c) => `"${c.name}"`).join(", ");
  const placeholders = cols.map(() => "?").join(", ");
  const insert = `INSERT INTO "${meta.tableName}" (uri${
    colList ? ", " + colList : ""
  }) VALUES (?${placeholders ? ", " + placeholders : ""})`;
  if (!upsert) return insert;
  const updates = cols
    .map((c) => `"${c.name}" = excluded."${c.name}"`)
    .concat(["updated_at = datetime('now')"])
    .join(", ");
  return `${insert} ON CONFLICT(uri) DO UPDATE SET ${updates}`;
}

function rowArgs(
  meta: SqliteEntityMeta,
  uri: string,
  record: EntityRecord,
): unknown[] {
  const args: unknown[] = [uri];
  for (const c of meta.columns) args.push(adaptForWrite(c, record[c.name]));
  return args;
}

/** Why `record` does not fit `meta`; null: it does. */
function undeclared(
  meta: SqliteEntityMeta,
  record: EntityRecord,
): string | null {
  const extras = Object.keys(record).filter((k) => !meta.declared.has(k));
  return extras.length === 0
    ? null
    : `${STORE_NAME}: record contains keys not declared in schema '${meta.support.entity}': ${
      extras.join(", ")
    }`;
}

/**
 * The newest entry's number in the journal at `prefix` (0: none), read in
 * the transaction that writes the next. Every key above `prefix` and up to
 * `prefix` followed by nines starts with `prefix`, so the range is exact
 * and one step down the primary key.
 */
function newestSeq(
  tx: SqliteExecutor,
  meta: SqliteEntityMeta,
  prefix: string,
): number {
  const res = tx.query(
    `SELECT uri FROM "${meta.tableName}" WHERE uri > ? AND uri <= ? ORDER BY uri DESC LIMIT 1`,
    [prefix, prefix + "9".repeat(SEQ_DIGITS)],
  );
  const row = res.rows?.[0] as { uri?: string } | undefined;
  return row?.uri === undefined ? 0 : seqOf(prefix, row.uri);
}

// ── Adapters ────────────────────────────────────────────────────────

/**
 * Collect any `ReadableStream` values on `BLOB` columns into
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

/** Coerce a record field value into something the SQLite driver will accept. */
function adaptForWrite(col: ColumnPlan, value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (col.tag === TYPE_TAGS.JSON) {
    return typeof value === "string" ? value : JSON.stringify(value);
  }
  if (col.tag === TYPE_TAGS.TIMESTAMP) {
    if (value instanceof Date) return value.toISOString();
    if (typeof value === "number") return new Date(value).toISOString();
    return String(value);
  }
  if (col.tag === TYPE_TAGS.BOOLEAN) {
    return value ? 1 : 0;
  }
  if (col.tag === TYPE_TAGS.BIGINT) {
    // The injected sqlite executor may pass `bigint` through (e.g.
    // `@db/sqlite`) or require `number` (e.g. the structurally-typed
    // mock). Hand the value over unchanged for compatible drivers;
    // numbers within safe range pass too.
    return value;
  }
  return value;
}

/** Reconstruct an EntityRecord from a SQLite row. */
function adaptRowForRead(
  meta: SqliteEntityMeta,
  row: Record<string, unknown>,
): EntityRecord {
  const rec: EntityRecord = {};
  for (const col of meta.columns) {
    const v = row[col.name];
    if (v === null || v === undefined) {
      rec[col.name] = undefined;
      continue;
    }
    if (col.tag === TYPE_TAGS.BYTES) {
      rec[col.name] = rowToBytes(v);
    } else if (col.tag === TYPE_TAGS.JSON) {
      rec[col.name] = typeof v === "string" ? JSON.parse(v) : v;
    } else if (col.tag === TYPE_TAGS.TIMESTAMP) {
      rec[col.name] = v instanceof Date ? v : new Date(v as string);
    } else if (col.tag === TYPE_TAGS.BOOLEAN) {
      rec[col.name] = Boolean(v);
    } else if (col.tag === TYPE_TAGS.BIGINT) {
      // SQLite returns INTEGER as either JS `number` or `bigint`
      // depending on the driver. Normalise to `bigint` so callers
      // get a consistent shape regardless of the underlying driver.
      rec[col.name] = typeof v === "bigint" ? v : BigInt(v as number | string);
    } else rec[col.name] = v;
  }
  return rec;
}
