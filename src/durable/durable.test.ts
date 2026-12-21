/**
 * `durableExecutor` against a stand-in for `ctx.storage`, always; and
 * `durableSearchNode` inside `workerd`, in SQLite-backed Durable Objects,
 * when `B3ND_WORKERD` names a `workerd` binary:
 *
 *     B3ND_WORKERD=/path/to/workerd deno test -A src/durable/durable.test.ts
 *
 * There it must pass `searchConformance` (each read once the follower is
 * caught up; with a `timeOf`, `x-order=recent` among its orders),
 * `observeConformance` over its journal in the object, and
 * `observeConformance` from a Worker through the object's RPC stub.
 */

import { assert, assertEquals, assertThrows } from "@std/assert";
import { Database } from "@db/sqlite";
import {
  durableExecutor,
  durableSearchNode,
  type DurableStorage,
  type SqlCost,
} from "./mod.ts";
import { fromFileUrl } from "@std/path";
import { startWorkerd } from "../../tests/durable/workerd.ts";

/**
 * `ctx.storage` as far as the executor uses it, over a local SQLite: each
 * cursor says rows handed back as read and changes as written, roughly as
 * a Durable Object's does.
 */
function standIn(db: Database): DurableStorage & { depth: () => number } {
  let depth = 0;
  return {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const before = db.totalChanges;
        const rows = db.prepare(query).all(
          ...(bindings as Parameters<ReturnType<Database["prepare"]>["all"]>),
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

Deno.test("durable - the executor meters each statement by its cursor", () => {
  const db = new Database(":memory:");
  try {
    const seen: SqlCost[] = [];
    const executor = durableExecutor(standIn(db), (c) => seen.push(c));
    executor.query("CREATE TABLE t (a)");
    const wrote = executor.query("INSERT INTO t (a) VALUES (?), (?)", [1, 2]);
    assertEquals(wrote.rowCount, 2);
    const read = executor.query("SELECT a FROM t ORDER BY a");
    assertEquals(read.rows, [{ a: 1 }, { a: 2 }]);
    assertEquals(seen.slice(1), [
      { rowsRead: 0, rowsWritten: 2 },
      { rowsRead: 2, rowsWritten: 0 },
    ]);
  } finally {
    db.close();
  }
});

Deno.test("durable - a transaction inside one joins it, and a throw undoes both", () => {
  const db = new Database(":memory:");
  try {
    const storage = standIn(db);
    const executor = durableExecutor(storage, null);
    executor.query("CREATE TABLE t (a)");
    assertThrows(() =>
      executor.transaction((tx) => {
        tx.query("INSERT INTO t (a) VALUES (1)");
        tx.transaction((inner) => {
          assertEquals(storage.depth(), 1);
          inner.query("INSERT INTO t (a) VALUES (2)");
        });
        throw new Error("undo");
      })
    );
    assertEquals(executor.query("SELECT count(*) AS n FROM t").rows[0].n, 0);
    executor.transaction((tx) => tx.query("INSERT INTO t (a) VALUES (3)"));
    assertEquals(executor.query("SELECT count(*) AS n FROM t").rows[0].n, 1);
  } finally {
    db.close();
  }
});

Deno.test("durable - every knob is required; none has a default", async () => {
  const db = new Database(":memory:");
  try {
    const storage = standIn(db);
    assertThrows(
      () => durableExecutor(undefined as unknown as DurableStorage, null),
      Error,
      "storage is required",
    );
    assertThrows(
      () =>
        durableExecutor(
          storage,
          undefined as unknown as Parameters<typeof durableExecutor>[1],
        ),
      Error,
      "meter",
    );
    const full = (): Record<string, unknown> => ({
      storage,
      meter: null,
      table: "t",
      journal: {
        journals: [{
          scope: "mutable://app/",
          prefix: "mutable://ops/journal/app/",
        }],
        entry: () => ({ payload: new Uint8Array() }),
        changeOf: () => "",
        retain: 10,
        limit: 10,
        poll: 10,
      },
      search: {
        textOf: () => null,
        timeOf: null,
        scope: ["mutable://app/"],
        table: "t_search",
        prefixes: [],
        deadlineMs: 100,
      },
      follow: { prefix: "mutable://app/", batch: 10, retry: 10 },
    });
    const without = (path: string[]) => {
      const options = full();
      let at = options;
      for (const key of path.slice(0, -1)) {
        at = at[key] as Record<string, unknown>;
      }
      delete at[path[path.length - 1]];
      return options as unknown as Parameters<typeof durableSearchNode>[0];
    };
    for (
      const path of [
        ["meter"],
        ["table"],
        ["journal", "retain"],
        ["journal", "poll"],
        ["search", "timeOf"],
        ["search", "prefixes"],
        ["search", "deadlineMs"],
        ["follow", "batch"],
        ["follow", "retry"],
      ]
    ) {
      let failed = false;
      try {
        await durableSearchNode(without(path));
      } catch {
        failed = true;
      }
      assert(failed, `${path.join(".")} is required`);
    }
  } finally {
    db.close();
  }
});

const WORKERD = Deno.env.get("B3ND_WORKERD");

Deno.test({
  name:
    "durable - in workerd: search and observe conformance, in the object and over RPC",
  ignore: !WORKERD,
  async fn() {
    const rt = await startWorkerd({
      workerd: WORKERD!,
      entry: fromFileUrl(
        new URL("../../tests/durable/worker.ts", import.meta.url),
      ),
      compatibilityDate: "2026-06-01",
    });
    try {
      const pass = async (path: string, body: unknown) => {
        const report = await rt.post(path, body) as {
          ok: boolean;
          error?: string;
        };
        assert(
          report.ok,
          `${path} ${JSON.stringify(body)}: ${report.error ?? ""}`,
        );
        return report as Record<string, unknown>;
      };
      // With the check's timeOf: x-order=recent is answered, from an index
      // that keeps times.
      for (const prefixes of [[], [1, 2, 3]]) {
        for (const seed of [1, 2, 3, 4, 5, 6]) {
          const { found } = await pass("/conformance/search", {
            seed,
            prefixes,
            times: true,
          });
          assert((found as number) > 0, `seed ${seed} found something`);
        }
      }
      // With none: the index keeps no time, and recent is refused.
      for (const seed of [1, 2]) {
        const { found } = await pass("/conformance/search", {
          seed,
          prefixes: [],
          times: false,
        });
        assert((found as number) > 0, `seed ${seed} found something`);
      }
      for (const seed of [1, 2, 3, 4]) {
        for (const retain of [1_000_000, 200]) {
          const report = await pass("/conformance/observe", {
            seed,
            rounds: 6,
            uris: 40,
            retain,
          });
          assertEquals(report.swept, retain === 200 ? 1 : 0);
        }
      }
      for (const seed of [1, 2, 3]) {
        const report = await pass("/conformance/rpc", {
          seed,
          rounds: 4,
          uris: 30,
        });
        assertEquals(report.swept, 0);
        assertEquals(report.status, "healthy");
        assertEquals((report.found as unknown[])[0], "mutable://app/rpc/one");
      }
    } finally {
      await rt.stop();
    }
  },
});
