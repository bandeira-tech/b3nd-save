/**
 * A pattern too long for the engine's `LIKE` cap is never sent as one,
 * and the listing answers what the `LIKE` would have.
 *
 * Durable Object SQLite refuses a `LIKE` or `GLOB` pattern over 50 bytes.
 * `capped` below refuses the same way, so these tests fail the way a
 * Durable Object would if a statement carried one. A real in-memory
 * `@db/sqlite` database throughout: it takes long patterns, which is what
 * the answers are compared with.
 */

/// <reference lib="deno.ns" />

import { assert, assertEquals, assertThrows } from "@std/assert";
import { type BindValue, Database } from "@db/sqlite";
import { globToSqlLike } from "../glob.ts";
import {
  LIKE_PATTERN_BYTES,
  likeMatcher,
  likeStretches,
  tooLongForLike,
} from "./like.ts";
import { SqliteStore } from "./store.ts";
import type { SqliteExecutor, SqliteExecutorResult } from "./mod.ts";
import {
  boundPatterns,
  durableRefuses,
} from "../../tests/helpers/durable-limits.ts";

const schema = { name: "things", fields: [{ name: "name", type: ["string"] }] };
interface Seen {
  sql: string;
  args: unknown[];
}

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

/** `executor`, refusing what Durable Object SQLite refuses. */
function capped(executor: SqliteExecutor): SqliteExecutor {
  const wrapped: SqliteExecutor = {
    query(sql: string, args?: unknown[]): SqliteExecutorResult {
      const refusal = durableRefuses(sql, args ?? []);
      if (refusal !== null) throw new Error(refusal);
      return executor.query(sql, args);
    },
    transaction: (fn) => executor.transaction(() => fn(wrapped)),
  };
  return wrapped;
}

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

Deno.test("like — the cap is 50 bytes, counted in UTF-8", () => {
  assertEquals(LIKE_PATTERN_BYTES, 50);
  assert(!tooLongForLike("a".repeat(50)));
  assert(tooLongForLike("a".repeat(51)));
  // 17 characters of three bytes each.
  assert(!tooLongForLike("語".repeat(16)));
  assert(tooLongForLike("語".repeat(17)));
});

Deno.test("like — the capped stand-in refuses what a Durable Object refuses", () => {
  const db = new Database(":memory:");
  try {
    const executor = capped(executorOn(db));
    const ask = (pattern: string) =>
      executor.query(`SELECT 'x' LIKE ? ESCAPE '\\' AS n`, [pattern]);
    ask("a".repeat(50));
    assertThrows(() => ask("a".repeat(51)), Error, "too complex");
    assertThrows(
      () => executor.query(`SELECT 'x' LIKE 'x' || ? AS n`, ["a"]),
      Error,
      "no bound pattern",
    );
  } finally {
    db.close();
  }
});

Deno.test("like — likeMatcher answers what SQLite's LIKE answers", () => {
  const db = new Database(":memory:");
  try {
    const like = db.prepare(`SELECT (? LIKE ? ESCAPE '\\') AS n`);
    const random = rng(20261221);
    const letters = [
      "a",
      "A",
      "b",
      "B",
      "z",
      "Z",
      "0",
      "9",
      "/",
      "-",
      ".",
      "+",
      "(",
      "[",
      "]",
      "^",
      "$",
      "|",
      "{",
      "}",
      "é",
      "É",
      "ÿ",
      "ß",
      "σ",
      "Σ",
      "語",
      "😀",
      "\n",
      " ",
    ];
    const text = (n: number) =>
      Array.from({ length: random.int(n) }, () => random.pick(letters)).join(
        "",
      );
    let matched = 0;
    for (let i = 0; i < 20_000; i++) {
      // A body as `globToSqlLike` writes one, or with raw wildcards.
      const body = random.next() < 0.5
        ? globToSqlLike(
          Array.from(
            { length: 1 + random.int(6) },
            () =>
              random.pick([...letters, "*", "*", "?", "**", "%", "_", "\\"]),
          ).join(""),
        )
        : Array.from(
          { length: random.int(6) },
          () => random.pick([...letters, "%", "%", "_", "\\%", "\\_", "\\\\"]),
        ).join("");
      // A text the body is likely to match: its own letters, with some
      // changed in case, some wildcards filled.
      const near = Array.from(body.replaceAll("\\", "")).map((ch) =>
        ch === "%"
          ? text(3)
          : ch === "_"
          ? random.pick(letters)
          : random.next() < 0.3
          ? (random.next() < 0.5 ? ch.toUpperCase() : ch.toLowerCase())
          : ch
      ).join("");
      for (const candidate of [near, text(8)]) {
        const want = (like.get(candidate, body) as { n: number }).n === 1;
        assertEquals(
          likeMatcher(body)(candidate),
          want,
          `${JSON.stringify(candidate)} LIKE ${JSON.stringify(body)}`,
        );
        if (want) matched++;
      }
    }
    assert(matched > 3000, `only ${matched} matches were compared`);
    // A body that ends in a lone escape matches nothing, in both.
    assertEquals((like.get("a\\", "a\\") as { n: number }).n, 0);
    assertEquals(likeMatcher("a\\")("a\\"), false);
  } finally {
    db.close();
  }
});

Deno.test("like — likeStretches: the ASCII text between wildcards, lower case, longest first", () => {
  assertEquals(likeStretches("%/U-AbC/notes/%"), ["/u-abc/notes/"]);
  assertEquals(likeStretches("a%bcd_e\\%f%語/x"), ["bcd", "e%f", "a"]);
  assertEquals(likeStretches("%"), []);
  assertEquals(likeStretches("ab%ab%AB"), ["ab"]);
});

/** The URIs a `LIKE` of `body` below `prefix` selects, straight from SQL. */
function reference(
  db: Database,
  prefix: string,
  body: string,
  direct: boolean,
): string[] {
  const rows = db.prepare(
    `SELECT uri FROM "t_things_data" WHERE substr(uri, 1, length(?)) = ? AND substr(uri, length(?) + 1) LIKE ? ESCAPE '\\'` +
      (direct ? ` AND instr(substr(uri, length(?) + 1), '/') = 0` : ""),
  ).all(...[prefix, prefix, prefix, body, ...(direct ? [prefix] : [])]) as {
    uri: string;
  }[];
  return rows.map((r) => r.uri);
}

const codePoints = (a: string, b: string) => {
  const x = Array.from(a);
  const y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
};

Deno.test("like — a listing whose pattern is over the cap sends no LIKE and answers what the LIKE answers", async () => {
  const db = new Database(":memory:");
  const seen: Seen[] = [];
  const store = new SqliteStore("t", capped(executorOn(db, seen)));
  const meta = store.entitySupport(schema);
  await store.provisionEntity(meta);
  try {
    const account = "u-" + "0123456789abcdef".repeat(4);
    const other = "u-" + "fedcba9876543210".repeat(4);
    const uris = new Set<string>();
    for (const org of ["acme", "Beta", "c", ""]) {
      for (const who of [account, account.toUpperCase(), other]) {
        for (const kind of ["notes", "Notes", "tasks"]) {
          for (let i = 0; i < 12; i++) {
            uris.add(`x://app/orgs/${org}/${who}/${kind}/n${i}`);
            if (i % 5 === 0) {
              uris.add(`x://app/orgs/${org}/${who}/${kind}/n${i}/status`);
              uris.add(`x://app/orgs/${org}/deep/${who}/${kind}/n${i}`);
            }
          }
        }
      }
    }
    const all = [...uris];
    for (let i = 0; i < all.length; i += 100) {
      const results = await store.write(
        meta,
        all.slice(i, i + 100).map((uri) => ({ uri, record: { name: "n" } })),
      );
      assert(results.every((r) => r.success));
    }

    const prefix = "x://app/orgs/";
    // Each holds `**`, as `fn=find` asks; given as `pattern=`, which
    // also takes a `?`.
    const globs = [
      `*/${account}/notes/**`,
      `*/${account}/**`,
      `acme/${account}/**/n?`,
      `**/${account}/notes/n1*`,
      `**/${account}/*/n1`,
      `${"?".repeat(4)}/${account}/tasks/**`,
    ];
    const listing = (glob: string, query: string) =>
      `${prefix}?fn=find&pattern=${encodeURIComponent(glob)}${query}`;
    let compared = 0;
    for (const glob of globs) {
      const body = globToSqlLike(glob);
      assert(tooLongForLike(body), `${body} is over the cap`);
      const want = reference(db, prefix, body, false).sort(codePoints);
      assert(want.length > 0, `${glob} selects something`);
      assert(want.length < all.length, `${glob} leaves something out`);

      // Whole, in both orders.
      seen.length = 0;
      const [[, whole]] = await store.read<string[]>(meta, [
        listing(glob, "&format=uris&sortBy=uri"),
      ]);
      assertEquals(whole, want, glob);
      const [[, down]] = await store.read<string[]>(meta, [
        listing(glob, "&format=uris&sortBy=uri&sortOrder=desc"),
      ]);
      assertEquals(down, [...want].reverse(), glob);
      const [[, rows]] = await store.read<[string, unknown][]>(meta, [
        listing(glob, ""),
      ]);
      assertEquals(rows.map(([uri]) => uri).sort(codePoints), want, glob);
      assertEquals(rows[0][1], { name: "n" });

      // Paged by cursor, and by page number, at several sizes.
      for (const limit of [1, 3, 7, 50, 1000]) {
        const paged: string[] = [];
        let cursor: string | null = null;
        for (let guard = 0; guard < 2000; guard++) {
          const at: string = cursor === null
            ? ""
            : `&cursor=${encodeURIComponent(cursor)}`;
          const [[, page]] = await store.read<
            (string | [string, { next: string | null }])[]
          >(meta, [
            listing(glob, `&format=uris&sortBy=uri&limit=${limit}${at}`),
          ]);
          const slot = page[page.length - 1] as [
            string,
            { next: string | null },
          ];
          const got = page.slice(0, -1) as string[];
          assert(got.length <= limit);
          paged.push(...got);
          cursor = slot[1].next;
          if (cursor === null || got.length === 0) break;
        }
        assertEquals(paged, want, `${glob} limit=${limit}`);
        const numbered: string[] = [];
        for (let page = 1; page < 2000; page++) {
          const [[, got]] = await store.read<
            (string | [string, { next: string | null }])[]
          >(meta, [
            listing(
              glob,
              `&format=uris&sortBy=uri&limit=${limit}&page=${page}`,
            ),
          ]);
          const urisOf = got.slice(0, -1) as string[];
          numbered.push(...urisOf);
          if (urisOf.length < limit) break;
        }
        assertEquals(numbered, want, `${glob} limit=${limit} by page`);
      }

      // Sorted by a field, with a limit: the walk is read whole.
      const [[, byName]] = await store.read<unknown[]>(meta, [
        listing(glob, "&format=uris&sortBy=name&limit=5"),
      ]);
      assertEquals(byName.length - 1, Math.min(5, want.length), glob);

      for (const { sql, args } of seen) {
        assertEquals(boundPatterns(sql, args), [], `a LIKE was sent: ${sql}`);
      }
      assert(
        seen.some((q) => /instr\(lower\(substr\(uri/.test(q.sql)),
        "the literal stretches were asked for",
      );
      compared++;
    }
    assertEquals(compared, globs.length);

    // Direct children (`fn=ls`) and `fn=count`, with a long pattern.
    const folder = `x://app/orgs/acme/${account}/notes/`;
    const long = `${"?".repeat(60)}*`;
    await store.write(meta, [{
      uri: `${folder}${"N".repeat(60)}-long`,
      record: { name: "n" },
    }, {
      uri: `${folder}${"n".repeat(60)}-long/below`,
      record: { name: "n" },
    }]);
    const wantLs = reference(db, folder, globToSqlLike(long), true);
    assertEquals(wantLs, [`${folder}${"N".repeat(60)}-long`]);
    const [[, ls]] = await store.read<string[]>(meta, [
      `${folder}?fn=ls&format=uris&pattern=${encodeURIComponent(long)}`,
    ]);
    assertEquals(ls, wantLs);
    const [[, n]] = await store.read<number>(meta, [
      `${folder}?fn=count&pattern=${encodeURIComponent(long)}`,
    ]);
    assertEquals(n, 1);
    // ASCII case is folded, as LIKE folds it: asked in lower case.
    const lower = `${"n".repeat(60)}-lo*`;
    const [[, folded]] = await store.read<string[]>(meta, [
      `${folder}?fn=ls&format=uris&pattern=${encodeURIComponent(lower)}`,
    ]);
    assertEquals(folded, wantLs);
  } finally {
    db.close();
  }
});

Deno.test("like — a short pattern is still one LIKE, within the cap", async () => {
  const db = new Database(":memory:");
  const seen: Seen[] = [];
  const store = new SqliteStore("t", capped(executorOn(db, seen)));
  const meta = store.entitySupport(schema);
  await store.provisionEntity(meta);
  try {
    await store.write(meta, [
      { uri: "x://a/acme/u1/notes/1", record: { name: "n" } },
      { uri: "x://a/acme/u1/tasks/1", record: { name: "n" } },
    ]);
    seen.length = 0;
    const [[, found]] = await store.read<string[]>(meta, [
      "x://a/*/*/notes/**?fn=find&format=uris",
    ]);
    assertEquals(found, ["x://a/acme/u1/notes/1"]);
    const patterns = seen.flatMap((q) => boundPatterns(q.sql, q.args));
    // `notes/**` is written `notes%`: the store's glob-to-LIKE, as before.
    assertEquals(patterns, ["%/%/notes%"]);
  } finally {
    db.close();
  }
});

Deno.test("like — status names the store's entities without a LIKE, however long the table prefix", async () => {
  const db = new Database(":memory:");
  const seen: Seen[] = [];
  const prefix = "t_" + "long_table_prefix_".repeat(4);
  const store = new SqliteStore(prefix, capped(executorOn(db, seen)));
  // A table that a `_` read as a wildcard would take for this store's, and
  // one named `<prefix>_data`, which holds no entity's name.
  db.exec(`CREATE TABLE "${prefix.replaceAll("_", "x")}_things_data" (uri)`);
  db.exec(`CREATE TABLE "${prefix}_data" (uri)`);
  try {
    await store.provisionEntity(store.entitySupport(schema));
    seen.length = 0;
    const status = await store.status();
    assertEquals(status.status, "healthy");
    assertEquals(status.schema, ["entity:things"]);
    for (const { sql } of seen) assert(!/\bLIKE\b/i.test(sql), sql);
  } finally {
    db.close();
  }
});

Deno.test("like — a lower() that does not fold ASCII asks for no stretch, and the answer is the same", async () => {
  const db = new Database(":memory:");
  const seen: Seen[] = [];
  const base = capped(executorOn(db, seen));
  const odd: SqliteExecutor = {
    ...base,
    query(sql: string, args?: unknown[]): SqliteExecutorResult {
      if (/lower\('ABCDEFGHIJKLMNOPQRSTUVWXYZ'\)/.test(sql)) {
        return { rows: [{ n: 0 }], rowCount: 1 };
      }
      return base.query(sql, args);
    },
  };
  const store = new SqliteStore("t", odd);
  const meta = store.entitySupport(schema);
  await store.provisionEntity(meta);
  try {
    const account = "u-" + "0123456789abcdef".repeat(4);
    const uris = Array.from(
      { length: 40 },
      (_, i) =>
        `x://a/${i % 2 ? "acme" : "beta"}/${i % 4 < 2 ? account : "u1"}/n${
          String(i).padStart(2, "0")
        }`,
    );
    await store.write(
      meta,
      uris.map((uri) => ({ uri, record: { name: "n" } })),
    );
    seen.length = 0;
    const paged: string[] = [];
    let cursor: string | null = null;
    do {
      const at: string = cursor === null
        ? ""
        : `&cursor=${encodeURIComponent(cursor)}`;
      const [[, page]] = await store.read<unknown[]>(meta, [
        `x://a/*/${account}/**?fn=find&format=uris&sortBy=uri&limit=3${at}`,
      ]);
      paged.push(...(page.slice(0, -1) as string[]));
      cursor = (page[page.length - 1] as [string, { next: string | null }])[1]
        .next;
    } while (cursor !== null);
    assertEquals(
      paged,
      uris.filter((uri) => uri.includes(account)).sort(codePoints),
    );
    for (const { sql } of seen) assert(!/instr\(lower/.test(sql), sql);
  } finally {
    db.close();
  }
});
