/**
 * @module
 * A nudge from Postgres `LISTEN`: a `PostgresStore` built with `notify`
 * sends one notification per journal in each journalled write's
 * transaction, delivered at commit to every session listening, whichever
 * process wrote. `observeJournal` given this nudge looks the moment a
 * write commits instead of at its next poll.
 *
 * A notification carries nothing the supplier trusts: it only says
 * "look". One lost (the listening connection dropped and came back) only
 * delays a look to the next poll, so the poll stays.
 */

import { isValidIdentifier } from "../identifiers.ts";
import type { Nudge } from "../observe/mod.ts";

/**
 * A connected session that can `LISTEN`: a `pg.Client` has this shape.
 * It is the caller's, made and ended by the caller, and given to nothing
 * else (a pooled connection loses its `LISTEN` when it goes back).
 */
export interface PgListener {
  query(sql: string): Promise<unknown>;
  on(
    event: "notification",
    fn: (message: { channel: string; payload?: string }) => void,
  ): unknown;
  removeListener(
    event: "notification",
    fn: (message: { channel: string; payload?: string }) => void,
  ): unknown;
}

/**
 * Yield on each notification on `channel` whose payload is `payload`
 * (a journal's prefix), or any payload when `payload` is null.
 */
export function pgListenNudge(
  listener: PgListener,
  channel: string,
  payload: string | null,
): Nudge {
  if (!listener || typeof listener.query !== "function") {
    throw new Error("pgListenNudge: listener is required");
  }
  if (!isValidIdentifier(channel)) {
    throw new Error(`pgListenNudge: channel is not an identifier: ${channel}`);
  }
  if (payload !== null && typeof payload !== "string") {
    throw new Error("pgListenNudge: payload is required (null: any)");
  }
  let listening: Promise<unknown> | null = null;
  return async function* (signal) {
    let count = 0;
    let wake: (() => void) | null = null;
    const heard = (message: { channel: string; payload?: string }) => {
      if (message.channel !== channel) return;
      if (payload !== null && message.payload !== payload) return;
      count++;
      const w = wake;
      wake = null;
      w?.();
    };
    listener.on("notification", heard);
    try {
      listening ??= listener.query(`LISTEN ${channel}`);
      await listening;
      let seen = 0;
      while (!signal.aborted) {
        if (count === seen) {
          await new Promise<void>((resolve) => {
            const done = () => {
              signal.removeEventListener("abort", done);
              resolve();
            };
            wake = done;
            signal.addEventListener("abort", done, { once: true });
          });
          continue;
        }
        seen = count;
        yield seen;
      }
    } finally {
      listener.removeListener("notification", heard);
    }
  };
}
