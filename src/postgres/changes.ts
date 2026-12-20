/**
 * @module
 * `observe` supplied by Postgres itself: a logical replication slot, read
 * with the SQL functions (`pg_logical_slot_peek_changes`), decoded with
 * the `test_decoding` plugin that ships with Postgres. Every committed
 * insert, update and delete of the entity's table is in the write-ahead
 * log already, so writers write nothing more than their records: no
 * journal rows, no notification. Guarantee `resumable` (see
 * `../observe/mod.ts`): the cursor is the commit LSN of the last
 * transaction yielded, and the slot replays every transaction committed
 * after it, in commit order, from every session and process.
 *
 * The slot holds the log from the last point acknowledged, and a consumer
 * acknowledges a point by asking for the batch after it (pulling
 * acknowledges): only then is the slot advanced. A cursor behind the slot
 * (the slot moved on: another consumer, or one that asked and then
 * failed to keep the point) is answered with a gap.
 *
 * What it asks of the deployment:
 *
 *   - `wal_level = logical`, a free replication slot, and a role with
 *     `REPLICATION` (or superuser) for the session that reads it;
 *   - one slot per follower: reading a slot moves it;
 *   - a follower that stops for good must have its slot dropped
 *     (`pg_drop_replication_slot`): a slot nobody reads keeps the log
 *     from its point on, and the disk fills;
 *   - the table's primary key (`uri`) as its replica identity, the
 *     default, so a delete names its URI.
 *
 * `test_decoding` writes every column as text, payload too, so the
 * decoding cost grows with the payloads; `pgoutput` with a column list
 * would carry the URI alone, at the price of a binary decoder.
 */

import { isValidIdentifier } from "../identifiers.ts";
import {
  type Nudge,
  type Observe,
  parseObserveLocator,
  resumePoint,
  waiter,
} from "../observe/mod.ts";
import type { SqlExecutor } from "./mod.ts";

export interface PgChangesOptions {
  /** A session allowed to read and advance `slot`. */
  executor: Pick<SqlExecutor, "query">;
  /** A logical slot decoded with `test_decoding`: `provisionPgChangesSlot`. */
  slot: string;
  /** The entity table whose changes are yielded (`meta.tableName`). */
  table: string;
  /** Changes decoded per look (whole transactions: it may run over). */
  limit: number;
  /** Milliseconds between looks once a look has found nothing new. */
  poll: number;
  /** What may wake it before `poll` is up; null: only the poll. */
  nudge: Nudge | null;
}

/** Make `slot` (with `test_decoding`) unless it is there. */
export async function provisionPgChangesSlot(
  executor: Pick<SqlExecutor, "query">,
  slot: string,
): Promise<void> {
  if (!isValidIdentifier(slot)) {
    throw new Error(
      `provisionPgChangesSlot: slot is not an identifier: ${slot}`,
    );
  }
  const { rows } = await executor.query(
    "SELECT 1 FROM pg_replication_slots WHERE slot_name = $1",
    [slot],
  );
  if (rows.length > 0) return;
  await executor.query(
    "SELECT pg_create_logical_replication_slot($1, 'test_decoding')",
    [slot],
  );
}

const LSN = /^([0-9A-Fa-f]{1,8})\/([0-9A-Fa-f]{1,8})$/;

function lsnValue(lsn: string): bigint {
  const m = LSN.exec(lsn);
  if (!m) throw new Error(`observePgChanges: not an LSN: ${lsn}`);
  return (BigInt(`0x${m[1]}`) << 32n) + BigInt(`0x${m[2]}`);
}

/** `observe` from a logical replication slot: see the module comment. */
export function observePgChanges(options: PgChangesOptions): Observe {
  const who = "observePgChanges";
  const o = options ?? ({} as PgChangesOptions);
  if (!o.executor || typeof o.executor.query !== "function") {
    throw new Error(`${who}: executor is required`);
  }
  if (!isValidIdentifier(o.slot)) {
    throw new Error(`${who}: slot is required, an identifier: ${o.slot}`);
  }
  if (!isValidIdentifier(o.table)) {
    throw new Error(`${who}: table is required, an identifier: ${o.table}`);
  }
  if (!Number.isInteger(o.limit) || o.limit < 1) {
    throw new Error(`${who}: limit must be a whole number above 0`);
  }
  if (typeof o.poll !== "number" || !(o.poll >= 0)) {
    throw new Error(`${who}: poll must be milliseconds, 0 or more`);
  }
  if (
    o.nudge === undefined || (o.nudge !== null && typeof o.nudge !== "function")
  ) {
    throw new Error(`${who}: nudge is required (null: only the poll)`);
  }
  const { executor, slot, limit } = o;
  const change = new RegExp(
    `^table [^ ]+\\.${o.table}: (?:INSERT|UPDATE|DELETE): uri\\[text\\]:'((?:[^']|'')*)'`,
  );
  const one = async (sql: string, args: unknown[]) =>
    (await executor.query(sql, args)).rows[0] as Record<string, unknown>;
  const confirmed = async () => {
    const row = await one(
      "SELECT confirmed_flush_lsn::text AS lsn FROM pg_replication_slots WHERE slot_name = $1",
      [slot],
    );
    if (row === undefined) throw new Error(`${who}: no slot ${slot}`);
    return String(row.lsn);
  };
  const advance = (lsn: string) =>
    executor.query("SELECT pg_replication_slot_advance($1, $2::pg_lsn)", [
      slot,
      lsn,
    ]);

  return async function* (locators, signal) {
    if (locators.length !== 1) {
      throw new Error(`${who}: observe one locator at a time`);
    }
    const { pattern, prefix, cursor } = parseObserveLocator(locators[0]);
    const wait = waiter(o.poll, o.nudge, signal);
    let at: string;
    const valid = cursor !== null && LSN.test(cursor);
    if (!valid || lsnValue(cursor!) < lsnValue(await confirmed())) {
      // From now, or from a point the slot has moved past: a gap.
      if (!valid) {
        const now = await one("SELECT pg_current_wal_lsn()::text AS lsn", []);
        await advance(String(now.lsn));
      }
      at = await confirmed();
      yield [pattern, resumePoint(pattern, at)];
    } else {
      at = cursor!;
      await advance(at);
    }
    /** The point the consumer acknowledged by asking for more. */
    let owed: string | null = null;
    while (!signal.aborted) {
      if (owed !== null) {
        await advance(owed);
        owed = null;
      }
      const { rows } = await executor.query(
        `SELECT lsn::text AS lsn, data FROM pg_logical_slot_peek_changes($1, NULL, $2, 'include-xids', '0', 'skip-empty-xacts', '1')`,
        [slot, limit],
      );
      let last: string | null = null;
      let changes = 0;
      const uris = new Set<string>();
      for (const row of rows as { lsn: string; data: string }[]) {
        if (row.data === "COMMIT") {
          last = row.lsn;
          continue;
        }
        if (row.data.startsWith("BEGIN")) continue;
        changes++;
        const m = change.exec(row.data);
        if (m === null) continue;
        const uri = m[1].replaceAll("''", "'");
        if (uri.startsWith(prefix)) uris.add(uri);
      }
      const atHead = changes < limit;
      if (last !== null) at = last;
      if (uris.size > 0) {
        yield [...uris, resumePoint(pattern, at)];
        owed = at;
        continue;
      }
      if (last !== null) {
        // Only other tables' transactions: nothing of the consumer's to
        // acknowledge, so the slot moves past them now.
        await advance(at);
      }
      if (!atHead) continue;
      yield [resumePoint(pattern, at)];
      await wait();
    }
  };
}
