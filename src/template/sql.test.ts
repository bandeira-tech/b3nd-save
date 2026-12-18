/// <reference lib="deno.ns" />
/**
 * The SQL translation, run on a real SQLite database in memory. Postgres
 * and Redis are run in `./engines.integration.test.ts`; MySQL is checked
 * here as text only.
 */

import { assert, assertEquals } from "@std/assert";
import { Database } from "@db/sqlite";
import { CASES, CORPUS, expected, label, NOTES, planOf } from "./_corpus.ts";
import { matcher, plan } from "./template.ts";
import { toSql } from "./sql.ts";

function database(): Database {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE outputs (uri TEXT PRIMARY KEY)");
  const insert = db.prepare("INSERT INTO outputs (uri) VALUES (?)");
  for (const uri of CORPUS) insert.run(uri);
  return db;
}

const select = (db: Database, where: string, args: string[]) =>
  (db.prepare(`SELECT uri FROM outputs WHERE ${where}`).all(...args) as {
    uri: string;
  }[]).map((row) => row.uri).sort();

Deno.test("sqlite: every query selects what the plan's regex selects", () => {
  const db = database();
  let exactCount = 0;
  for (const c of CASES) {
    const p = planOf(c);
    const q = toSql(p, "sqlite");
    const rows = select(db, q.where, q.args);
    const want = expected(p);
    if (q.exact) {
      exactCount++;
      assertEquals(rows, want, label(c));
    } else {
      // A superset, made exact by the plan's own matcher.
      const match = matcher(p);
      for (const uri of want) assert(rows.includes(uri), `${label(c)}: ${uri}`);
      assertEquals(rows.filter((uri) => match(uri) !== null), want, label(c));
    }
  }
  // Only "one segment, then any depth" cannot be said exactly in SQLite.
  assertEquals(exactCount, CASES.length - 1);
  db.close();
});

Deno.test("sqlite: the corpus is a real test (case, depth and siblings all occur)", () => {
  const got = expected(plan(NOTES, { user: "alice" }));
  assertEquals(got, [
    "mutable://app/users/alice/notes/1",
    "mutable://app/users/alice/notes/10",
    "mutable://app/users/alice/notes/2",
    "mutable://app/users/alice/notes/[1]",
    "mutable://app/users/alice/notes/a%20b",
    "mutable://app/users/alice/notes/st*r",
    "mutable://app/users/alice/notes/x%y",
    "mutable://app/users/alice/notes/x.y",
    "mutable://app/users/alice/notes/x_y",
    "mutable://app/users/alice/notes/xzy",
  ]);
});

Deno.test("sqlite: the prefix is a range the primary key seeks", () => {
  const db = database();
  const q = toSql(plan(NOTES, { user: "alice" }), "sqlite");
  const steps = db.prepare(
    `EXPLAIN QUERY PLAN SELECT uri FROM outputs WHERE ${q.where}`,
  ).all(...q.args) as { detail: string }[];
  const detail = steps.map((s) => s.detail).join(" | ");
  assert(/SEARCH .*\(uri>\? AND uri<\?\)/.test(detail), detail);
  db.close();
});

Deno.test("sqlite: a pattern over the engine's cap is left out, and the clause says so", () => {
  const db = database();
  const p = plan("mutable://app/users/{user}/notes/{id}");
  const capped = toSql(p, "sqlite", { maxPatternBytes: 4 });
  assertEquals(capped.exact, false);
  assert(!capped.where.includes("GLOB"));
  const rows = select(db, capped.where, capped.args);
  const match = matcher(p);
  assertEquals(rows.filter((uri) => match(uri) !== null), expected(p));
  // Under the cap it is exact again. Durable Object SQLite allows 50 bytes.
  assertEquals(toSql(p, "sqlite", { maxPatternBytes: 50 }).exact, true);
  db.close();
});

Deno.test("sql: the three dialects, as text", () => {
  const p = plan(NOTES, { user: "alice" });
  assertEquals(toSql(p, "sqlite"), {
    where: "uri >= ? AND uri < ? AND substr(uri, length(?) + 1) GLOB ? AND " +
      "length(substr(uri, length(?) + 1)) - " +
      "length(replace(substr(uri, length(?) + 1), '/', '')) = 0",
    args: [
      "mutable://app/users/alice/notes/",
      "mutable://app/users/alice/notes0",
      "mutable://app/users/alice/notes/",
      "?*",
      "mutable://app/users/alice/notes/",
      "mutable://app/users/alice/notes/",
    ],
    exact: true,
  });
  assertEquals(toSql(p, "postgres"), {
    where: 'uri COLLATE "C" >= $1 AND uri COLLATE "C" < $2 AND uri ~ $3',
    args: [
      "mutable://app/users/alice/notes/",
      "mutable://app/users/alice/notes0",
      "^mutable://app/users/alice/notes/([^/]+)$",
    ],
    exact: true,
  });
  assertEquals(toSql(p, "mysql"), {
    where: "uri >= ? AND uri < ? AND REGEXP_LIKE(uri, ?, 'cn')",
    args: [
      "mutable://app/users/alice/notes/",
      "mutable://app/users/alice/notes0",
      // "\z", not "$": in MySQL's regex a "$" also matches before a final
      // line break. Seen on MySQL 8.4.
      "^mutable://app/users/alice/notes/([^/]+)\\z",
    ],
    exact: true,
  });
});

Deno.test("sqlite: with nothing to say in SQL the clause is still a clause", () => {
  // No prefix, a {+var} that is not the whole tail, and a pattern over the
  // cap: every part drops out. Found by an independent review.
  const db = database();
  const p = plan("{+path}/notes/1");
  const q = toSql(p, "sqlite", { maxPatternBytes: 4 });
  assertEquals(q, { where: "1 = 1", args: [], exact: false });
  const match = matcher(p);
  assertEquals(
    select(db, q.where, q.args).filter((uri) => match(uri) !== null),
    expected(p),
  );
  assertEquals(expected(p).length > 5, true);
  db.close();
});

Deno.test("sql: one URI is an equality, and everything under a prefix is a range alone", () => {
  assertEquals(toSql(plan(NOTES, { user: "a", id: "1" }), "mysql"), {
    where: "uri = ?",
    args: ["mutable://app/users/a/notes/1"],
    exact: true,
  });
  assertEquals(
    toSql(plan("mutable://app/users/{user}/{+rest}", { user: "a" }), "sqlite"),
    {
      where: "uri > ? AND uri < ?",
      args: ["mutable://app/users/a/", "mutable://app/users/a0"],
      exact: true,
    },
  );
});
