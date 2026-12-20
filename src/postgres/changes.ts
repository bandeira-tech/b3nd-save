/**
 * @module
 * `observe` supplied by Postgres itself: a logical replication slot, read
 * with the SQL functions (`pg_logical_slot_peek_binary_changes`), decoded
 * by `pgoutput` through a publication of the entity table's `uri` column
 * alone. Every committed insert, update and delete is in the write-ahead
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
 *   - Postgres 15 or later (a publication with a column list),
 *     `wal_level = logical`, a free replication slot, and a role with
 *     `REPLICATION` (or superuser) for the session that reads it;
 *   - one slot per follower: reading a slot moves it;
 *   - a follower that stops for good must have its slot dropped
 *     (`pg_drop_replication_slot`): a slot nobody reads keeps the log
 *     from its point on, and the disk fills;
 *   - the table's primary key (`uri`) as its replica identity, the
 *     default, so a delete names its URI.
 *
 * The publication carries the URI and nothing else, so decoding costs the
 * same whatever the payloads weigh. (`test_decoding`, tried first, writes
 * every column as text: about 4.5 times the cost on small payloads.)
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
  /** A logical slot decoded by `pgoutput`: `provisionPgChanges`. */
  slot: string;
  /** The publication of the table's `uri`: `provisionPgChanges`. */
  publication: string;
  /** The entity table whose changes are yielded (`meta.tableName`). */
  table: string;
  /** Changes decoded per look (whole transactions: it may run over). */
  limit: number;
  /** Milliseconds between looks once a look has found nothing new. */
  poll: number;
  /** What may wake it before `poll` is up; null: only the poll. */
  nudge: Nudge | null;
}

/**
 * Make the publication of `table`'s `uri` column and the slot, unless they
 * are there.
 */
export async function provisionPgChanges(
  executor: Pick<SqlExecutor, "query">,
  { slot, publication, table }: {
    slot: string;
    publication: string;
    table: string;
  },
): Promise<void> {
  for (
    const [what, name] of [["slot", slot], ["publication", publication], [
      "table",
      table,
    ]]
  ) {
    if (!isValidIdentifier(name)) {
      throw new Error(
        `provisionPgChanges: ${what} is not an identifier: ${name}`,
      );
    }
  }
  const pub = await executor.query(
    "SELECT 1 FROM pg_publication WHERE pubname = $1",
    [publication],
  );
  if (pub.rows.length === 0) {
    await executor.query(
      `CREATE PUBLICATION ${publication} FOR TABLE ${table} (uri)`,
    );
  }
  const { rows } = await executor.query(
    "SELECT 1 FROM pg_replication_slots WHERE slot_name = $1",
    [slot],
  );
  if (rows.length > 0) return;
  await executor.query(
    "SELECT pg_create_logical_replication_slot($1, 'pgoutput')",
    [slot],
  );
}

/**
 * The URIs a `pgoutput` message (protocol 1) names, for relations named
 * `table`: inserts, updates and deletes carry one column, the URI.
 */
class Pgoutput {
  /** Relation id → whether it is the table followed. */
  private readonly ours = new Map<number, boolean>();
  private readonly text = new TextDecoder();
  constructor(private readonly table: string) {}

  /** What one message says: a URI changed, a commit, or nothing to us. */
  read(data: Uint8Array): string | "commit" | null {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let at = 1;
    const string = () => {
      const end = data.indexOf(0, at);
      const s = this.text.decode(data.subarray(at, end));
      at = end + 1;
      return s;
    };
    const tuple = (): string | null => {
      const n = view.getInt16(at);
      at += 2;
      let uri: string | null = null;
      for (let i = 0; i < n; i++) {
        const kind = data[at++];
        if (kind === 0x74 /* t */ || kind === 0x62 /* b */) {
          const len = view.getInt32(at);
          at += 4;
          if (i === 0) uri = this.text.decode(data.subarray(at, at + len));
          at += len;
        }
      }
      return uri;
    };
    switch (data[0]) {
      case 0x43: // C: commit
        return "commit";
      case 0x52: { // R: relation
        const id = view.getInt32(at);
        at += 4;
        string(); // namespace
        this.ours.set(id, string() === this.table);
        return null;
      }
      case 0x49: // I: insert, N tuple
      case 0x55: // U: update, [K|O tuple] N tuple
      case 0x44: { // D: delete, K|O tuple
        const id = view.getInt32(at);
        at += 4;
        if (!this.ours.get(id)) return null;
        const which = data[at++];
        // Every tuple sent holds the URI; the first one does.
        void which;
        return tuple();
      }
      default:
        return null;
    }
  }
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
  if (!isValidIdentifier(o.publication)) {
    throw new Error(`${who}: publication is required, an identifier`);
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
        `SELECT lsn::text AS lsn, data FROM pg_logical_slot_peek_binary_changes($1, NULL, $2, 'proto_version', '1', 'publication_names', $3)`,
        [slot, limit, o.publication],
      );
      const decode = new Pgoutput(o.table);
      let last: string | null = null;
      const uris = new Set<string>();
      for (const row of rows as { lsn: string; data: Uint8Array }[]) {
        const said = decode.read(row.data);
        if (said === "commit") last = row.lsn;
        else if (said !== null) {
          if (said.startsWith(prefix)) uris.add(said);
        }
      }
      const atHead = rows.length < limit;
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
