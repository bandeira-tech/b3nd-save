/**
 * A provisioned table keeps one index on its URI.
 *
 * `uri TEXT PRIMARY KEY` already gives SQLite a unique index on the
 * column. A second one on the same column was created beside it, and every
 * new URI was written to both. On a substrate that bills rows written that
 * is a third row per insert for nothing: measured on Durable Object SQLite
 * in local workerd, an insert of a new URI wrote 3 rows with the second
 * index and 2 without, and every read cost the same either way.
 */

/// <reference lib="deno.ns" />

import { assert, assertEquals } from "@std/assert";
import { type BindValue, Database } from "@db/sqlite";
import { BYTES_ENTITY } from "../entity.ts";
import { SqliteStore } from "./store.ts";
import type { SqliteExecutor, SqliteExecutorResult } from "./mod.ts";

function executorOn(db: Database): SqliteExecutor {
  const executor: SqliteExecutor = {
    query(sql: string, args?: unknown[]): SqliteExecutorResult {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql)) {
        const rows = stmt.all(...((args ?? []) as BindValue[])) as Record<
          string,
          unknown
        >[];
        return { rows, rowCount: rows.length };
      }
      stmt.run(...((args ?? []) as BindValue[]));
      return { rows: [], rowCount: db.changes };
    },
    transaction: (fn) => fn(executor),
  };
  return executor;
}

const indexesOf = (db: Database, table: string) =>
  (db.prepare(`PRAGMA index_list("${table}")`).all() as {
    name: string;
    origin: string;
  }[]).map((index) => `${index.origin}:${index.name}`).sort();

const planOf = (db: Database, sql: string, ...args: BindValue[]) =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[])
    .map((row) => row.detail).join(" | ");

Deno.test("one index — a newly provisioned table has the primary key's index and no other", async () => {
  const db = new Database(":memory:");
  try {
    const store = new SqliteStore("t", executorOn(db));
    const meta = store.entitySupport(BYTES_ENTITY);
    await store.provisionEntity(meta);
    assertEquals(indexesOf(db, meta.tableName), [
      `pk:sqlite_autoindex_${meta.tableName}_1`,
    ]);
    assertEquals(await store.entityStatus(meta), "live");
  } finally {
    db.close();
  }
});

Deno.test("one index — a point read and a walk both run on it", async () => {
  const db = new Database(":memory:");
  try {
    const store = new SqliteStore("t", executorOn(db));
    const meta = store.entitySupport(BYTES_ENTITY);
    await store.provisionEntity(meta);
    const table = meta.tableName;
    const point = planOf(
      db,
      `SELECT "payload" FROM "${table}" WHERE uri = ?`,
      "x://a/1",
    );
    assert(
      /SEARCH .* USING INDEX sqlite_autoindex_\S+ \(uri=\?\)/.test(point),
      point,
    );
    const walk = planOf(
      db,
      `SELECT uri FROM "${table}" WHERE uri >= ? AND uri < ? AND substr(uri, 1, length(?)) = ?`,
      "x://a/",
      "x://a0",
      "x://a/",
      "x://a/",
    );
    assert(
      /SEARCH .* USING COVERING INDEX sqlite_autoindex_\S+ \(uri>\? AND uri<\?\)/
        .test(walk),
      walk,
    );
    // And the store's own listing, end to end.
    await store.write(meta, [
      { uri: "x://a/1", record: { payload: new Uint8Array([1]) } },
      { uri: "x://b/1", record: { payload: new Uint8Array([2]) } },
    ]);
    const [[, found]] = await store.read<string[]>(meta, [
      "x://a/?fn=ls&format=uris",
    ]);
    assertEquals(found, ["x://a/1"]);
  } finally {
    db.close();
  }
});

Deno.test("one index — a table provisioned before keeps its second index and still works", async () => {
  const db = new Database(":memory:");
  try {
    const store = new SqliteStore("t", executorOn(db));
    const meta = store.entitySupport(BYTES_ENTITY);
    const table = meta.tableName;
    // What provisioning ran before this change.
    db.exec(`CREATE TABLE "${table}" (
  uri TEXT PRIMARY KEY,
  "payload" BLOB,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
)`);
    db.exec(`CREATE INDEX "idx_${table}_uri" ON "${table}" (uri)`);

    await store.provisionEntity(meta);
    assertEquals(await store.entityStatus(meta), "live");
    assertEquals(indexesOf(db, table), [
      `c:idx_${table}_uri`,
      `pk:sqlite_autoindex_${table}_1`,
    ], "provisioning leaves an existing index alone");

    await store.write(meta, [
      { uri: "x://a/1", record: { payload: new Uint8Array([1]) } },
    ]);
    const [[, found]] = await store.read<string[]>(meta, [
      "x://a/?fn=ls&format=uris",
    ]);
    assertEquals(found, ["x://a/1"]);

    // The operator's one statement, if they want the saving there too.
    db.exec(`DROP INDEX "idx_${table}_uri"`);
    assertEquals(await store.entityStatus(meta), "live");
    const [[, after]] = await store.read<string[]>(meta, [
      "x://a/?fn=ls&format=uris",
    ]);
    assertEquals(after, ["x://a/1"]);
  } finally {
    db.close();
  }
});
