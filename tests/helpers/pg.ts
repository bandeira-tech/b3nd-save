/**
 * A Postgres executor over a pool, for the observe tests and measures:
 * each transaction takes a connection of its own, so writers running at
 * once do not share one. `rows` counts the rows every statement handed
 * back.
 */

import pg from "pg";
import type { SqlExecutor } from "../../src/postgres/mod.ts";

export function pgExecutor(url: string, max: number): {
  executor: SqlExecutor;
  rows: { read: number; queries: number };
  pool: pg.Pool;
  close: () => Promise<void>;
} {
  const pool = new pg.Pool({ connectionString: url, max });
  const rows = { read: 0, queries: 0 };
  const over =
    (q: (sql: string, args?: unknown[]) => Promise<pg.QueryResult>) =>
    async (sql: string, args?: unknown[]) => {
      const t = performance.now();
      // deno-lint-ignore no-explicit-any
      const res = await q(sql, args as any[]);
      const took = performance.now() - t;
      if (took > Number(Deno.env.get("SLOW") ?? 1e9)) {
        console.error(
          `SLOW ${took.toFixed(0)} ms ${
            sql.slice(0, 90).replaceAll("\n", " ")
          }`,
        );
      }
      const got =
        (Array.isArray(res) ? res[res.length - 1] : res) as pg.QueryResult;
      rows.read += got.rows?.length ?? 0;
      rows.queries++;
      return { rows: got.rows ?? [], rowCount: got.rowCount ?? 0 };
    };
  const executor: SqlExecutor = {
    query: over((sql, args) => pool.query(sql, args)),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const tx: SqlExecutor = {
          query: over((sql, args) => client.query(sql, args)),
          transaction: () => {
            throw new Error("nested transactions are not supported");
          },
        };
        const out = await fn(tx);
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
  };
  return { executor, rows, pool, close: () => pool.end() };
}

/** A session of its own, for `LISTEN`. */
export async function pgSession(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}
