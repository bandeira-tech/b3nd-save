/**
 * A listing walks only its own part of the table.
 *
 * `SqliteStore` puts a range on the primary key beside the exact prefix
 * test (see `./range.ts`). These tests hold three things: the range
 * reaches the index, it selects exactly what the unbounded walk selects,
 * and a database that does not order text by code point is recognised
 * and walked the old way.
 *
 * A real in-memory `@db/sqlite` database throughout.
 */

/// <reference lib="deno.ns" />

import { assert, assertEquals } from "@std/assert";
import { type BindValue, Database } from "@db/sqlite";
import { SqliteStore } from "./store.ts";
import type { SqliteExecutor, SqliteExecutorResult } from "./mod.ts";

const schema = { name: "things", fields: [{ name: "name", type: ["string"] }] };

interface Seen {
  sql: string;
  args: unknown[];
}

/** An executor on `db` that remembers every query it ran. */
function executorOn(db: Database, seen: Seen[] = []): SqliteExecutor {
  const executor: SqliteExecutor = {
    query(sql: string, args?: unknown[]): SqliteExecutorResult {
      seen.push({ sql, args: args ?? [] });
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(sql)) {
        const rows = stmt.all(...((args ?? []) as BindValue[])) as Record<
          string,
          unknown
        >[];
        return { rows, rowCount: rows.length };
      }
      stmt.run(...((args ?? []) as BindValue[]));
      return { rows: [], rowCount: db.changes };
    },
    transaction<T>(fn: (tx: SqliteExecutor) => T): T {
      db.exec("BEGIN");
      try {
        const result = fn(executor);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return executor;
}

/** The same executor, answering "no" when asked how the database orders text. */
function unbounded(executor: SqliteExecutor): SqliteExecutor {
  return {
    ...executor,
    query(sql: string, args?: unknown[]): SqliteExecutorResult {
      if (/char\(255\) < char\(256\)/.test(sql)) {
        return { rows: [{ n: 0 }], rowCount: 1 };
      }
      return executor.query(sql, args);
    },
  };
}

const listings = (seen: Seen[]) =>
  seen.filter((q) => /^\s*SELECT (uri|COUNT)/i.test(q.sql));

/**
 * A listing with a `limit` ends in a marker, `[locator, { next }]`, that
 * says where the page after it starts. These split the two apart.
 */
type Page = Array<string | [string, { next: string | null }]>;
const urisOf = (page: Page) =>
  page.filter((entry): entry is string => typeof entry === "string");
const nextOf = (page: Page) =>
  page.find((entry): entry is [string, { next: string | null }] =>
    typeof entry !== "string"
  )?.[1].next ?? null;

async function seeded(uris: string[], db = new Database(":memory:")) {
  const seen: Seen[] = [];
  const executor = executorOn(db, seen);
  const store = new SqliteStore("t", executor);
  const meta = store.entitySupport(schema);
  await store.provisionEntity(meta);
  for (let i = 0; i < uris.length; i += 200) {
    const results = await store.write(
      meta,
      uris.slice(i, i + 200).map((uri) => ({ uri, record: { name: "n" } })),
    );
    assert(results.every((r) => r.success), "seed write failed");
  }
  seen.length = 0;
  return { db, seen, executor, store, meta };
}

// ── the range reaches the index ─────────────────────────────────────

Deno.test("bounded walk — a listing is bounded on both sides, on the primary key", async () => {
  const uris: string[] = [];
  for (const region of ["a", "b", "c"]) {
    for (let i = 0; i < 40; i++) {
      uris.push(`x://r/${region}/${String(i).padStart(3, "0")}`);
    }
  }
  const { db, seen, store, meta } = await seeded(uris);
  try {
    const [[, found]] = await store.read<string[]>(meta, [
      "x://r/b/?fn=ls&format=uris",
    ]);
    assertEquals(found.length, 40);
    const [query] = listings(seen);
    assert(/uri >= \? AND uri < \?/.test(query.sql), query.sql);
    assertEquals(query.args.slice(0, 2), ["x://r/b/", "x://r/b0"]);

    const plan = db.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(
      ...(query.args as BindValue[]),
    ) as { detail: string }[];
    const detail = plan.map((row) => row.detail).join(" | ");
    assert(
      /SEARCH/.test(detail) && /uri>\? AND uri<\?/.test(detail),
      `the range did not reach the index: ${detail}`,
    );
  } finally {
    db.close();
  }
});

Deno.test("bounded walk — a count and a deep listing are bounded the same way", async () => {
  const { db, seen, store, meta } = await seeded([
    "x://r/a/1",
    "x://r/b/1",
    "x://r/b/2/3",
    "x://r/c/1",
  ]);
  try {
    const [[, n]] = await store.read<number>(meta, ["x://r/b/?fn=count"]);
    const [[, deep]] = await store.read<string[]>(meta, [
      "x://r/b/?fn=find&format=uris",
    ]);
    assertEquals(n, 1);
    assertEquals([...deep].sort(), ["x://r/b/1", "x://r/b/2/3"]);
    for (const query of listings(seen)) {
      assert(/uri >= \? AND uri < \?/.test(query.sql), query.sql);
      assertEquals(query.args.slice(0, 2), ["x://r/b/", "x://r/b0"]);
    }
    assertEquals(listings(seen).length, 2);
  } finally {
    db.close();
  }
});

Deno.test("bounded walk — a cursor replaces a bound instead of standing beside it", async () => {
  const uris = Array.from(
    { length: 30 },
    (_, i) => `x://r/b/${String(i).padStart(3, "0")}`,
  );
  const { db, seen, store, meta } = await seeded([
    "x://r/a/zzz",
    ...uris,
    "x://r/c/000",
  ]);
  try {
    const up = "x://r/b/?fn=ls&format=uris&sortBy=uri&limit=5&cursor=" +
      encodeURIComponent("x://r/b/009");
    const [[, page]] = await store.read<Page>(meta, [up]);
    assertEquals(urisOf(page), [
      "x://r/b/010",
      "x://r/b/011",
      "x://r/b/012",
      "x://r/b/013",
      "x://r/b/014",
    ]);
    assertEquals(nextOf(page), "x://r/b/014");
    const [asc] = listings(seen);
    assertEquals(
      (asc.sql.match(/uri (>=|>|<) \?/g) ?? []).join(" , "),
      "uri > ? , uri < ?",
    );
    assertEquals(asc.args.slice(0, 2), ["x://r/b/009", "x://r/b0"]);

    seen.length = 0;
    const down =
      "x://r/b/?fn=ls&format=uris&sortBy=uri&sortOrder=desc&limit=3&cursor=" +
      encodeURIComponent("x://r/b/009");
    const [[, back]] = await store.read<Page>(meta, [down]);
    assertEquals(urisOf(back), ["x://r/b/008", "x://r/b/007", "x://r/b/006"]);
    const [desc] = listings(seen);
    assertEquals(
      (desc.sql.match(/uri (>=|>|<) \?/g) ?? []).join(" , "),
      "uri >= ? , uri < ?",
    );
    assertEquals(desc.args.slice(0, 2), ["x://r/b/", "x://r/b/009"]);
  } finally {
    db.close();
  }
});

Deno.test("bounded walk — a whole region pages through with no row read twice or missed", async () => {
  const uris = Array.from(
    { length: 53 },
    (_, i) => `x://r/b/${String(i).padStart(3, "0")}`,
  );
  const { db, store, meta } = await seeded([
    "x://r/a/9",
    ...uris,
    "x://r/b0",
    "x://r/c/0",
  ]);
  try {
    const walked: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const locator = "x://r/b/?fn=ls&format=uris&sortBy=uri&limit=7" +
        (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
      const [[, page]] = await store.read<Page>(meta, [locator]);
      walked.push(...urisOf(page));
      cursor = nextOf(page);
    } while (cursor !== null && ++pages < 20);
    assertEquals(walked, uris);
    assertEquals(pages, 7, "53 rows, 7 to a page: the eighth page is the last");
  } finally {
    db.close();
  }
});

Deno.test("bounded walk — the literal start of a pattern narrows the range; a letter does not", async () => {
  const { db, seen, store, meta } = await seeded([
    "x://log/2025-12-31",
    "x://log/2026-01-01",
    "x://log/2026-01-02",
    "x://log/2027-01-01",
    "x://log/Note-1",
    "x://log/note-1",
  ]);
  try {
    const [[, year]] = await store.read<string[]>(meta, [
      "x://log/?fn=ls&format=uris&pattern=2026-*",
    ]);
    assertEquals([...year].sort(), [
      "x://log/2026-01-01",
      "x://log/2026-01-02",
    ]);
    assertEquals(listings(seen)[0].args.slice(0, 2), [
      "x://log/2026-",
      "x://log/2026.",
    ]);

    // LIKE folds ASCII case, so a pattern that starts with a letter must
    // keep the whole prefix as its range or it would lose `Note-1`.
    seen.length = 0;
    const [[, notes]] = await store.read<string[]>(meta, [
      "x://log/?fn=ls&format=uris&pattern=note-*",
    ]);
    assertEquals([...notes].sort(), ["x://log/Note-1", "x://log/note-1"]);
    assertEquals(listings(seen)[0].args.slice(0, 2), ["x://log/", "x://log0"]);
  } finally {
    db.close();
  }
});

// ── it selects what the unbounded walk selects ──────────────────────

/** A small deterministic generator, so a failure can be run again. */
function rng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(items: readonly T[]): T =>
      items[Math.floor(next() * items.length)],
  };
}

// Letters in both cases, digits, punctuation LIKE treats specially, and
// the code points where UTF-8 order and UTF-16 order part ways.
const ALPHABET = [
  "a",
  "A",
  "b",
  "B",
  "0",
  "1",
  "9",
  "-",
  ".",
  "_",
  "%",
  "é",
  "ÿ",
  "Ā",
  "\ud7ff",
  "\ue000",
  "\uffff",
  "\u{10000}",
  "😀",
  "\u{10ffff}",
] as const;

Deno.test("bounded walk — answers what the unbounded walk answers, over random listings", async () => {
  const random = rng(20261219);
  const segment = () =>
    Array.from({ length: 1 + random.int(3) }, () => random.pick(ALPHABET)).join(
      "",
    );
  const uriSet = new Set<string>();
  while (uriSet.size < 600) {
    uriSet.add(
      "x://f/" + Array.from({ length: 1 + random.int(4) }, segment).join("/"),
    );
  }
  const uris = [...uriSet];
  const { db, executor, store, meta } = await seeded(uris);
  const plain = new SqliteStore("t", unbounded(executor));
  try {
    const glob = () => {
      const parts = Array.from(
        { length: 1 + random.int(4) },
        () => random.pick([...ALPHABET, "*", "*", "?", "/"]),
      );
      return parts.join("");
    };
    let compared = 0;
    let bounded = 0;
    for (let i = 0; i < 1500; i++) {
      const base = random.pick(uris);
      // A prefix that exists, cut at a random character or at a slash.
      const points = Array.from(base);
      const cut = 6 + random.int(points.length - 5);
      let prefix = points.slice(0, cut).join("");
      if (random.next() < 0.6) {
        prefix = prefix.slice(0, prefix.lastIndexOf("/") + 1);
      }
      const fn = random.pick(["ls", "ls", "find", "count"]);
      const query = [`fn=${fn}`];
      if (fn !== "count") query.push("format=uris");
      if (fn !== "find" && random.next() < 0.5) {
        query.push("pattern=" + encodeURIComponent(glob()));
      }
      const sorted = fn !== "count" && random.next() < 0.6;
      const desc = random.next() < 0.4;
      if (sorted) query.push("sortBy=uri");
      if (desc) query.push("sortOrder=desc");
      if (random.next() < 0.5) {
        query.push(
          "cursor=" +
            encodeURIComponent(
              random.next() < 0.7 ? random.pick(uris) : prefix + segment(),
            ),
        );
      }
      if (sorted && random.next() < 0.5) {
        query.push(`limit=${1 + random.int(9)}`);
      }
      const locator = `${prefix}?${query.join("&")}`;

      let want: unknown, got: unknown, refused = false;
      try {
        [[, want]] = await plain.read<unknown>(meta, [locator]);
      } catch {
        refused = true;
      }
      try {
        [[, got]] = await store.read<unknown>(meta, [locator]);
        assert(!refused, `only the bounded walk answered ${locator}`);
      } catch (error) {
        if (!refused) throw error;
        continue;
      }
      if (Array.isArray(want) && !sorted) {
        want = [...(want as string[])].sort();
        got = [...(got as string[])].sort();
      }
      assertEquals(got, want, locator);
      compared++;
      if (
        (typeof want === "number" && want > 0) ||
        (Array.isArray(want) && want.length > 0)
      ) bounded++;
    }
    assert(compared > 1200, `only ${compared} listings were compared`);
    assert(bounded > 300, `only ${bounded} listings had anything in them`);
  } finally {
    db.close();
  }
});

// ── a database that orders text another way ─────────────────────────

Deno.test("bounded walk — a UTF-16 database is recognised and walked without the range", async () => {
  const db = new Database(":memory:");
  db.exec(`PRAGMA encoding = "UTF-16le"`);
  const uris = [
    "x://r/a/1",
    "x://r/ÿ/1",
    "x://r/ÿ/Ā",
    "x://r/ÿ/\ue000",
    "x://r/ÿ/\u{10000}",
    "x://r/ÿ/2/deep",
    "x://r/Ā/1",
  ];
  const { seen, store, meta } = await seeded(uris, db);
  try {
    const [{ encoding }] = db.prepare("PRAGMA encoding").all() as {
      encoding: string;
    }[];
    assertEquals(encoding, "UTF-16le");

    const under = uris.filter((uri) => uri.startsWith("x://r/ÿ/"));
    const [[, deep]] = await store.read<string[]>(meta, [
      "x://r/ÿ/?fn=find&format=uris",
    ]);
    assertEquals([...deep].sort(), [...under].sort());
    const [[, n]] = await store.read<number>(meta, ["x://r/ÿ/?fn=count"]);
    assertEquals(
      n,
      under.filter((uri) => !uri.slice("x://r/ÿ/".length).includes("/")).length,
    );
    for (const query of listings(seen)) {
      assert(
        !/uri < \?/.test(query.sql),
        `a UTF-16 database was given an upper bound: ${query.sql}`,
      );
      assert(/uri >= \?/.test(query.sql));
    }
    assertEquals(
      seen.filter((q) => /char\(255\)/.test(q.sql)).length,
      1,
      "the database is asked once",
    );
  } finally {
    db.close();
  }
});

Deno.test("bounded walk — the range would have lost rows in that database", () => {
  // Why the store asks first: under UTF-16LE byte order `ÿ…` does not sort
  // below the bound a UTF-8 database would use for it.
  const db = new Database(":memory:");
  db.exec(`PRAGMA encoding = "UTF-16le"`);
  db.exec(`CREATE TABLE t (uri TEXT PRIMARY KEY)`);
  db.prepare(`INSERT INTO t VALUES (?)`).run("x/ÿ1");
  const rows = db.prepare(`SELECT uri FROM t WHERE uri >= ? AND uri < ?`).all(
    "x/ÿ",
    "x/Ā",
  );
  assertEquals(rows.length, 0);
  const all = db.prepare(
    `SELECT uri FROM t WHERE substr(uri, 1, length(?)) = ?`,
  ).all("x/ÿ", "x/ÿ");
  assertEquals(all.length, 1);
  db.close();
});

Deno.test("bounded walk — a database that will not say is walked without the range", async () => {
  const db = new Database(":memory:");
  const seen: Seen[] = [];
  const inner = executorOn(db, seen);
  const silent: SqliteExecutor = {
    ...inner,
    query(sql: string, args?: unknown[]) {
      if (/char\(255\)/.test(sql)) throw new Error("not permitted");
      return inner.query(sql, args);
    },
  };
  const store = new SqliteStore("t", silent);
  const meta = store.entitySupport(schema);
  await store.provisionEntity(meta);
  await store.write(meta, [{ uri: "x://r/b/1", record: { name: "n" } }, {
    uri: "x://r/c/1",
    record: { name: "n" },
  }]);
  seen.length = 0;
  try {
    const [[, found]] = await store.read<string[]>(meta, [
      "x://r/b/?fn=ls&format=uris",
    ]);
    assertEquals(found, ["x://r/b/1"]);
    assert(!/uri < \?/.test(listings(seen)[0].sql));
  } finally {
    db.close();
  }
});
