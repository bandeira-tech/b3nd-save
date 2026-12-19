/**
 * Metering belongs above the store, and can be exact there.
 *
 * An operator billed for rows wants to know what each locator cost. The
 * driver knows how many rows a statement touched. The address is known at
 * the node, where the locator arrives as itself. Neither is handed across
 * the store: the executor is not told addresses, and the store reports no
 * costs. The two are joined in the operator's own code, around the node.
 *
 * This file is that join, as a worked example. It is exact for two
 * reasons that are properties of this package:
 *
 *   - a batch `read` is served one locator at a time (`dispatchRead`), so
 *     asking for locators one by one costs no statement more;
 *   - a SQLite statement is synchronous, so letting one reader in at a
 *     time costs no throughput.
 *
 * If either stopped being true, this test is where it would show.
 */

/// <reference lib="deno.ns" />

import { assertEquals } from "@std/assert";
import { type BindValue, Database } from "@db/sqlite";
import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../clients/mod.ts";
import { BYTES_ENTITY } from "../entity.ts";
import { SqliteStore } from "./store.ts";
import type { SqliteExecutor, SqliteExecutorResult } from "./mod.ts";

/** The operator's driver adapter. It counts rows; it is told nothing else. */
function countingExecutor(db: Database, counter: { rows: number }) {
  const executor: SqliteExecutor = {
    query(sql: string, args?: unknown[]): SqliteExecutorResult {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) {
        const rows = stmt.all(...((args ?? []) as BindValue[])) as Record<
          string,
          unknown
        >[];
        // A real driver reports rows read; this one can only say rows
        // returned. The join below is the same either way.
        counter.rows += rows.length;
        return { rows, rowCount: rows.length };
      }
      stmt.run(...((args ?? []) as BindValue[]));
      return { rows: [], rowCount: db.changes };
    },
    transaction: (fn) => fn(executor),
  };
  return executor;
}

/**
 * The operator's meter: a node around a node. It lets one reader in at a
 * time and asks for one locator at a time, so whatever the driver counted
 * between asking and the answer belongs to that locator.
 */
function metered(
  inner: ProtocolInterfaceNode,
  counter: { rows: number },
  report: (locator: string, rows: number) => void,
): ProtocolInterfaceNode {
  let turn: Promise<unknown> = Promise.resolve();
  const one = <T>(locator: string): Promise<Output<T>> => {
    const answer = turn.then(async () => {
      const before = counter.rows;
      const [output] = await inner.read<T>([locator]);
      report(locator, counter.rows - before);
      return output;
    });
    turn = answer.catch(() => {});
    return answer;
  };
  return {
    receive: (outputs) => inner.receive(outputs),
    read: async <T = unknown>(locators: string[]) => {
      const out: Output<T>[] = [];
      for (const locator of locators) out.push(await one<T>(locator));
      return out;
    },
    observe: (locators, signal) => inner.observe(locators, signal),
    status: () => inner.status(),
  };
}

Deno.test("a meter around the node attributes rows to each locator exactly, with readers overlapping", async () => {
  const db = new Database(":memory:");
  const counter = { rows: 0 };
  const store = new SqliteStore("t", countingExecutor(db, counter));
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  const node = new SaveClient(mapToBytes, BYTES_ENTITY, store);
  const bytes = new TextEncoder().encode("x");
  const uris = [
    ...Array.from({ length: 3 }, (_, i) => `mutable://m/a/${i}`),
    ...Array.from({ length: 5 }, (_, i) => `mutable://m/b/${i}`),
    ...Array.from({ length: 7 }, (_, i) => `mutable://m/c/${i}`),
  ];
  const accepted = await node.receive(uris.map((uri) => [uri, bytes]));
  assertEquals(accepted.every((r) => r.accepted), true);
  try {
    const billed: [string, number][] = [];
    const meter = metered(node, counter, (locator, rows) => {
      billed.push([locator, rows]);
    });
    // Whatever the store asks the database about itself is asked now, so
    // it is on nobody's bill below.
    await node.read(["mutable://m/a/?fn=ls&format=uris"]);
    counter.rows = 0;

    // Three callers at once, each with a batch.
    const [first, second, third] = await Promise.all([
      meter.read<string[]>([
        "mutable://m/a/?fn=ls&format=uris",
        "mutable://m/c/?fn=ls&format=uris",
      ]),
      meter.read<unknown>([
        "mutable://m/b/?fn=ls&format=uris",
        "mutable://m/a/1",
        "mutable://m/none",
      ]),
      meter.read<number>(["mutable://m/c/?fn=count"]),
    ]);
    assertEquals(first[0][1].length, 3);
    assertEquals(first[1][1].length, 7);
    assertEquals((second[0][1] as string[]).length, 5);
    assertEquals(third[0][1], 7);

    assertEquals(Object.fromEntries(billed), {
      "mutable://m/a/?fn=ls&format=uris": 3,
      "mutable://m/c/?fn=ls&format=uris": 7,
      "mutable://m/b/?fn=ls&format=uris": 5,
      "mutable://m/a/1": 1,
      "mutable://m/none": 0,
      "mutable://m/c/?fn=count": 1,
    });
    assertEquals(billed.length, 6, "one line per locator, none merged");
    assertEquals(
      billed.reduce((sum, [, rows]) => sum + rows, 0),
      counter.rows,
      "every row the driver counted is on exactly one line",
    );
  } finally {
    db.close();
  }
});
