/**
 * SQLite backend for b3nd.
 *
 * Store implementation backed by SQLite. Requires an injected SqliteExecutor
 * so the SDK does not depend on a specific SQLite driver.
 */

export interface SqliteExecutorResult {
  rows: Record<string, unknown>[];
  rowCount?: number;
  /**
   * Rows the statement read, as the driver counts them, where it does: a
   * Durable Object's cursor says so (`rowsRead`, what it is billed by).
   * Absent when the driver does not say. Nothing in this package works it
   * out from anything else: a search's cost report says `null` for a read
   * whose statements came back without it (`search/cost.ts`).
   */
  rowsRead?: number;
  /** Rows the statement wrote, as the driver counts them; see `rowsRead`. */
  rowsWritten?: number;
}

/**
 * The seam to a SQLite driver. It runs a statement and hands back rows;
 * that is all it is asked to know.
 *
 * The SQL it is given is not a contract. Its text changes between
 * releases, and nothing that wraps an executor should read it to learn
 * what a statement is for. A meter, a budget or an access rule needs the
 * address being read, and the address is known one layer up: wrap the
 * node (`SaveClient`, or whatever serves `read` and `receive`), where the
 * locator arrives as itself, and take from the driver only what the
 * driver knows, such as how many rows a statement touched. That holds for
 * every store in this package, not only this one.
 */
export interface SqliteExecutor {
  query: (sql: string, args?: unknown[]) => SqliteExecutorResult;
  transaction: <T>(fn: (tx: SqliteExecutor) => T) => T;
  cleanup?: () => void;
}

export { SqliteStore } from "./store.ts";
export { generateSqliteSchema } from "./schema.ts";
