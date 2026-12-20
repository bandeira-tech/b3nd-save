/// <reference lib="deno.ns" />

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { type BindValue, Database } from "@db/sqlite";
import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../clients/mod.ts";
import { BYTES_ENTITY } from "../entity.ts";
import { MemoryStore } from "../memory/mod.ts";
import { SqliteStore } from "../sqlite/store.ts";
import type { SqliteExecutor } from "../sqlite/mod.ts";
import { interpret } from "./declaration.ts";
import type { FollowBackfillResult } from "./follow.ts";
import { compareUris } from "./locator.ts";
import { backfillReach, coversReach, type Reach, scopeReach } from "./reach.ts";

Deno.test("reach - a template is read from its literal prefix through its glob", () => {
  assertEquals(
    coversReach(["mutable://app/orgs/{org}/{space}/notes/{id}"]),
    [{ prefix: "mutable://app/orgs/", glob: "*/*/notes/**" }],
  );
  // App first: a prefix each, nothing else to narrow.
  assertEquals(
    coversReach([
      "mutable://app/notes/{org}/{id}",
      "mutable://app/events/{org}/{id}",
    ]),
    [
      { prefix: "mutable://app/events/", glob: "*/**" },
      { prefix: "mutable://app/notes/", glob: "*/**" },
    ],
  );
  // A hole inside a segment, a `{+var}`, a template with no hole.
  assertEquals(coversReach(["mutable://app/n/x{id}.json"]), [
    { prefix: "mutable://app/n/", glob: "**" },
  ]);
  assertEquals(coversReach(["mutable://app/{+path}/meta"]), [
    { prefix: "mutable://app/", glob: "**/meta" },
  ]);
  assertEquals(coversReach(["mutable://app/one/record"]), [
    { prefix: "mutable://app/one/", glob: "**" },
  ]);
  // Two templates under one prefix, or one prefix inside another: the
  // outer prefix whole.
  assertEquals(
    coversReach([
      "mutable://app/orgs/{org}/notes/{id}",
      "mutable://app/orgs/{org}/events/{id}",
    ]),
    [{ prefix: "mutable://app/orgs/", glob: "**" }],
  );
  assertEquals(
    coversReach([
      "mutable://app/orgs/{org}/notes/{id}",
      "mutable://app/orgs/acme/{account}/events/{id}",
    ]),
    [{ prefix: "mutable://app/orgs/", glob: "**" }],
  );
  // An FTS5 scope: everything below what each entry names.
  assertEquals(
    scopeReach([
      "mutable://app/orgs/{org}/{account}/notes/",
      "mutable://app/b",
    ]),
    [
      { prefix: "mutable://app/b", glob: "**" },
      { prefix: "mutable://app/orgs/", glob: "*/*/notes/**" },
    ],
  );
  assertThrows(() => coversReach([]));
  assertThrows(() => scopeReach(["mutable://app/*/"]));
});

/** A backfill that lists a reach a page of `page` at a time. */
function lister(store: ProtocolInterfaceNode, page: number, seen: string[]) {
  return async (
    reach: Reach,
    run: { from?: string; budget?: number },
  ): Promise<FollowBackfillResult> => {
    let after = run.from ?? null;
    let records = 0;
    const budget = run.budget ?? Infinity;
    for (;;) {
      if (records >= budget) return { mark: after, records };
      const params = new URLSearchParams({ fn: "find", limit: String(page) });
      if (after !== null) params.set("cursor", after);
      const [[, answer]] = await store.read([
        `${reach.prefix}${reach.glob}?${params}`,
      ]);
      const rows = (answer as unknown[]).slice(0, -1) as Output[];
      const slot = (answer as unknown[])[rows.length] as [
        string,
        { next: string | null },
      ];
      for (const [uri] of rows) seen.push(uri);
      records += rows.length;
      if (rows.length > 0) after = rows[rows.length - 1][0];
      if (rows.length === 0 || slot[1].next === null) {
        return { mark: null, records };
      }
    }
  };
}

function sqliteExecutor(db: Database): SqliteExecutor {
  const executor: SqliteExecutor = {
    query(sql, args) {
      const rows = db.prepare(sql).all(...((args ?? []) as BindValue[]));
      return { rows: rows as Record<string, unknown>[] };
    },
    transaction(fn) {
      db.exec("BEGIN");
      try {
        const out = fn(executor);
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  return executor;
}

Deno.test("reach - a fill over a declaration's reach lists every record it covers, in budgeted runs", async () => {
  const db = new Database(":memory:");
  try {
    const sqlite = new SqliteStore("t", sqliteExecutor(db));
    await sqlite.provisionEntity(sqlite.entitySupport(BYTES_ENTITY));
    const memory = new MemoryStore();
    await memory.provisionEntity(memory.entitySupport(BYTES_ENTITY));
    const records: Output<Uint8Array>[] = [];
    let n = 3;
    const random = () => (n = (n * 1103515245 + 12345) >>> 0) / 4294967296;
    const apps = ["notes", "events", "tasks"];
    for (let i = 0; i < 400; i++) {
      const app = apps[Math.floor(random() * apps.length)];
      const base = `mutable://app/orgs/o${Math.floor(random() * 4)}/s${
        Math.floor(random() * 3)
      }/${app}/${i}`;
      records.push([base, new Uint8Array([1])]);
      if (random() < 0.2) records.push([`${base}/status`, new Uint8Array([2])]);
    }
    records.push(["mutable://app/other/notes/1", new Uint8Array([3])]);
    records.push(["mutable://app/orgs/notes/1", new Uint8Array([4])]);
    const d = interpret({
      name: "t.notes",
      version: 1,
      covers: [
        "mutable://app/orgs/{org}/{space}/notes/{id}",
        "mutable://app/other/notes/{id}",
      ],
      except: [],
      text: [""],
    }, { decoders: {} });
    const covered = records.map(([uri]) => uri).filter(d.covers).sort(
      compareUris,
    );
    for (
      const store of [
        new SaveClient(mapToBytes, BYTES_ENTITY, sqlite),
        new SaveClient(mapToBytes, BYTES_ENTITY, memory),
      ]
    ) {
      await store.receive(records);
      const reaches = coversReach(d.declaration.covers);
      assertEquals(reaches.length, 2);
      const seen: string[] = [];
      let mark: string | null = null;
      let runs = 0;
      let listed = 0;
      do {
        const result: FollowBackfillResult = await backfillReach(
          reaches,
          { from: mark ?? undefined, budget: 7 },
          lister(store, 3, seen),
        );
        mark = result.mark;
        listed += result.records;
        if (++runs > 500) throw new Error("does not finish");
      } while (mark !== null);
      // Every covered record, once, in order; of the rest, only what the
      // glob lets through (a status below a note), none of another app's.
      assertEquals(seen.filter(d.covers), covered);
      assertEquals(new Set(seen).size, seen.length);
      assertEquals(
        seen.filter((uri) => !d.covers(uri)).every((uri) =>
          /\/notes\/\d+\/status$/.test(uri)
        ),
        true,
      );
      assertEquals(listed, seen.length);
      assertEquals(runs > 5, true);
    }
  } finally {
    db.close();
  }
});

Deno.test("reach - backfillReach refuses reaches it cannot walk as one", async () => {
  const none = () => Promise.resolve({ mark: null, records: 0 });
  await assertRejects(() => backfillReach([], {}, none));
  await assertRejects(() =>
    backfillReach([{ prefix: "mutable://a/*/", glob: "**" }], {}, none)
  );
  await assertRejects(() =>
    backfillReach(
      [
        { prefix: "mutable://a/", glob: "**" },
        { prefix: "mutable://a/b/", glob: "**" },
      ],
      {},
      none,
    )
  );
  // Finished reaches before the mark are skipped; a mark between two
  // reaches starts the second at its head.
  const asked: string[] = [];
  const one = (r: Reach, run: { from?: string }) => {
    asked.push(`${r.prefix} ${run.from ?? "head"}`);
    return Promise.resolve({ mark: null, records: 1 });
  };
  const reaches = [
    { prefix: "mutable://a/", glob: "**" },
    { prefix: "mutable://b/", glob: "**" },
  ];
  assertEquals(await backfillReach(reaches, { budget: 1 }, one), {
    mark: "mutable://a0",
    records: 1,
    removed: 0,
  });
  assertEquals(
    await backfillReach(reaches, { from: "mutable://a0", budget: 1 }, one),
    { mark: null, records: 1, removed: 0 },
  );
  assertEquals(asked, ["mutable://a/ head", "mutable://b/ head"]);
});
