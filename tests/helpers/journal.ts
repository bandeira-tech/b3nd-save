/**
 * What the journal tests and the measure share: one journal over
 * `mutable://app/`, an entry codec for `BYTES_ENTITY`, and a SQLite
 * executor over a file that several processes write at once.
 */

import { type BindValue, Database } from "@db/sqlite";
import type { Output } from "@bandeira-tech/b3nd-core/types";
import type { EntityRecord } from "../../src/entity.ts";
import type { JournalChange, JournalLayout } from "../../src/journal.ts";
import type { SqliteExecutor } from "../../src/sqlite/mod.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const JOURNAL_LAYOUT: JournalLayout = {
  scope: "mutable://app/",
  prefix: "mutable://ops/journal/app/",
};

/** An entry as `BYTES_ENTITY` keeps it: the change, as JSON bytes. */
export function journalEntry(change: JournalChange): EntityRecord {
  return {
    payload: encoder.encode(JSON.stringify({ uri: change.uri, op: change.op })),
  };
}

/** The URI an entry names, as a `SaveClient` over bytes reads it. */
export function changeOf([, payload]: Output): string {
  return JSON.parse(decoder.decode(payload as Uint8Array)).uri;
}

/**
 * An executor over a SQLite file shared with other processes: WAL, a
 * writer waits for the lock (`busy_timeout`) and takes it when its
 * transaction begins (`BEGIN IMMEDIATE`). `rows` counts the rows every
 * statement handed back.
 */
export function fileExecutor(path: string): {
  executor: SqliteExecutor;
  db: Database;
  rows: { read: number; queries: number };
  close: () => void;
} {
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 30000");
  return {
    ...executorOver(db, "BEGIN IMMEDIATE"),
    db,
    close: () => db.close(),
  };
}

/** An executor over `db`, counting rows handed back. */
export function executorOver(
  db: Database,
  begin: string,
): { executor: SqliteExecutor; rows: { read: number; queries: number } } {
  const rows = { read: 0, queries: 0 };
  let depth = 0;
  const executor: SqliteExecutor = {
    query(sql, args) {
      const got = db.prepare(sql).all(...((args ?? []) as BindValue[]));
      rows.read += got.length;
      rows.queries++;
      return { rows: got as Record<string, unknown>[] };
    },
    transaction(fn) {
      if (depth > 0) return fn(executor);
      depth++;
      db.exec(begin);
      try {
        const out = fn(executor);
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      } finally {
        depth--;
      }
    },
  };
  return { executor, rows };
}
