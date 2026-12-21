/**
 * @module
 * A nudge for SQLite: `PRAGMA data_version` changes when another
 * connection, in this process or any other, commits to the file. Reading
 * it costs no page read, so it can be asked every millisecond or two,
 * where a tail of the journal would read the database each time.
 *
 * Give it a connection of its own: a commit on the connection it asks
 * does not change the number it sees.
 */

import type { SqliteExecutor } from "../sqlite/mod.ts";
import type { Nudge } from "./mod.ts";

/**
 * Yield each time `PRAGMA data_version`, asked every `every` ms on
 * `executor`'s connection, has moved.
 */
export function dataVersionNudge(
  executor: Pick<SqliteExecutor, "query">,
  every: number,
): Nudge {
  if (!executor || typeof executor.query !== "function") {
    throw new Error("dataVersionNudge: executor is required");
  }
  if (typeof every !== "number" || !(every > 0)) {
    throw new Error("dataVersionNudge: every must be milliseconds above 0");
  }
  const version = () => {
    const { rows } = executor.query("PRAGMA data_version");
    return Number((rows?.[0] as Record<string, unknown>)?.data_version);
  };
  return async function* (signal) {
    let seen = version();
    while (!signal.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, every);
        signal.addEventListener("abort", done, { once: true });
      });
      if (signal.aborted) return;
      const now = version();
      if (now !== seen) {
        seen = now;
        yield now;
      }
    }
  };
}
