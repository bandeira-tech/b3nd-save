/**
 * `ctx.storage` as far as an executor uses it, over a local SQLite, for
 * the checks that also run in `workerd`. Each cursor says the rows it
 * handed back as read and the changes it made as written, roughly as a
 * Durable Object's does. It refuses what a Durable Object's SQLite
 * refuses (`durableRefuses`: a long `LIKE` pattern, too many binds), and
 * a transaction inside a transaction, so that code which opens one where
 * it should join fails here.
 */

import type { BindValue, Database } from "@db/sqlite";
import type { DurableStorage } from "../../src/durable/mod.ts";
import { durableRefuses } from "./durable-limits.ts";

export function standIn(
  db: Database,
): DurableStorage & { depth: () => number } {
  let depth = 0;
  return {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const refusal = durableRefuses(query, bindings);
        if (refusal !== null) throw new Error(refusal);
        const before = db.totalChanges;
        const rows = db.prepare(query).all(
          ...(bindings as BindValue[]),
        ) as Record<string, unknown>[];
        const written = db.totalChanges - before;
        return {
          toArray: () => rows,
          rowsRead: rows.length,
          rowsWritten: written,
        };
      },
    },
    transactionSync<T>(fn: () => T): T {
      if (depth > 0) throw new Error("transactionSync inside transactionSync");
      depth++;
      db.exec("BEGIN");
      try {
        const out = fn();
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      } finally {
        depth--;
      }
    },
    depth: () => depth,
  };
}
