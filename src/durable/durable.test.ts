/**
 * `durableExecutor` against a stand-in for `ctx.storage`, always; and
 * `durableSearchNode` inside `workerd`, in SQLite-backed Durable Objects,
 * when `B3ND_WORKERD` names a `workerd` binary:
 *
 *     B3ND_WORKERD=/path/to/workerd deno test -A src/durable/durable.test.ts
 *
 * There it must pass `searchConformance` (each read once the follower is
 * caught up), `observeConformance` over its journal in the object, and
 * `observeConformance` from a Worker through the object's RPC stub.
 */

import { assert, assertEquals, assertThrows } from "@std/assert";
import { Database } from "@db/sqlite";
import {
  DURABLE_COMPOUND_SELECT,
  durableExecutor,
  durableSearchNode,
  type DurableStorage,
  type SqlCost,
} from "./mod.ts";
import { fromFileUrl } from "@std/path";
import { mapToBytes, SaveClient } from "../clients/mod.ts";
import { BYTES_ENTITY } from "../entity.ts";
import type { SearchCost } from "../search/cost.ts";
import { isSearchRefusal, type SearchRefusal } from "../search/refusal.ts";
import { SqliteStore } from "../sqlite/store.ts";
import {
  long,
  LONG_SHAPES,
  longFill,
  longJournal,
  longSearch,
} from "../../tests/durable/long.ts";
import { durableRefuses } from "../../tests/helpers/durable-limits.ts";
import { startWorkerd } from "../../tests/durable/workerd.ts";

/**
 * `ctx.storage` as far as the executor uses it, over a local SQLite: each
 * cursor says rows handed back as read and changes as written, roughly as
 * a Durable Object's does. It refuses what a Durable Object's SQLite
 * refuses (`durableRefuses`): a long `LIKE` pattern, too many binds.
 */
function standIn(db: Database): DurableStorage & { depth: () => number } {
  let depth = 0;
  return {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const refusal = durableRefuses(query, bindings);
        if (refusal !== null) throw new Error(refusal);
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
    // The same counts go back with the statement's rows, for whoever ran
    // it to count to the read it ran it for.
    assertEquals(wrote.rowsRead, 0);
    assertEquals(wrote.rowsWritten, 2);
    assertEquals(read.rowsRead, 2);
    assertEquals(read.rowsWritten, 0);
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
      cost: null,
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
        ["cost"],
        ["table"],
        ["journal", "retain"],
        ["journal", "poll"],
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

const encoder = new TextEncoder();
const decoder = new TextDecoder();

Deno.test("durable - a search is refused while the index fills, and when its fill fails; never answered part-filled", async () => {
  const db = new Database(":memory:");
  try {
    const storage = standIn(db);
    // Records the node finds already there: its first sweep is their fill.
    const sqlite = new SqliteStore("t", durableExecutor(storage, null));
    await sqlite.provisionEntity(sqlite.entitySupport(BYTES_ENTITY));
    const before = new SaveClient(mapToBytes, BYTES_ENTITY, sqlite);
    const uris = Array.from(
      { length: 40 },
      (_, i) => `mutable://app/notes/n${String(i).padStart(2, "0")}`,
    );
    await before.receive(
      uris.map((uri) => [uri, encoder.encode("dentist on tuesday")]),
    );

    let broken = true;
    const make = () =>
      durableSearchNode({
        storage,
        meter: null,
        cost: null,
        table: "t",
        journal: {
          journals: [{
            scope: "mutable://app/",
            prefix: "mutable://ops/journal/app/",
          }],
          entry: ({ uri, op }) => ({
            payload: encoder.encode(JSON.stringify({ uri, op })),
          }),
          changeOf: ([, payload]) =>
            JSON.parse(decoder.decode(payload as Uint8Array)).uri,
          retain: 1000,
          limit: 50,
          poll: 5,
        },
        search: {
          textOf: (_uri, payload) => {
            if (broken) throw new Error("no text today");
            return decoder.decode(payload as Uint8Array);
          },
          scope: ["mutable://app/"],
          table: "t_search",
          prefixes: [],
          deadlineMs: 5_000,
        },
        follow: { prefix: "mutable://app/", batch: 7, retry: 5 },
      });
    const asking = "mutable://app/notes/{id}?search=dent";
    const plain = uris[0];

    const d = await make();
    try {
      // Asked before the sweep has begun: refused, and the plain locator
      // of the same read is answered.
      const [[, early], [, record]] = await d.node.read([asking, plain]);
      assert(isSearchRefusal(early), JSON.stringify(early));
      assertEquals(early.refused.code, "filling");
      assert(record instanceof Uint8Array);

      // The fill fails: the search says so, and is still not answered.
      for (let i = 0; d.follower.lag().lastError === null; i++) {
        assert(i < 2000, "the fill never failed");
        await new Promise((r) => setTimeout(r, 2));
      }
      const [[, failing]] = await d.node.read([asking]);
      assert(isSearchRefusal(failing), JSON.stringify(failing));
      const refused = (failing as SearchRefusal).refused;
      assertEquals(refused.code, "engine");
      assertEquals(refused.waitingOn, "the index's fill");
      assert(refused.message.includes("no text today"), refused.message);
      // A search the node could never answer still refuses the whole read.
      let threw = false;
      try {
        await d.node.read(["mutable://app/notes/{id}?search="]);
      } catch {
        threw = true;
      }
      assert(threw, "a search with no words throws while the index fills");

      // The fill goes through: answered, whole.
      broken = false;
      await d.follower.caughtUp();
      const [[, found]] = await d.node.read([asking]);
      assertEquals(found, uris);
    } finally {
      await d.stop();
    }

    // Woken again over the same database: it resumes its journal, owes no
    // sweep, and answers at once.
    const again = await make();
    try {
      const [[, found]] = await again.node.read([asking]);
      assertEquals(found, uris);
    } finally {
      await again.stop();
    }
  } finally {
    db.close();
  }
});

Deno.test("durable - long addresses: a layout maps the corpus forth and back", () => {
  const corpus = [
    "mutable://app/orgs/acme/u1/notes/42",
    "mutable://app/orgs/acme/u1/notes",
    "mutable://app/orgs/acme/u1/notesx/1",
    "mutable://app/orgs/acme/u1/notes/1/deeper",
    "mutable://app/orgsx/acme/u1/notes/1",
    "mutable://app/orgs/{org}/{account}/notes/{id}?fn=find&search=dent%20tue&limit=3",
    "mutable://app/orgs/acme/**?fn=find&format=uris&search=x",
    "mutable://app/orgs/c/{account}/notes/{id}?search=a&limit=2&cursor=mutable%3A%2F%2Fapp%2Forgs%2Fc%2Fu1%2Fnotes%2F7",
  ];
  for (const shape of LONG_SHAPES) {
    const l = long(shape);
    const size = /^p(\d+)/.exec(shape);
    if (size) {
      assertEquals(encoder.encode(l.root).byteLength, Number(size[1]));
      assertEquals(encoder.encode(l.journal).byteLength, Number(size[1]));
    }
    assertEquals(l.segment.length, shape.endsWith("seg66") ? 66 : 5);
    assert(l.template.startsWith(`${l.root}{org}/{account}/${l.segment}/`));
    for (const text of corpus) {
      const there = l.out(text);
      const params = (t: string) =>
        [...new URLSearchParams(t.split("?")[1] ?? "")].map(String);
      assertEquals(l.back(there).split("?")[0], text.split("?")[0]);
      assertEquals(params(l.back(there)), params(text));
      if (shape !== "seg66") assert(!there.startsWith("mutable://app/orgs"));
      if (shape.endsWith("seg66") && text.includes("/notes")) {
        assert(there.includes(`/${l.segment}`), there);
      }
    }
    // A cursor is a URI of the node's, mapped like one.
    const paged = l.out(corpus[7]);
    assertEquals(
      new URLSearchParams(paged.split("?")[1]).get("cursor"),
      l.out("mutable://app/orgs/c/u1/notes/7"),
    );
    assertEquals(
      l.answer(corpus[5], [
        l.out("mutable://app/orgs/acme/u1/notes/1"),
        [l.out(corpus[5]), {
          next: l.out("mutable://app/orgs/acme/u1/notes/1"),
        }],
      ]),
      [
        "mutable://app/orgs/acme/u1/notes/1",
        [corpus[5], { next: "mutable://app/orgs/acme/u1/notes/1" }],
      ],
    );
  }
});

// The checks `workerd` runs over long addresses, here over the stand-in,
// which refuses a pattern over 50 bytes as a Durable Object does: so the
// suite that runs without `workerd` fails when a statement carries one.
for (const shape of LONG_SHAPES) {
  Deno.test(`durable - long addresses (${shape}), on a stand-in that caps LIKE as a Durable Object does`, async () => {
    const db = new Database(":memory:");
    try {
      const storage = standIn(db);
      for (const kind of ["scope", "declared", "reach", "follow"] as const) {
        const report = await longFill(storage, { shape, kind });
        assertEquals(report.named, 81, `${shape} ${kind}`);
      }
      const journal = await longJournal(storage, {
        shape,
        seed: 1,
        rounds: 3,
        uris: 24,
      });
      assertEquals(journal.swept, 0);
      for (const mode of ["inline", "follow"] as const) {
        const { found } = await longSearch(storage, {
          shape,
          mode,
          seed: 1,
          prefixes: mode === "inline" ? [1, 2, 3] : [],
          searches: 40,
        });
        assert(found > 0, `${shape} ${mode} found something`);
      }
    } finally {
      db.close();
    }
  });
}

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
          refused?: string[];
        };
        assert(
          report.ok,
          `${path} ${JSON.stringify(body)}: ${report.error ?? ""}`,
        );
        // No statement the engine refuses is part of how any of this runs.
        assertEquals(report.refused, [], `${path} ${JSON.stringify(body)}`);
        return report as Record<string, unknown>;
      };
      for (const prefixes of [[], [1, 2, 3]]) {
        for (const seed of [1, 2, 3, 4, 5, 6]) {
          const { found } = await pass("/conformance/search", {
            seed,
            prefixes,
          });
          assert((found as number) > 0, `seed ${seed} found something`);
        }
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
      // A read of more searches than the engine takes in one compound
      // SELECT (5) is asked five to a statement: nothing is refused, and a
      // round is two statements for every five searches, not two for each.
      for (const prefixes of [[], [1, 2, 3]]) {
        const { reads } = await pass("/conformance/batch", {
          counts: [5, 6, 20, 40],
          prefixes,
        }) as {
          reads: {
            count: number;
            query: string;
            format: string;
            answered: number;
            refused: string[];
            meter: { rowsRead: number; statements: number };
            cost: SearchCost;
          }[];
        };
        assertEquals(reads.length, 4 * 3 * 2);
        for (const read of reads) {
          const what = `${read.count} of ${read.query}${read.format}`;
          assertEquals(read.refused, [], what);
          assertEquals(read.cost.statementsRefused, 0, what);
          assertEquals(read.answered, read.count, what);
          assertEquals(read.cost.rounds, 1, what);
          // The words' lookups (three at most here), and two statements a
          // round for every five searches.
          const sides = 2 * Math.ceil(read.count / DURABLE_COMPOUND_SELECT);
          assert(
            read.cost.statements >= sides && read.cost.statements <= sides + 4,
            `${what}: ${read.cost.statements} statements`,
          );
          assertEquals(
            read.meter.statements,
            read.cost.statements + read.cost.recordsRead,
            what,
          );
        }
      }
      // What `cost` is told of a read is what the object's meter counted
      // for it: the index's statements and their rows as the cursors say,
      // and one statement and one row of the store's per record of a page.
      for (const prefixes of [[], [1, 2, 3]]) {
        const { reads } = await pass("/conformance/cost", { prefixes }) as {
          reads: {
            plain: number;
            told: number;
            meter: {
              rowsRead: number;
              rowsWritten: number;
              statements: number;
            };
            cost: SearchCost;
          }[];
        };
        assertEquals(reads.length, 4);
        for (const { plain, told, meter, cost } of reads) {
          assertEquals(told, 1);
          assert(cost.rowsRead !== null && cost.rowsRead > 0);
          assertEquals(cost.rowsWritten, 0);
          assertEquals(meter.rowsWritten, 0);
          assertEquals(
            meter.rowsRead,
            cost.rowsRead + cost.recordsRead + plain,
          );
          assertEquals(
            meter.statements,
            cost.statements + cost.recordsRead + plain,
          );
          assertEquals(cost.threw, false);
          assertEquals(cost.refusals, {});
        }
        assertEquals(reads[0].cost.recordsRead, 0);
        assertEquals(reads[1].cost.slots.map((s) => s.rowsAnswered), [
          5,
          26,
          3,
        ]);
        assertEquals(reads[2].cost.slots, [
          { at: 1, rowsAnswered: 2, refused: null },
          { at: 2, rowsAnswered: 0, refused: null },
        ]);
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

Deno.test({
  name:
    "durable - in workerd: long addresses (prefixes of 70, 100 and 120 bytes; 66 characters after a hole)",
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
          refused?: string[];
        };
        assert(
          report.ok,
          `${path} ${JSON.stringify(body)}: ${report.error ?? ""}`,
        );
        // No statement the engine refuses is part of how any of this runs.
        assertEquals(report.refused, [], `${path} ${JSON.stringify(body)}`);
        return report as Record<string, unknown>;
      };
      // The cap these addresses meet: a pattern over 50 bytes is refused.
      // Should this change, `LIKE_PATTERN_BYTES` in `../sqlite/like.ts` is
      // what to look at.
      const cap = await rt.post("/long/cap", {}) as Record<string, unknown>;
      assertEquals(cap.like, 50);
      assertEquals(cap.glob, 50);
      assert(String(cap.refusal).includes("too complex"), String(cap.refusal));
      // And the cap a batch of searches meets: a compound SELECT holds 5
      // terms at most. A VALUES of many rows and an IN of many values are
      // not compounds, and are taken.
      assertEquals(cap.compound, DURABLE_COMPOUND_SELECT);
      assert(
        String(cap.compoundRefusal).includes("too many terms"),
        String(cap.compoundRefusal),
      );
      assertEquals(cap.values, null);
      assertEquals(cap.inList, null);

      let seed = 0;
      for (const shape of LONG_SHAPES) {
        // Fills: `backfillFts` over a template scope, a declaration's
        // fill, a listing by `backfillReach`, and the follower's own
        // sweep, each over records written before their index.
        for (const kind of ["scope", "declared", "reach", "follow"]) {
          const report = await pass("/long/fill", { shape, kind });
          assertEquals(report.named, 81);
        }
        const journal = await pass("/long/journal", {
          shape,
          seed: 1,
          rounds: 4,
          uris: 30,
        });
        assertEquals(journal.swept, 0);
        // Both index modes, with and without prefix lists.
        for (const mode of ["inline", "follow"]) {
          for (const prefixes of [[], [1, 2, 3]]) {
            const { found } = await pass("/long/search", {
              shape,
              mode,
              seed: ++seed,
              prefixes,
            });
            assert((found as number) > 0, `${shape} ${mode} found something`);
          }
        }
      }
    } finally {
      await rt.stop();
    }
  },
});
