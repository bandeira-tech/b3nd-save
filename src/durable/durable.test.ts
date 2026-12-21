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

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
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
import { standIn } from "../../tests/helpers/durable-storage.ts";
import { startWorkerd } from "../../tests/durable/workerd.ts";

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
      index: "follow",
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
        ["cost"],
        ["table"],
        ["index"],
        ["journal"],
        ["follow"],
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
    // How the index is kept is a choice with no default, and each choice
    // says what goes with it: a journal and a follower, or neither.
    const choice = async (
      change: Record<string, unknown>,
      message: string,
    ) => {
      const options = { ...full(), ...change } as unknown as Parameters<
        typeof durableSearchNode
      >[0];
      let said = "";
      try {
        await durableSearchNode(options);
      } catch (e) {
        said = (e as Error).message;
      }
      assert(said.includes(message), `${JSON.stringify(change)}: ${said}`);
    };
    await choice({ index: "both" }, 'index is "inline"');
    await choice({ index: "inline" }, "journal must be null");
    await choice({ index: "inline", journal: null }, "follow must be null");
    await choice({ journal: null }, "journal and follow are required");
    await choice({ follow: null }, "journal and follow are required");
  } finally {
    db.close();
  }
});

Deno.test("durable - index inline: written in the write's own transaction, found by the next read, nothing following", async () => {
  const db = new Database(":memory:");
  try {
    const storage = standIn(db);
    const told: SearchCost[] = [];
    const d = await durableSearchNode({
      storage,
      meter: null,
      cost: (cost) => told.push(cost),
      table: "t",
      index: "inline",
      journal: null,
      follow: null,
      search: {
        textOf: (_uri, payload) => decoder.decode(payload as Uint8Array),
        timeOf: null,
        scope: ["mutable://app/"],
        table: "t_search",
        prefixes: [],
        deadlineMs: 5_000,
      },
    });
    assertEquals(d.follower, null);
    const asking = "mutable://app/notes/{id}?search=dent";
    // Found by the read right after the write, and gone by the one right
    // after the delete: there is nothing to wait for.
    await d.node.receive([
      ["mutable://app/notes/1", encoder.encode("dentist on tuesday")],
      ["mutable://app/notes/2", encoder.encode("groceries")],
    ]);
    assertEquals((await d.node.read([asking]))[0][1], [
      "mutable://app/notes/1",
    ]);
    assertEquals(told.length, 1);
    assertEquals(told[0].statementsRefused, 0);
    await d.node.receive([
      ["mutable://app/notes/2", encoder.encode("dental floss")],
      ["mutable://app/notes/1", null],
    ]);
    assertEquals((await d.node.read([asking]))[0][1], [
      "mutable://app/notes/2",
    ]);
    // No journal was made, and no follower's position.
    const tables = (db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`,
    ).all() as { name: string }[]).map((row) => row.name);
    assert(tables.includes("t_search_docs"));
    assert(!tables.includes("t_search_follow"), tables.join(", "));
    assertEquals(
      (db.prepare(`SELECT count(*) AS n FROM "t_bytes_data"`).get() as {
        n: number;
      }).n,
      1,
    );
    // Observe is the writer's own: it sees what is written through it.
    const stop = new AbortController();
    const seen = d.node.observe(["mutable://app/**"], stop.signal)
      [Symbol.asyncIterator]();
    const next = seen.next();
    await d.node.receive([
      ["mutable://app/notes/3", encoder.encode("dentures")],
    ]);
    assertEquals([...(await next).value], ["mutable://app/notes/3"]);
    stop.abort();
    await seen.return?.();
    await d.stop();
  } finally {
    db.close();
  }
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();

Deno.test("durable - a node given a timeOf refuses an index made without times when it is built, and says what to drop", async () => {
  for (const mode of ["inline", "follow"] as const) {
    const db = new Database(":memory:");
    try {
      const storage = standIn(db);
      const following = mode === "follow";
      const options = (
        timeOf: ((uri: string) => number) | null,
      ): Parameters<typeof durableSearchNode>[0] => ({
        storage,
        meter: null,
        cost: null,
        table: "t",
        index: mode,
        journal: following
          ? {
            journals: [{
              scope: "mutable://app/",
              prefix: "mutable://ops/journal/app/",
            }],
            entry: (change) => ({
              payload: encoder.encode(JSON.stringify({ uri: change.uri })),
            }),
            changeOf: ([, payload]) =>
              JSON.parse(decoder.decode(payload as Uint8Array)).uri,
            retain: 1000,
            limit: 50,
            poll: 5,
          }
          : null,
        search: {
          textOf: (_uri, payload) => decoder.decode(payload as Uint8Array),
          timeOf,
          scope: ["mutable://app/"],
          table: "t_search",
          prefixes: [],
          deadlineMs: 5_000,
        },
        follow: following
          ? { prefix: "mutable://app/", batch: 20, retry: 20 }
          : null,
      });
      const records: [string, Uint8Array][] = [1, 3, 2].map((i) => [
        `mutable://app/n/${i}`,
        encoder.encode("old note"),
      ]);
      const recent = "mutable://app/n/{id}?search=old&x-order=recent";

      // Built with no time: the index keeps none, and recent is refused,
      // as it always was.
      const before = await durableSearchNode(options(null));
      await before.node.receive(records);
      await before.follower?.caughtUp();
      await assertRejects(
        () => before.node.read([recent]),
        Error,
        "recent needs the protocol's timeOf",
      );
      await before.stop();

      // Given a time over that index: the two disagree, and the node is
      // not built.
      const timeOf = (uri: string) => Number(uri.slice(uri.length - 1));
      const said = await assertRejects(
        () => durableSearchNode(options(timeOf)),
        Error,
        "was made without times",
      );
      const tables = ["docs", "fts", "vocab", "layout"].map((name) =>
        `t_search_${name}`
      );
      for (const table of [...tables, "t_search_follow"]) {
        assert(said.message.includes(`"${table}"`), said.message);
      }
      assert(said.message.includes("search.timeOf: null"), said.message);

      // Dropped as it says: the node makes the index anew, with times.
      // Behind a follower it is filled from the records; inline, the
      // records are written again here.
      for (const table of tables) db.exec(`DROP TABLE "${table}"`);
      if (following) db.exec(`DROP TABLE "t_search_follow"`);
      const after = await durableSearchNode(options(timeOf));
      try {
        if (!following) await after.node.receive(records);
        await after.follower?.caughtUp();
        assertEquals((await after.node.read([recent]))[0][1], [
          "mutable://app/n/3",
          "mutable://app/n/2",
          "mutable://app/n/1",
        ]);
      } finally {
        await after.stop();
      }
    } finally {
      db.close();
    }
  }
});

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
        index: "follow",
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
          timeOf: null,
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
      for (let i = 0; d.follower!.lag().lastError === null; i++) {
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
      await d.follower!.caughtUp();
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
      // The slowest request here is a conformance run of a few seconds;
      // on a loaded machine it has taken over a minute.
      requestMs: 300_000,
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
      // Both ways of keeping the index: behind the follower each read
      // waits for it; inline, a write is found by the next read.
      for (const mode of ["follow", "inline"]) {
        // With the check's timeOf: x-order=recent is answered, from an
        // index that keeps times.
        for (const prefixes of [[], [1, 2, 3]]) {
          for (const seed of [1, 2, 3, 4, 5, 6]) {
            const { found } = await pass("/conformance/search", {
              seed,
              prefixes,
              mode,
              times: true,
            });
            assert((found as number) > 0, `${mode} seed ${seed} found`);
          }
        }
        // With none: the index keeps no time, and recent is refused.
        for (const seed of [1, 2]) {
          const { found } = await pass("/conformance/search", {
            seed,
            prefixes: [],
            mode,
            times: false,
          });
          assert((found as number) > 0, `${mode} seed ${seed} found`);
        }
      }
      // An inline index mounted on an operator's own node, over an executor
      // of their own whose transaction is `transactionSync` and no more:
      // the node's checks, a fill, and search conformance.
      const mounted = await pass("/conformance/mount", { check: "node" });
      // A batch here is a record and the two rows the operator's wrapper
      // adds (a position, three rows; its head rewritten, one).
      assertEquals(mounted.rowsWritten, {
        create: 6 + 4,
        rewrite: 4 + 4,
        tombstone: 3 + 4,
        remove: 3,
      });
      await pass("/conformance/mount", { check: "fill" });
      for (const prefixes of [[], [1, 2, 3]]) {
        for (const seed of [1, 2, 3]) {
          const { found } = await pass("/conformance/mount", {
            check: "conformance",
            seed,
            prefixes,
          });
          assert((found as number) > 0, `mounted, seed ${seed} found`);
        }
      }
      // What this engine does with a transaction inside one: it takes it,
      // and a throw of the outer one takes the inner one's writes back.
      assertEquals(await rt.post("/conformance/nested", {}), {
        inner: "allowed",
        left: 0,
      });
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
      // In both ways of keeping the index, and for every order: the last
      // two reads ask x-order=recent, whose statements are counted as any
      // other's are.
      for (
        const [mode, prefixes] of [
          ["follow", []],
          ["follow", [1, 2, 3]],
          ["inline", []],
          ["inline", [1, 2, 3]],
        ] as const
      ) {
        const { reads } = await pass("/conformance/cost", {
          prefixes,
          mode,
        }) as {
          reads: {
            answered: (string[] | null)[];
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
        assertEquals(reads.length, 6);
        for (const { plain, told, meter, cost } of reads) {
          assertEquals(told, 1);
          assertEquals(cost.statementsRefused, 0);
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
        // x-order=recent, as the check's timeOf says: latest first, the
        // records with no time (every fifth) last, in URI order.
        const latest = (folder: string, keep: (i: number) => boolean) =>
          Array.from({ length: 40 }, (_, i) => i).filter(keep)
            .sort((a, b) => {
              const timed = (i: number) => i % 5 !== 4;
              if (timed(a) !== timed(b)) return timed(a) ? -1 : 1;
              return timed(a) ? b - a : a - b;
            })
            .map((i) =>
              `mutable://app/cost/${folder}/${String(i).padStart(2, "0")}`
            );
        assertEquals(reads[4].answered, [
          latest("a", () => true).slice(0, 5),
          latest("b", (i) => i % 3 === 0).slice(0, 5),
        ]);
        assertEquals(reads[4].cost.slots.map((s) => s.rowsAnswered), [5, 5]);
        assertEquals(reads[5].answered, [latest("c", (i) => i % 3 !== 0)]);
        assertEquals(reads[5].cost.slots.map((s) => s.rowsAnswered), [26]);
        // Each round of a recent search is counted. The word every record
        // holds is done by the walk in its first round (6 candidates asked,
        // 18 records walked: the six latest times, three folders each).
        // The rarer one finds two of its six there, and is done by the
        // engine in the round after.
        assertEquals(reads[4].cost.rounds, 3, `${mode} recent, limit 5`);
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
      // The slowest request here is a conformance run of a few seconds;
      // on a loaded machine it has taken over a minute.
      requestMs: 300_000,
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
