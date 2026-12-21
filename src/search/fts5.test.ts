/// <reference lib="deno.ns" />

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { isSearchRefusal } from "./refusal.ts";
import { type BindValue, Database } from "@db/sqlite";
import type { Output } from "@bandeira-tech/b3nd-core/types";
import { SaveClient, type SaveMapper } from "../clients/mod.ts";
import { BYTES_ENTITY } from "../entity.ts";
import { SqliteStore } from "../sqlite/store.ts";
import type { SqliteExecutor } from "../sqlite/mod.ts";
import { searchConformance } from "./conformance.ts";
import { compareUris } from "./locator.ts";
import {
  backfillFts,
  FTS_LAYOUT,
  FTS_LAYOUT_TIMES,
  type FtsSchemaOptions,
  ftsSearch,
  type FtsSearchOptions,
  ftsSearchSchema,
  matchExpression,
  provisionFtsSearch,
  recencyOf,
  scopeToken,
  timeOfRecency,
} from "./fts5.ts";
import {
  jsonText,
  SearchError,
  type TextOf,
  type TimeOf,
  words,
} from "./text.ts";
import type { SearchCost } from "./cost.ts";
import { durableRefuses } from "../../tests/helpers/durable-limits.ts";

function executorOf(db: Database): SqliteExecutor {
  let depth = 0;
  const executor: SqliteExecutor = {
    query(sql, args) {
      const rows = db.prepare(sql).all(...((args ?? []) as BindValue[]));
      return { rows: rows as Record<string, unknown>[] };
    },
    transaction(fn) {
      if (depth > 0) return fn(executor);
      depth++;
      db.exec("BEGIN");
      try {
        const out = fn(executor);
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      } finally {
        depth--;
      }
    },
  };
  return executor;
}

// The protocol of these tests: JSON payloads, kept by the store as bytes it
// does not read.
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const mapJson: SaveMapper<unknown, unknown> = {
  toStore: (uri, payload) => ({
    uri,
    record: payload === undefined
      ? undefined
      : { payload: encoder.encode(JSON.stringify(payload)) },
  }),
  fromStore: (uri, record) => ({
    uri,
    payload: record === undefined
      ? undefined
      : JSON.parse(decoder.decode(record.payload as Uint8Array)),
  }),
};

/**
 * A store, an index beside it and a node in front. With a `timeOf` the
 * index is made to keep times; without, it keeps none.
 */
async function setup(
  textOf: TextOf,
  scope = ["mutable://app/"],
  prefixes: number[] = [],
  timeOf: TimeOf | null = null,
) {
  const db = new Database(":memory:");
  const executor = executorOf(db);
  const store = new SqliteStore("t", executor);
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  provisionFtsSearch(executor, "t_search", {
    prefixes,
    times: timeOf !== null,
  });
  const inner = new SaveClient(mapJson, BYTES_ENTITY, store);
  const options: FtsSearchOptions = {
    executor,
    textOf,
    timeOf,
    scope,
    table: "t_search",
    receive: "index",
    deadlineMs: 30_000,
    batch: 40,
    cost: null,
  };
  const node = ftsSearch(inner, options);
  return { db, executor, inner, options, node };
}

/** Backfill a budget at a time until done; the number of runs it took. */
async function backfillAll(
  inner: SaveClient<unknown, unknown>,
  options: FtsSearchOptions,
  budget: number,
): Promise<number> {
  let mark: string | null = null;
  let runs = 0;
  do {
    ({ mark } = await backfillFts(inner, options, {
      from: mark ?? undefined,
      budget,
    }));
    runs++;
    if (runs > 10_000) throw new Error("backfill does not finish");
  } while (mark !== null);
  return runs;
}

Deno.test("fts5 - FTS5 is compiled into the SQLite the tests use", () => {
  const db = new Database(":memory:");
  try {
    const [{ fts5 }] = db.prepare(
      "SELECT sqlite_compileoption_used('ENABLE_FTS5') AS fts5",
    ).all() as { fts5: number }[];
    assertEquals(fts5, 1);
  } finally {
    db.close();
  }
});

/**
 * `searchConformance` over a node made by `setup`: with the suite's
 * `timeOf` and an index that keeps times, where `recent` must be answered;
 * or with none, where it must be refused.
 */
async function conforms(
  seeds: number[],
  timed: boolean,
  scope?: string[],
  prefixes?: number[],
): Promise<void> {
  const dbs: Database[] = [];
  try {
    for (const seed of seeds) {
      const { found } = await searchConformance(async (textOf, timeOf) => {
        const { db, node } = await setup(
          textOf,
          scope,
          prefixes,
          timed ? timeOf : null,
        );
        dbs.push(db);
        return {
          write: async (outputs) => {
            await node.receive(outputs);
          },
          read: (locators) => node.read(locators),
        };
      }, {
        seed,
        globs: true,
        orders: timed ? ["relevance", "recent"] : ["relevance"],
      });
      if (found === 0) throw new Error(`seed ${seed} found nothing at all`);
    }
  } finally {
    for (const db of dbs) db.close();
  }
}

Deno.test("fts5 - searchConformance passes, with x-order=relevance and x-order=recent", async () => {
  await conforms([1, 2, 3, 4, 5, 6, 7, 8], true);
});

Deno.test("fts5 - searchConformance passes over an index with prefix lists", async () => {
  await conforms([1, 2, 3, 4, 5, 6], true, undefined, [1, 2, 3]);
});

Deno.test("fts5 - searchConformance passes with no timeOf: recent is refused", async () => {
  await conforms([1, 2, 3], false);
  await conforms([4], false, undefined, [1, 2, 3]);
});

Deno.test("fts5 - searchConformance passes when the scope is several entries, one inside another", async () => {
  // Every record is under both; its times are kept under the shallower.
  await conforms([1, 2, 3], true, [
    "mutable://app/orgs/{org}/{account}/notes/",
    "mutable://app/orgs/",
  ]);
});

Deno.test("fts5 - prefix lists are the caller's choice, counted in letters", () => {
  // Each word is kept with one mark in front, so a word of k letters is a
  // prefix of k + 1 characters to the engine.
  const [, fts] = ftsSearchSchema("t_search", {
    prefixes: [3, 1, 2, 1],
    times: false,
  });
  assertEquals(fts.includes("prefix='2 3 4'"), true);
  const [, none] = ftsSearchSchema("t_search", { prefixes: [], times: false });
  assertEquals(none.includes("prefix="), false);
  for (
    const bad of [
      undefined,
      {},
      { times: false },
      { prefixes: [0], times: false },
      { prefixes: [1.5], times: false },
      { prefixes: "1", times: false },
    ]
  ) {
    assertThrows(() =>
      ftsSearchSchema("t_search", bad as unknown as FtsSchemaOptions)
    );
  }
  const db = new Database(":memory:");
  try {
    assertThrows(() =>
      provisionFtsSearch(
        executorOf(db),
        "t_search",
        undefined as unknown as FtsSchemaOptions,
      )
    );
    // Refused before anything is made.
    assertEquals(db.prepare("SELECT name FROM sqlite_master").all(), []);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - a large corpus pages the same through either way of finding", async () => {
  // Enough records that the walk and the engine both run several rounds
  // before one of them is done.
  const { db, node } = await setup(jsonText);
  try {
    const records: Output[] = [];
    for (let i = 0; i < 600; i++) {
      const id = String(i).padStart(4, "0");
      const title = i % 3 === 0
        ? "common dentist"
        : i % 97 === 0
        ? "rare words"
        : "other";
      records.push([`mutable://app/n/${i % 2 ? "a" : "b"}/${id}`, { title }]);
    }
    await node.receive(records);
    for (
      const [search, n] of [["dent", 200], ["rare", 4], ["nothing", 0]] as const
    ) {
      for (const limit of [undefined, 1, 7, 50]) {
        const got: string[] = [];
        let at: string | null = `mutable://app/n/{s}/{id}?search=${search}${
          limit ? `&limit=${limit}` : ""
        }`;
        while (at !== null) {
          const [[, answer]] = await node.read<unknown[]>([at]);
          if (limit === undefined) {
            got.push(...(answer as string[]));
            at = null;
          } else {
            const slot = answer[answer.length - 1] as [
              string,
              { next: string | null },
            ];
            got.push(...(answer.slice(0, -1) as string[]));
            at = slot[1].next === null ? null : slot[0];
          }
        }
        const expected = records
          .filter(([, p]) => (p as { title: string }).title.includes(search))
          .map(([uri]) => uri)
          .sort();
        assertEquals(got.length, n, `${search} limit=${limit}`);
        assertEquals(got, expected, `${search} limit=${limit}`);
      }
    }
  } finally {
    db.close();
  }
});

Deno.test("fts5 - a rewrite replaces what a record said, null text and deletes take it out", async () => {
  const sealed: TextOf = (uri, payload) =>
    uri.endsWith("sealed") ? null : jsonText(uri, payload);
  const { db, node } = await setup(sealed);
  const find = async (search: string) =>
    (await node.read<string[]>([
      `mutable://app/notes/{id}?search=${search}`,
    ]))[0][1];
  try {
    await node.receive([
      ["mutable://app/notes/1", { title: "Ana dentist" }],
      ["mutable://app/notes/2", { title: "Ana dentist" }],
      ["mutable://app/notes/3", { title: "Ana dentist" }],
    ]);
    assertEquals(await find("dent"), [
      "mutable://app/notes/1",
      "mutable://app/notes/2",
      "mutable://app/notes/3",
    ]);

    await node.receive([["mutable://app/notes/1", { title: "Bruno café" }]]);
    assertEquals(await find("dent"), [
      "mutable://app/notes/2",
      "mutable://app/notes/3",
    ]);
    assertEquals(await find("cafe"), ["mutable://app/notes/1"]);

    // The text a protocol cannot read, and text with no words, are not
    // searchable; the record is still kept behind.
    await node.receive([
      ["mutable://app/notes/2", { n: null }],
      ["mutable://app/notes/3", null],
      ["mutable://app/notes/4-sealed", { title: "Ana dentist" }],
    ]);
    assertEquals(await find("dent"), []);
    assertEquals(await find("ana"), []);
    const [[, kept]] = await node.read(["mutable://app/notes/2"]);
    assertEquals(kept, { n: null });
    const count = db.prepare("SELECT count(*) AS n FROM t_search_docs").all();
    assertEquals(count, [{ n: 1 }]);

    // The same text again writes nothing.
    await node.receive([["mutable://app/notes/1", { title: "Bruno café" }]]);
    assertEquals(await find("bruno"), ["mutable://app/notes/1"]);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - FTS5 syntax in a search is read as words, never as syntax", async () => {
  const { db, node } = await setup(jsonText);
  try {
    await node.receive([
      ["mutable://app/n/1", { title: "near the dentist" }],
      ["mutable://app/n/2", { title: "dentist" }],
      ["mutable://app/n/3", { title: "words: OR AND NOT" }],
      ["mutable://app/n/4", { title: "x-ray ^caret *star" }],
    ]);
    const ask = async (search: string) =>
      (await node.read<string[]>([
        `mutable://app/n/{id}?search=${encodeURIComponent(search)}`,
      ]))[0][1];
    assertEquals(await ask('"dent'), [
      "mutable://app/n/1",
      "mutable://app/n/2",
    ]);
    assertEquals(await ask("NEAR(dent the)"), ["mutable://app/n/1"]);
    assertEquals(await ask("-dentist"), [
      "mutable://app/n/1",
      "mutable://app/n/2",
    ]);
    assertEquals(await ask("NOT dentist"), []);
    assertEquals(await ask("words: OR"), ["mutable://app/n/3"]);
    assertEquals(await ask("title:dent"), []);
    assertEquals(await ask("^caret* star"), ["mutable://app/n/4"]);
    assertEquals(await ask("dent* OR x"), []);
    // What the engine is handed: quoted prefixes, nothing else.
    assertEquals(matchExpression(["near", "or"]), '"wnear"* AND "wor"*');
    assertEquals(matchExpression(['a"b']), '"wa""b"*');
  } finally {
    db.close();
  }
});

Deno.test("fts5 - folded forms are found the way text.ts finds them", async () => {
  const { db, node } = await setup(jsonText);
  try {
    const texts = [
      "ﬁle",
      "ｆｕｌｌ",
      "x²",
      "Ⅻ",
      "ǅemal",
      "𝒜lpha",
      "José",
      "ᦰᦱ",
      "İstanbul",
    ];
    await node.receive(
      texts.map((text, i): Output => [`mutable://app/f/${i}`, { text }]),
    );
    for (const [i, text] of texts.entries()) {
      for (const word of words(text)) {
        for (const cut of [1, Array.from(word).length]) {
          const search = Array.from(word).slice(0, cut).join("");
          const [[, got]] = await node.read<string[]>([
            `mutable://app/f/{id}?search=${encodeURIComponent(search)}`,
          ]);
          assertEquals(
            got.includes(`mutable://app/f/${i}`),
            true,
            `${text} by ${search}`,
          );
        }
      }
    }
  } finally {
    db.close();
  }
});

Deno.test("fts5 - records come back as records, other locators pass through", async () => {
  const { db, node } = await setup(jsonText);
  try {
    await node.receive([
      ["mutable://app/n/a/1", { title: "Ana" }],
      ["mutable://app/n/a/2", { title: "Ana Souza" }],
      ["mutable://app/n/b/3", { title: "Ana" }],
    ]);
    const answers = await node.read([
      "mutable://app/n/a/1",
      "mutable://app/n/{g}/{id}?search=souza&format=records",
      "mutable://app/n/a/**?fn=find&search=ana&limit=1",
      "mutable://app/n/a/?fn=ls&format=uris",
    ]);
    assertEquals(answers[0], ["mutable://app/n/a/1", { title: "Ana" }]);
    assertEquals(answers[1][1], [[
      "mutable://app/n/a/2",
      { title: "Ana Souza" },
    ]]);
    assertEquals(answers[2][1], [
      ["mutable://app/n/a/1", { title: "Ana" }],
      [
        "mutable://app/n/a/**?fn=find&search=ana&limit=1&cursor=mutable%3A%2F%2Fapp%2Fn%2Fa%2F1",
        { next: "mutable://app/n/a/1" },
      ],
    ]);
    assertEquals(answers[3][1], ["mutable://app/n/a/1", "mutable://app/n/a/2"]);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - a row the index names and the node behind no longer holds is skipped, and the page still fills", async () => {
  const { db, inner, node } = await setup(jsonText);
  const pages = async (first: string) => {
    const out: string[][] = [];
    for (let at: string | null = first; at !== null;) {
      const [[, answer]] = await node.read([at]);
      const rows = answer as unknown[];
      const [again, { next }] = rows[rows.length - 1] as [
        string,
        { next: string | null },
      ];
      out.push(rows.slice(0, -1).map((row) => (row as Output)[0]));
      at = next === null ? null : again;
      if (out.length > 20) throw new Error("the paging does not end");
    }
    return out;
  };
  try {
    const uris = [1, 2, 3, 4, 5, 6].map((i) => `mutable://app/notes/${i}`);
    await node.receive(uris.map((uri) => [uri, { title: "Ana dentist" }]));
    // The node behind takes deletes the index has not followed yet.
    const deleted = await inner.receive([[uris[2], null], [uris[3], null]]);
    assertEquals(deleted.map((r) => r.accepted), [true, true]);
    for (const order of ["", "&x-order=relevance"]) {
      assertEquals(
        await pages(
          `mutable://app/notes/{id}?search=dent&format=records&limit=2${order}`,
        ),
        [[uris[0], uris[1]], [uris[4], uris[5]]],
        order,
      );
    }
    const [[, all]] = await node.read([
      "mutable://app/notes/{id}?search=dent&format=records",
    ]);
    assertEquals((all as Output[]).map(([uri]) => uri), [
      uris[0],
      uris[1],
      uris[4],
      uris[5],
    ]);
    // URIs only: the index alone answers, and still names them.
    const [[, named]] = await node.read([
      "mutable://app/notes/{id}?search=dent",
    ]);
    assertEquals(named, uris);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - a search outside the index's scope is refused, and what is outside is not indexed", async () => {
  const { db, node } = await setup(jsonText, ["mutable://app/in/"]);
  try {
    await node.receive([
      ["mutable://app/in/1", { title: "Ana" }],
      ["mutable://app/out/1", { title: "Ana" }],
    ]);
    assertEquals(
      (await node.read(["mutable://app/in/{id}?search=ana"]))[0][1],
      ["mutable://app/in/1"],
    );
    await assertRejects(
      () => node.read(["mutable://app/{dir}/{id}?search=ana"]),
      SearchError,
      "outside",
    );
    await assertRejects(
      () => node.read(["mutable://app/out/{id}?search=ana"]),
      SearchError,
    );
    assertEquals(
      db.prepare("SELECT uri FROM t_search_docs").all(),
      [{ uri: "mutable://app/in/1" }],
    );
  } finally {
    db.close();
  }
});

Deno.test("fts5 - backfill: searchConformance passes when every write reaches the index only by backfill", async () => {
  const dbs: Database[] = [];
  try {
    for (const [seed, budget] of [[1, 7], [2, 50], [3, 1000]] as const) {
      await searchConformance(async (textOf, timeOf) => {
        const { db, inner, options, node } = await setup(
          textOf,
          undefined,
          undefined,
          timeOf,
        );
        dbs.push(db);
        return {
          write: async (outputs) => {
            // Past the wrapper: the index learns of it only by backfill,
            // deletes and rewrites included.
            await inner.receive(outputs);
            await backfillAll(inner, options, budget);
          },
          read: (locators) => node.read(locators),
        };
      }, { seed, globs: true, orders: ["relevance", "recent"] });
    }
  } finally {
    for (const db of dbs) db.close();
  }
});

Deno.test("fts5 - backfill: in budgeted runs, then a rerun writes nothing", async () => {
  const { db, inner, options, node } = await setup(jsonText, [
    "mutable://app/a/",
    "mutable://app/b",
    "mutable://app/a/deep/",
  ]);
  // What the index holds, and what a search under one prefix finds.
  const held = () =>
    (db.prepare("SELECT uri FROM t_search_docs").all() as { uri: string }[])
      .map(({ uri }) => uri).sort();
  const find = async (search: string) =>
    (await node.read<string[]>([
      `mutable://app/a/**?fn=find&format=uris&search=${search}`,
    ]))[0][1];
  try {
    const records: Output[] = [];
    for (let i = 0; i < 250; i++) {
      const root = ["a/", "a/deep/", "b", "b/x/", "c/"][i % 5];
      records.push([`mutable://app/${root}${i}`, { title: `ana ${i}` }]);
    }
    records.push(["mutable://app/b", { title: "ana at the prefix" }]);
    await inner.receive(records);
    assertEquals(await find("ana"), []);
    assertEquals(held(), []);

    const runs = await backfillAll(inner, options, 30);
    assertEquals(runs >= 7, true, `${runs} runs`);
    const expected = records.map(([uri]) => uri)
      .filter((uri) => !uri.startsWith("mutable://app/c/"))
      .sort();
    assertEquals(held(), expected);
    assertEquals(
      await find("ana"),
      expected.filter((uri) => uri.startsWith("mutable://app/a/")).sort(
        compareUris,
      ),
    );

    // In step: a rerun reads, and writes nothing.
    const before = db.totalChanges;
    const again = await backfillFts(inner, options);
    assertEquals(again, { mark: null, records: expected.length });
    assertEquals(db.totalChanges - before, 0);

    // Kept by the node behind no longer: backfill takes it out.
    await inner.receive([
      ["mutable://app/a/0", null],
      ["mutable://app/b5", null],
      ["mutable://app/a/deep/1", { title: "bruno" }],
    ]);
    await backfillFts(inner, options);
    assertEquals(
      held(),
      expected.filter((uri) =>
        uri !== "mutable://app/a/0" && uri !== "mutable://app/b5"
      ),
    );
    assertEquals(await find("bruno"), ["mutable://app/a/deep/1"]);
    assertEquals((await find("ana")).includes("mutable://app/a/deep/1"), false);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - backfill refuses what it cannot do as asked", async () => {
  const { db, inner, options } = await setup(jsonText);
  try {
    await assertRejects(() => backfillFts(inner, options, { budget: 0 }));
    await assertRejects(() =>
      backfillFts(inner, { ...options, scope: ["mutable://app/*/"] })
    );
  } finally {
    db.close();
  }
});

Deno.test("fts5 - a scope template covers its holes' values, and a search under one of them", async () => {
  const { db, inner, options, node } = await setup(jsonText, [
    "mutable://app/orgs/{org}/{account}/notes/",
  ]);
  const ask = async (locator: string) =>
    (await node.read<string[]>([locator]))[0][1];
  try {
    await node.receive([
      ["mutable://app/orgs/o/u1/notes/1", { title: "lantern" }],
      ["mutable://app/orgs/o/u2/notes/1", { title: "lantern" }],
      ["mutable://app/orgs/o/u1/events/1", { title: "lantern" }],
    ]);
    assertEquals(
      await ask("mutable://app/orgs/o/u1/notes/{id}?search=lan"),
      ["mutable://app/orgs/o/u1/notes/1"],
    );
    assertEquals(
      await ask(
        "mutable://app/orgs/o/u2/notes/**?fn=find&format=uris&search=lan",
      ),
      ["mutable://app/orgs/o/u2/notes/1"],
    );
    // A hole where the account goes names records of every account.
    await assertRejects(
      () => ask("mutable://app/orgs/o/{account}/notes/{id}?search=lan"),
      SearchError,
    );
    await assertRejects(
      () => ask("mutable://app/orgs/o/u1/events/{id}?search=lan"),
      SearchError,
    );
    const held = () =>
      (db.prepare("SELECT uri FROM t_search_docs ORDER BY uri").all() as {
        uri: string;
      }[]).map(({ uri }) => uri);
    assertEquals(held(), [
      "mutable://app/orgs/o/u1/notes/1",
      "mutable://app/orgs/o/u2/notes/1",
    ]);

    // Backfill lists from the template's head and keeps to what it covers.
    await inner.receive([
      ["mutable://app/orgs/p/u9/notes/7", { title: "lantern" }],
      ["mutable://app/orgs/p/u9/events/7", { title: "lantern" }],
    ]);
    await backfillAll(inner, options, 2);
    assertEquals(held(), [
      "mutable://app/orgs/o/u1/notes/1",
      "mutable://app/orgs/o/u2/notes/1",
      "mutable://app/orgs/p/u9/notes/7",
    ]);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - the engine is asked only about records under the search's own prefix", async () => {
  const db = new Database(":memory:");
  const plain = executorOf(db);
  // Note every candidate the engine hands back.
  const offered: string[] = [];
  const executor: SqliteExecutor = {
    query(sql, args) {
      const result = plain.query(sql, args);
      // A candidate is a row with its URI (a word's lookup reads none).
      if (sql.includes(" MATCH ") && sql.includes("d.uri")) {
        for (const row of result.rows) offered.push(row.uri as string);
      }
      return result;
    },
    transaction: (fn) => plain.transaction(() => fn(executor)),
  };
  provisionFtsSearch(executor, "t_search", { prefixes: [], times: false });
  const kept = new Map<string, unknown>();
  const node = ftsSearch({
    receive: (outputs) =>
      Promise.resolve(outputs.map(([uri, payload]) => {
        kept.set(uri, payload);
        return { accepted: true };
      })),
    read: <T = unknown>(locators: string[]) =>
      Promise.resolve(
        locators.map((l): Output<T> => [l, kept.get(l) as T]),
      ),
    observe: () => {
      throw new Error("not here");
    },
    status: () => Promise.resolve({ status: "healthy" }),
  }, {
    executor,
    textOf: jsonText,
    timeOf: null,
    scope: ["mutable://app/"],
    table: "t_search",
    receive: "index",
    deadlineMs: 30_000,
    batch: 40,
    cost: null,
  });
  try {
    const records: Output[] = [];
    for (let i = 0; i < 400; i++) {
      // Common in every other account, in two of hers.
      const mine = i % 20 === 0;
      const title = mine ? (i % 40 === 0 ? "lantern" : "other") : "lantern";
      records.push([
        `mutable://app/orgs/o/${mine ? "her" : `u${i % 7}`}/notes/${i}`,
        { title },
      ]);
    }
    await node.receive(records);
    const [[, got]] = await node.read<string[]>([
      "mutable://app/orgs/o/her/notes/{id}?search=lantern",
    ]);
    assertEquals(got.length, 10);
    assertEquals(offered.length > 0, true);
    assertEquals(
      offered.every((uri) => uri.startsWith("mutable://app/orgs/o/her/notes/")),
      true,
    );
  } finally {
    db.close();
  }
});

Deno.test("fts5 - one transaction around receive takes back the records when the index cannot follow", async () => {
  const db = new Database(":memory:");
  // An executor whose transactions nest, and an owner who opens one that
  // may await around the whole receive, as a Durable Object can.
  let n = 0;
  const executor: SqliteExecutor = {
    query: (sql, args) => ({
      rows: db.prepare(sql).all(...((args ?? []) as BindValue[])) as Record<
        string,
        unknown
      >[],
    }),
    transaction(fn) {
      const name = `sp${n++}`;
      db.exec(`SAVEPOINT ${name}`);
      try {
        const out = fn(executor);
        db.exec(`RELEASE ${name}`);
        return out;
      } catch (e) {
        db.exec(`ROLLBACK TO ${name}`);
        db.exec(`RELEASE ${name}`);
        throw e;
      }
    },
  };
  const atomically = async <T>(fn: () => PromiseLike<T>): Promise<T> => {
    db.exec("SAVEPOINT receive");
    try {
      const out = await fn();
      db.exec("RELEASE receive");
      return out;
    } catch (e) {
      db.exec("ROLLBACK TO receive");
      db.exec("RELEASE receive");
      throw e;
    }
  };
  try {
    const store = new SqliteStore("t", executor);
    await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
    provisionFtsSearch(executor, "t_search", { prefixes: [], times: false });
    // The index fails on one record, after the node behind has kept it.
    const textOf: TextOf = (uri, payload) => {
      if (uri.endsWith("/broken")) throw new Error("no text for this one");
      return jsonText(uri, payload);
    };
    const inner = new SaveClient(mapJson, BYTES_ENTITY, store);
    const node = ftsSearch(inner, {
      executor,
      textOf,
      timeOf: null,
      scope: ["mutable://app/"],
      table: "t_search",
      receive: "index",
      deadlineMs: 30_000,
      batch: 40,
      cost: null,
    });
    const kept = async (uri: string) => (await inner.read([uri]))[0][1];

    await assertRejects(() =>
      node.receive([
        ["mutable://app/n/1", { title: "ana" }],
        ["mutable://app/n/broken", { title: "ana" }],
      ])
    );
    assertEquals(await kept("mutable://app/n/1"), { title: "ana" });

    await assertRejects(() =>
      atomically(() =>
        node.receive([
          ["mutable://app/n/2", { title: "ana" }],
          ["mutable://app/n/broken", { title: "ana" }],
        ])
      )
    );
    assertEquals(await kept("mutable://app/n/2"), undefined);

    await atomically(() =>
      node.receive([["mutable://app/n/3", { title: "ana" }]])
    );
    assertEquals(await kept("mutable://app/n/3"), { title: "ana" });
    assertEquals(
      (await node.read<string[]>(["mutable://app/n/{id}?search=ana"]))[0][1],
      ["mutable://app/n/3"],
    );
  } finally {
    db.close();
  }
});

Deno.test("ftsSearch - an index of an older layout is refused, not searched", async () => {
  const { db, executor, inner, options } = await setup(jsonText);
  await inner.receive([
    ["mutable://app/n/1", { t: "Ana dentist" }],
  ]);
  // An index as an older layout left it: tables there, no layout mark.
  db.exec(`DROP TABLE "t_search_layout"`);
  provisionFtsSearch(executor, "t_search", { prefixes: [], times: false });
  const refused = (e: unknown) => /has layout none/.test((e as Error).message);
  let error: unknown;
  try {
    ftsSearch(inner, options);
  } catch (e) {
    error = e;
  }
  assertEquals(refused(error), true, String(error));
  await assertRejects(
    () => backfillFts(inner, options),
    Error,
    "has layout none",
  );
  // Dropped and provisioned again, it is filled by backfill and answers.
  db.exec(`DROP TABLE "t_search_docs"`);
  db.exec(`DROP TABLE "t_search_fts"`);
  provisionFtsSearch(executor, "t_search", { prefixes: [], times: false });
  await backfillFts(inner, options);
  const [[, found]] = await ftsSearch(inner, options).read([
    "mutable://app/n/{id}?search=dent",
  ]);
  assertEquals(found, ["mutable://app/n/1"]);
});

/** Hold the thread for `ms`, as a slow statement does: no timer fires. */
function block(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // a statement still running
  }
}

/** An executor whose statements matching `slow` each take `ms`, counted. */
function slowed(
  executor: SqliteExecutor,
  slow: (sql: string) => boolean,
  ms: number,
): SqliteExecutor & { slow: number } {
  const out = {
    ...executor,
    slow: 0,
    query(sql: string, args?: unknown[]) {
      if (slow(sql)) {
        out.slow++;
        block(ms);
      }
      return executor.query(sql, args);
    },
  };
  return out;
}

Deno.test("fts5 - deadlineMs is required, with no default; backfillFts does not read it", async () => {
  const { db, inner, options } = await setup(jsonText);
  try {
    for (const deadlineMs of [undefined, 0, -1, NaN, Infinity, "1000"]) {
      assertThrows(
        () =>
          ftsSearch(
            inner,
            { ...options, deadlineMs } as unknown as FtsSearchOptions,
          ),
        Error,
        "ftsSearch: deadlineMs is required",
        String(deadlineMs),
      );
    }
    ftsSearch(inner, { ...options, deadlineMs: 1 });
    const { mark } = await backfillFts(
      inner,
      { ...options, deadlineMs: undefined } as unknown as FtsSearchOptions,
    );
    assertEquals(mark, null);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - past the deadline no statement starts: the searches answered keep their answers, the rest are refused naming FTS5", async () => {
  // Prefix lists hold "ana", so the batch asks no vocabulary first: each
  // ranked search is one statement of the engine's.
  const { db, executor, inner, options } = await setup(
    jsonText,
    ["mutable://app/"],
    [1, 2, 3],
  );
  try {
    const folders = ["a", "b", "c", "d"];
    await ftsSearch(inner, options).receive(
      folders.map((f) => [`mutable://app/${f}/1`, { title: "Ana dentist" }]),
    );
    const engine = slowed(executor, (sql) => sql.includes(" MATCH "), 70);
    const node = ftsSearch(inner, {
      ...options,
      executor: engine,
      deadlineMs: 100,
    });
    const locators = folders.map((f) =>
      `mutable://app/${f}/{id}?search=ana&x-order=relevance`
    );
    const began = performance.now();
    const answers = await node.read(locators);
    const took = performance.now() - began;
    // The second statement started at about 70 ms and ran to about 140;
    // none started after.
    assertEquals(engine.slow, 2);
    assert(took >= 100 && took < 600, `answered after ${took} ms`);
    assertEquals(answers.map(([l]) => l), locators);
    assertEquals((answers[0][1] as unknown[])[0], "mutable://app/a/1");
    assertEquals((answers[1][1] as unknown[])[0], "mutable://app/b/1");
    for (const [, payload] of answers.slice(2)) {
      assert(isSearchRefusal(payload), JSON.stringify(payload));
      assertEquals(payload.refused.code, "deadline");
      assertEquals(payload.refused.waitingOn, "FTS5");
      assert(
        payload.refused.message.includes(
          "ftsSearch: FTS5 did not answer within the deadline of 100 ms",
        ),
        payload.refused.message,
      );
    }
  } finally {
    db.close();
  }
});

Deno.test("fts5 - a search found in the batch's first round keeps its answer when a dense one is cut at the deadline", async () => {
  const { db, executor, inner, options } = await setup(
    jsonText,
    ["mutable://app/"],
    [1, 2, 3],
  );
  try {
    const records: Output[] = Array.from({ length: 300 }, (_, i) => [
      `mutable://app/n/${String(i).padStart(3, "0")}`,
      { title: i === 7 ? "Ana zed" : "Ana dentist" },
    ]);
    await ftsSearch(inner, options).receive(records);
    // Every statement that reads the index takes 60 ms: the first round's
    // two (the engine's side, then the walk's) start at 0 and 60, the next
    // would start at 120.
    const engine = slowed(
      executor,
      (sql) => sql.startsWith("SELECT") && sql.includes('"t_search_docs"'),
      60,
    );
    const node = ftsSearch(inner, {
      ...options,
      executor: engine,
      deadlineMs: 100,
    });
    const [[, rare], [, dense]] = await node.read([
      "mutable://app/n/{id}?search=zed",
      "mutable://app/n/{id}?search=ana",
    ]);
    assertEquals(rare, ["mutable://app/n/007"]);
    assert(isSearchRefusal(dense), JSON.stringify(dense).slice(0, 200));
    assertEquals(dense.refused.code, "deadline");
    assertEquals(dense.refused.waitingOn, "FTS5");
    assertEquals(engine.slow, 2);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - a node behind that stalls for rows refuses the searches for rows at the deadline; the searches for URIs answer", async () => {
  const { db, inner, options } = await setup(jsonText);
  try {
    await ftsSearch(inner, options).receive([
      ["mutable://app/notes/1", { title: "Ana dentist" }],
    ]);
    const stalled = Object.create(inner) as typeof inner;
    stalled.read = () => new Promise(() => {});
    const node = ftsSearch(stalled, { ...options, deadlineMs: 100 });
    const began = performance.now();
    const [[, uris], [, rows]] = await node.read([
      "mutable://app/notes/{id}?search=dent",
      "mutable://app/notes/{id}?search=dent&format=records",
    ]);
    const took = performance.now() - began;
    assert(took >= 90 && took < 2_000, `answered after ${took} ms`);
    assertEquals(uris, ["mutable://app/notes/1"]);
    assert(isSearchRefusal(rows), JSON.stringify(rows));
    assertEquals(rows.refused.code, "deadline");
    assertEquals(rows.refused.waitingOn, "the node behind");
  } finally {
    db.close();
  }
});

Deno.test("fts5 - a search the node behind or the engine fails is refused in its own slot; the others answer", async () => {
  const { db, executor, inner, options } = await setup(jsonText);
  try {
    await ftsSearch(inner, options).receive([
      ["mutable://app/notes/1", { title: "Ana dentist" }],
    ]);
    // The node behind fails to give rows; the engine fails a word.
    const failing = Object.create(inner) as typeof inner;
    failing.read = (locators) =>
      locators.some((l) => l.startsWith("mutable://app/notes/"))
        ? Promise.reject(new Error("disk I/O error"))
        : inner.read(locators);
    const engine: SqliteExecutor = {
      ...executor,
      query(sql, args) {
        if ((args ?? []).some((a) => String(a).includes("zebra"))) {
          throw new Error("fts5: syntax error");
        }
        return executor.query(sql, args);
      },
    };
    const node = ftsSearch(failing, { ...options, executor: engine });
    const answers = await node.read([
      "mutable://app/notes/{id}?search=dent&format=records",
      "mutable://app/notes/{id}?search=dent",
      "mutable://app/notes/{id}?search=zebra",
    ]);
    const rows = answers[0][1];
    assert(isSearchRefusal(rows), JSON.stringify(rows));
    assertEquals(rows.refused.code, "store");
    assert(rows.refused.message.includes("disk I/O error"));
    assertEquals(answers[1][1], ["mutable://app/notes/1"]);
    const words = answers[2][1];
    assert(isSearchRefusal(words), JSON.stringify(words));
    assertEquals(words.refused.code, "engine");
    assertEquals(words.refused.waitingOn, "FTS5");
    // A search it could never answer still throws the whole read.
    await assertRejects(
      () =>
        node.read([
          "mutable://app/notes/{id}?search=dent",
          "mutable://elsewhere/{id}?search=dent",
        ]),
      SearchError,
    );
  } finally {
    db.close();
  }
});

Deno.test("fts5 - a batch's shared statement that fails is asked again per search, and refuses only the search whose own statement fails", async () => {
  const { db, executor, inner, options } = await setup(jsonText);
  try {
    await ftsSearch(inner, options).receive([
      ["mutable://app/a/1", { title: "Ana dentist" }],
      ["mutable://app/b/1", { title: "Ana dentist" }],
      ["mutable://app/c/1", { title: "Ana dentist" }],
    ]);
    const statements: string[] = [];
    // Once the node is mounted (it asks the database for a compound of
    // `batch` terms, which this one takes), every statement of more than
    // one search fails, and so does any statement that asks about the
    // folder b.
    const b = scopeToken("mutable://app/b/");
    let failing = false;
    const engine: SqliteExecutor = {
      ...executor,
      query(sql, args) {
        statements.push(sql);
        if (
          failing && (sql.includes("UNION ALL") ||
            (args ?? []).some((a) => String(a).includes(b)))
        ) {
          throw new Error("fts5: out of memory");
        }
        return executor.query(sql, args);
      },
    };
    const told: SearchCost[] = [];
    const node = ftsSearch(inner, {
      ...options,
      executor: engine,
      cost: (cost) => told.push(cost),
    });
    failing = true;
    const answers = await node.read([
      "mutable://app/a/{id}?search=dent",
      "mutable://app/b/{id}?search=dent",
      "mutable://app/c/{id}?search=dent&format=records&limit=1",
    ]);
    assertEquals(answers[0][1], ["mutable://app/a/1"]);
    const refused = answers[1][1];
    assert(isSearchRefusal(refused), JSON.stringify(refused));
    assertEquals(refused.refused.code, "engine");
    assert(refused.refused.message.includes("out of memory"));
    assertEquals((answers[2][1] as Output[])[0][0], "mutable://app/c/1");
    // The shared statement was tried first.
    assert(statements.some((sql) => sql.includes("UNION ALL")));
    // Statements the engine refused are counted as such: this is not how
    // a read is ordinarily answered, and whoever watches `cost` sees it.
    assert(told[0].statementsRefused >= 2, JSON.stringify(told[0]));
    assert(told[0].statements > told[0].statementsRefused);
  } finally {
    db.close();
  }
});

// ── What a read cost ─────────────────────────────────────────────────

/** One statement an executor ran: what it touched, and what it drained. */
interface Ran {
  sql: string;
  drained: number;
  rowsRead: number;
}

/**
 * `executor`, saying of each statement how many rows it read and wrote
 * (as a Durable Object's cursor does; here one more than it drained), and
 * keeping a log of them all.
 */
function counting(executor: SqliteExecutor): SqliteExecutor & { ran: Ran[] } {
  const ran: Ran[] = [];
  const wrapped: SqliteExecutor & { ran: Ran[] } = {
    ran,
    query(sql, args) {
      const result = executor.query(sql, args);
      const rowsRead = result.rows.length + 1;
      ran.push({ sql, drained: result.rows.length, rowsRead });
      return { ...result, rowsRead, rowsWritten: 0 };
    },
    transaction: (fn) => executor.transaction(() => fn(wrapped)),
  };
  return wrapped;
}

const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);

Deno.test("fts5 - cost is required, with no default; null tells nobody, and backfillFts does not read it", async () => {
  const { db, inner, options } = await setup(jsonText);
  try {
    const { cost: _cost, ...without } = options;
    assertThrows(
      () => ftsSearch(inner, without as FtsSearchOptions),
      Error,
      "cost is required",
    );
    assertThrows(
      () => ftsSearch(inner, { ...options, cost: 1 as unknown as null }),
      Error,
      "cost is required",
    );
    ftsSearch(inner, { ...options, cost: null });
    await backfillFts(inner, without as FtsSearchOptions);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - cost: one report per read, of the statements the read ran and the rows its searches were answered", async () => {
  const { db, executor, inner, options } = await setup(jsonText);
  try {
    const records: Output[] = [];
    for (const folder of ["a", "b", "c"]) {
      for (let i = 0; i < 30; i++) {
        records.push([
          `mutable://app/${folder}/${String(i).padStart(2, "0")}`,
          { title: i % 3 === 0 ? "Ana dentist" : "Ana zed" },
        ]);
      }
    }
    await ftsSearch(inner, options).receive(records);

    const metered = counting(executor);
    const store = new SqliteStore("t", metered);
    const behind = new SaveClient(mapJson, BYTES_ENTITY, store);
    const told: [SearchCost, readonly string[]][] = [];
    const node = ftsSearch(behind, {
      ...options,
      executor: metered,
      cost: (cost, locators) => told.push([cost, locators]),
    });

    // A read of searches alone: every row the executor drained during it
    // is in the report.
    const locators = [
      "mutable://app/a/{id}?search=dent&limit=4",
      "mutable://app/b/{id}?search=dent&limit=4&format=records",
      "mutable://app/c/{id}?search=an&format=records",
      "mutable://app/a/{id}?search=nothing",
    ];
    metered.ran.length = 0;
    const answers = await node.read(locators);
    // The listener has been told by the time the read returns, once, with
    // the array the read was given.
    assertEquals(told.length, 1);
    const [cost, asked] = told[0];
    assert(asked === locators, "the array read was given, itself");

    const index = metered.ran.filter((s) => !s.sql.includes('"t_bytes_data"'));
    const behindRan = metered.ran.filter((s) =>
      s.sql.includes('"t_bytes_data"')
    );
    assertEquals(cost.locators, 4);
    assertEquals(cost.searches, 4);
    assertEquals(cost.threw, false);
    assertEquals(cost.statements, index.length);
    assertEquals(cost.rowsDrained, sum(index.map((s) => s.drained)));
    assertEquals(cost.rowsRead, sum(index.map((s) => s.rowsRead)));
    assertEquals(cost.rowsWritten, 0);
    assertEquals(cost.statementsRefused, 0);
    // The rows of the pages are the node behind's: one row a record.
    assertEquals(cost.recordsRead, 4 + 30);
    assertEquals(cost.recordsRead, sum(behindRan.map((s) => s.drained)));
    assertEquals(
      cost.rowsDrained + cost.recordsRead,
      sum(metered.ran.map((s) => s.drained)),
      "what an executor that charges each drained row sees for the read",
    );
    assert(cost.rounds >= 1);
    assert(cost.elapsedMs >= 0);
    assertEquals(cost.refusals, {});
    // By search, only what is its own: its rows (the cursor slot is not
    // one), in the order asked.
    assertEquals(cost.slots, [
      { at: 0, rowsAnswered: 4, refused: null },
      { at: 1, rowsAnswered: 4, refused: null },
      { at: 2, rowsAnswered: 30, refused: null },
      { at: 3, rowsAnswered: 0, refused: null },
    ]);
    assertEquals(cost.rowsAnswered, 38);
    assertEquals((answers[0][1] as unknown[]).length, 5);
    // The batch shared its statements: fewer than one search alone, times four.
    told.length = 0;
    await node.read([locators[0]]);
    assert(
      cost.statements < 4 * told[0][0].statements,
      "statements are shared",
    );

    // Plain locators pass to the node behind: they are counted among the
    // locators and nowhere else, and each search keeps its place.
    told.length = 0;
    await node.read([
      "mutable://app/a/00",
      "mutable://app/a/{id}?search=zed&limit=2",
      "mutable://app/b/01",
    ]);
    const mixed = told[0][0];
    assertEquals(mixed.locators, 3);
    assertEquals(mixed.searches, 1);
    assertEquals(mixed.recordsRead, 0);
    assertEquals(mixed.slots, [{ at: 1, rowsAnswered: 2, refused: null }]);

    // A read of no search at all is still one report, of nothing spent.
    told.length = 0;
    await node.read(["mutable://app/a/00"]);
    assertEquals(told[0][0].statements, 0);
    assertEquals(told[0][0].rowsRead, 0);
    assertEquals(told[0][0].slots, []);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - cost: rows read and written are null when the executor does not count them, never a guess", async () => {
  const { db, inner, options } = await setup(jsonText);
  try {
    await ftsSearch(inner, options).receive([
      ["mutable://app/notes/1", { title: "Ana dentist" }],
    ]);
    const told: SearchCost[] = [];
    const node = ftsSearch(inner, { ...options, cost: (c) => told.push(c) });
    await node.read(["mutable://app/notes/{id}?search=dent&format=records"]);
    assertEquals(told[0].rowsRead, null);
    assertEquals(told[0].rowsWritten, null);
    assert(told[0].statements > 0);
    assert(told[0].rowsDrained > 0);
    assertEquals(told[0].recordsRead, 1);
    assertEquals(told[0].rowsAnswered, 1);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - cost: a listener that throws, rejects or dawdles changes nothing of the read", async () => {
  const { db, inner, options } = await setup(jsonText);
  try {
    await ftsSearch(inner, options).receive([
      ["mutable://app/notes/1", { title: "Ana dentist" }],
    ]);
    const asking = ["mutable://app/notes/{id}?search=dent"];
    const want: Output[] = [["mutable://app/notes/{id}?search=dent", [
      "mutable://app/notes/1",
    ]]];
    const throwing = ftsSearch(inner, {
      ...options,
      cost: () => {
        throw new Error("the meter is down");
      },
    });
    assertEquals(await throwing.read(asking), want);
    const rejecting = ftsSearch(inner, {
      ...options,
      cost: () => Promise.reject(new Error("the meter is down")),
    });
    assertEquals(await rejecting.read(asking), want);
    // A promise it returns is not awaited: the read is back before it ends.
    let done = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => release = resolve);
    const dawdling = ftsSearch(inner, {
      ...options,
      cost: async () => {
        await held;
        done = true;
      },
    });
    assertEquals(await dawdling.read(asking), want);
    assertEquals(done, false);
    release();
    await held;
    // It is told after the answer is built, outside the deadline: a
    // listener that takes its time cannot turn an answer into a refusal.
    const slow = ftsSearch(inner, {
      ...options,
      deadlineMs: 50,
      cost: () => {
        const until = performance.now() + 80;
        while (performance.now() < until) { /* a listener burning time */ }
      },
    });
    assertEquals(await slow.read(asking), want);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - cost: a read that throws is told too, with what it spent; refusals are counted by code", async () => {
  const { db, executor, inner, options } = await setup(jsonText);
  try {
    await ftsSearch(inner, options).receive([
      ["mutable://app/notes/1", { title: "Ana dentist" }],
      ["mutable://app/notes/2", { title: "Ana zebra" }],
    ]);
    const told: SearchCost[] = [];
    // The node behind fails one plain locator, and rows of one folder; the
    // engine fails a word.
    const failing = Object.create(inner) as typeof inner;
    failing.read = (locators) =>
      locators.includes("mutable://app/broken")
        ? Promise.reject(new Error("disk I/O error"))
        : inner.read(locators);
    const engine: SqliteExecutor = {
      ...executor,
      query(sql, args) {
        if ((args ?? []).some((a) => String(a).includes("zebra"))) {
          throw new Error("fts5: syntax error");
        }
        return executor.query(sql, args);
      },
    };
    const node = ftsSearch(failing, {
      ...options,
      executor: engine,
      cost: (c) => told.push(c),
    });

    // The caller's grammar: thrown before anything is asked.
    await assertRejects(
      () => node.read(["mutable://app/notes/{id}?search="]),
      SearchError,
    );
    assertEquals(told.length, 1);
    assertEquals(told[0].threw, true);
    assertEquals(told[0].slots, []);
    assertEquals(told[0].rowsAnswered, 0);
    assertEquals(told[0].searches, 1);

    // A plain locator that fails throws the read after its searches ran:
    // what they spent is still told.
    told.length = 0;
    await assertRejects(() =>
      node.read([
        "mutable://app/notes/{id}?search=dent",
        "mutable://app/broken",
      ])
    );
    assertEquals(told.length, 1);
    assertEquals(told[0].threw, true);
    assert(told[0].statements > 0, "the search's statements are counted");
    assert(told[0].rowsDrained > 0);
    assertEquals(told[0].slots, []);

    // A search refused in its slot is counted by its code, and the read
    // answers.
    told.length = 0;
    await node.read([
      "mutable://app/notes/{id}?search=dent",
      "mutable://app/notes/{id}?search=zebra",
      "mutable://app/notes/{id}?search=zebra&limit=1",
    ]);
    assertEquals(told[0].threw, false);
    assertEquals(told[0].refusals, { engine: 2 });
    assertEquals(told[0].slots, [
      { at: 0, rowsAnswered: 1, refused: null },
      { at: 1, rowsAnswered: 0, refused: "engine" },
      { at: 2, rowsAnswered: 0, refused: "engine" },
    ]);
    // The statements that failed were asked, and are counted as asked.
    assert(told[0].statements >= 2);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - cost: two reads in flight are each told their own", async () => {
  const { db, executor, inner, options } = await setup(jsonText);
  try {
    const records: Output[] = [];
    for (let i = 0; i < 40; i++) {
      records.push([`mutable://app/a/${String(i).padStart(2, "0")}`, {
        title: "Ana dentist",
      }]);
      records.push([`mutable://app/b/${i}`, { title: "zed" }]);
    }
    await ftsSearch(inner, options).receive(records);
    const metered = counting(executor);
    const told = new Map<readonly string[], SearchCost>();
    const node = ftsSearch(
      new SaveClient(mapJson, BYTES_ENTITY, new SqliteStore("t", metered)),
      {
        ...options,
        executor: metered,
        cost: (cost, locators) => told.set(locators, cost),
      },
    );
    const dense = ["mutable://app/a/{id}?search=dent&format=records"];
    const rare = ["mutable://app/b/{id}?search=zed&limit=1&format=records"];
    // Alone, each in turn. (A node's first read also asks, once, how the
    // database orders text: that statement is the first read's.)
    await node.read(rare);
    const first = told.get(rare)!;
    await node.read(dense);
    await node.read(rare);
    assertEquals(first.statements, told.get(rare)!.statements + 1);
    const alone = { dense: told.get(dense)!, rare: told.get(rare)! };
    // Together: their statements take turns between awaits, and each
    // report still holds its own read's and no other's.
    told.clear();
    metered.ran.length = 0;
    await Promise.all([node.read(dense), node.read(rare)]);
    for (
      const [asked, was] of [[dense, alone.dense], [rare, alone.rare]] as const
    ) {
      const now = told.get(asked)!;
      assertEquals(now.statements, was.statements);
      assertEquals(now.rowsDrained, was.rowsDrained);
      assertEquals(now.rowsRead, was.rowsRead);
      assertEquals(now.recordsRead, was.recordsRead);
      assertEquals(now.slots, was.slots);
    }
    assertEquals(
      alone.dense.rowsDrained + alone.dense.recordsRead +
        alone.rare.rowsDrained + alone.rare.recordsRead,
      sum(metered.ran.map((s) => s.drained)),
    );
  } finally {
    db.close();
  }
});

// ── A batch that fits the engine ─────────────────────────────────────

/** `executor`, refusing what a Durable Object's SQLite refuses. */
function durable(executor: SqliteExecutor): SqliteExecutor & { ran: string[] } {
  const ran: string[] = [];
  const wrapped: SqliteExecutor & { ran: string[] } = {
    ran,
    query(sql, args) {
      const refusal = durableRefuses(sql, args ?? []);
      if (refusal !== null) throw new Error(refusal);
      ran.push(sql);
      return executor.query(sql, args);
    },
    transaction: (fn) => executor.transaction(() => fn(wrapped)),
  };
  return wrapped;
}

Deno.test("fts5 - batch is required, with no default; one the database refuses is refused at mount, not read by read", async () => {
  const { db, executor, inner, options } = await setup(jsonText);
  try {
    for (const batch of [undefined, 0, -1, 2.5, 41, "5", NaN]) {
      assertThrows(
        () =>
          ftsSearch(
            inner,
            { ...options, batch } as unknown as FtsSearchOptions,
          ),
        Error,
        "ftsSearch: batch is required",
        String(batch),
      );
    }
    // SQLite as it ships takes a compound of 40 terms.
    ftsSearch(inner, { ...options, batch: 40 });
    ftsSearch(inner, { ...options, batch: 1 });
    // A Durable Object's takes 5: a node asked to batch 6 is refused when
    // it is mounted, with what the database said.
    const capped = durable(executor);
    assertThrows(
      () => ftsSearch(inner, { ...options, executor: capped, batch: 6 }),
      Error,
      "this database refuses a compound SELECT of 6 terms (too many terms in compound SELECT",
    );
    ftsSearch(inner, { ...options, executor: capped, batch: 5 });
    // backfillFts does not read it.
    const { batch: _batch, ...without } = options;
    await backfillFts(inner, without as FtsSearchOptions);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - a read of 6, 20 and 40 searches runs batches the engine takes: no statement is refused", async () => {
  const { db, executor, inner, options } = await setup(jsonText);
  try {
    const folders = Array.from(
      { length: 40 },
      (_, f) => `mutable://app/f${String(f).padStart(2, "0")}/`,
    );
    const records: Output[] = folders.flatMap((folder) =>
      Array.from({ length: 30 }, (_, i): Output => [
        `${folder}${String(i).padStart(2, "0")}`,
        { title: i % 3 === 0 ? "Ana dentist" : i % 3 === 1 ? "Ana zed" : "k" },
      ])
    );
    for (let at = 0; at < records.length; at += 200) {
      await ftsSearch(inner, options).receive(records.slice(at, at + 200));
    }
    const capped = durable(executor);
    const told: SearchCost[] = [];
    const node = ftsSearch(
      new SaveClient(mapJson, BYTES_ENTITY, new SqliteStore("t", capped)),
      {
        ...options,
        executor: capped,
        batch: 5,
        cost: (cost) => told.push(cost),
      },
    );
    await node.read([`${folders[0]}{id}?search=zed`]);
    for (const count of [1, 5, 6, 20, 40]) {
      for (const query of ["a", "dent", "ana%20zed"]) {
        for (const format of ["", "&format=records"]) {
          const locators = folders.slice(0, count).map((folder) =>
            `${folder}{id}?search=${query}&limit=5${format}`
          );
          capped.ran.length = 0;
          told.length = 0;
          const answers = await node.read(locators);
          const what = `${count} of ${query}${format}`;
          for (const [, slot] of answers) {
            assert(Array.isArray(slot), `${what}: ${JSON.stringify(slot)}`);
            assertEquals(slot.length, 6, what);
          }
          const [cost] = told;
          assertEquals(cost.statementsRefused, 0, what);
          // One statement a side for every five searches, each round.
          const sides = capped.ran.filter((sql) =>
            sql.startsWith("SELECT * FROM (")
          );
          assertEquals(
            sides.length,
            2 * Math.ceil(count / 5) * cost.rounds,
            what,
          );
          for (const sql of sides) {
            assert(sql.split(" UNION ALL ").length <= 5, what);
          }
          assertEquals(cost.rounds, 1, what);
        }
      }
    }
  } finally {
    db.close();
  }
});

// ── Who writes the index ─────────────────────────────────────────────

Deno.test("fts5 - receive is required, with no default: index, or pass when the index is kept elsewhere", async () => {
  const { db, inner, options } = await setup(jsonText);
  try {
    for (const receive of [undefined, null, true, "both", ""]) {
      assertThrows(
        () =>
          ftsSearch(
            inner,
            { ...options, receive } as unknown as FtsSearchOptions,
          ),
        Error,
        "ftsSearch: receive is required",
        String(receive),
      );
    }
    const count = () =>
      (db.prepare(`SELECT count(*) AS n FROM "t_search_docs"`).get() as {
        n: number;
      }).n;
    // "pass": the record goes to the node behind, and the index is not
    // touched. It is somebody else's to keep.
    const reader = ftsSearch(inner, { ...options, receive: "pass" });
    const [kept] = await reader.receive([
      ["mutable://app/notes/1", { title: "Ana dentist" }],
    ]);
    assertEquals(kept.accepted, true);
    assertEquals(count(), 0);
    assertEquals(
      (await reader.read(["mutable://app/notes/1"]))[0][1],
      { title: "Ana dentist" },
    );
    assertEquals(
      (await reader.read(["mutable://app/notes/{id}?search=dent"]))[0][1],
      [],
    );
    assert(
      String((await reader.status()).details?.search).includes(
        "receive writes no index",
      ),
    );
    // "index": this node indexes what the node behind accepted.
    const writer = ftsSearch(inner, { ...options, receive: "index" });
    await writer.receive([
      ["mutable://app/notes/1", { title: "Ana dentist" }],
    ]);
    assertEquals(count(), 1);
    // And the node that only reads finds it: they share the index.
    assertEquals(
      (await reader.read(["mutable://app/notes/{id}?search=dent"]))[0][1],
      ["mutable://app/notes/1"],
    );
    // backfillFts does not read the choice.
    const { receive: _receive, ...without } = options;
    await backfillFts(inner, without);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - a limit of any size is answered: the first round is sized from it, up to a cap", async () => {
  const { db, node } = await setup(jsonText);
  try {
    const records: Output[] = Array.from({ length: 40 }, (_, i) => [
      `mutable://app/n/${String(i).padStart(2, "0")}`,
      { title: i % 2 ? "Ana dentist" : "Ana zed" },
    ]);
    await node.receive(records);
    const want = records.filter((_, i) => i % 2).map(([uri]) => uri);
    for (const limit of ["1", "5", "20", "5000", "10000000000000000000"]) {
      const [[, answer]] = await node.read([
        `mutable://app/n/{id}?search=dent&limit=${limit}`,
      ]);
      const page = (answer as unknown[]).slice(0, -1);
      assertEquals(page, want.slice(0, Math.min(Number(limit), want.length)));
    }
  } finally {
    db.close();
  }
});

// ── x-order=recent ──────────────────────────────────────────────────

/** The protocol of these tests: a record's text is its title, its time `at`. */
const titleOf: TextOf = (_uri, payload) =>
  (payload as { title?: string } | null)?.title ?? null;
const atOf: TimeOf = (_uri, payload) => {
  const at = (payload as { at?: unknown } | null)?.at;
  return typeof at === "number" ? at : null;
};

type Timed = [string, { title: string; at?: number }];

/** URIs in the order `recent` answers: latest first, none last, by URI. */
function latestFirst(records: Timed[]): string[] {
  return records.slice().sort(([ua, a], [ub, b]) => {
    const x = a.at ?? null;
    const y = b.at ?? null;
    if (x !== y) {
      if (x === null) return 1;
      if (y === null) return -1;
      return y - x;
    }
    return compareUris(ua, ub);
  }).map(([uri]) => uri);
}

/** Every page of a paged search, and the locator each page's slot gives. */
async function paged(
  node: { read(locators: string[]): Promise<Output[]> },
  first: string,
): Promise<{ pages: string[][]; slots: string[] }> {
  const pages: string[][] = [];
  const slots: string[] = [];
  for (let at: string | null = first; at !== null;) {
    const [[, answer]] = await node.read([at]);
    const rows = answer as unknown[];
    const [again, { next }] = rows[rows.length - 1] as [
      string,
      { next: string | null },
    ];
    pages.push(
      rows.slice(0, -1).map((row) =>
        typeof row === "string" ? row : (row as Output)[0]
      ),
    );
    slots.push(again);
    at = next === null ? null : again;
    if (pages.length > 2000) throw new Error("the paging does not end");
  }
  return { pages, slots };
}

/** An executor that keeps every statement it ran, and the rows it gave. */
function logged(executor: SqliteExecutor) {
  const out = {
    log: [] as { sql: string; rows: Record<string, unknown>[] }[],
    query(sql: string, args?: unknown[]) {
      const result = executor.query(sql, args);
      out.log.push({ sql, rows: result.rows });
      return result;
    },
    transaction<T>(fn: (tx: SqliteExecutor) => T): T {
      return executor.transaction(() => fn(out));
    },
    /** The statements since the last take that say `part`. */
    take(part: string) {
      const hits = out.log.filter((entry) => entry.sql.includes(part));
      out.log = [];
      return hits;
    },
  };
  return out;
}

/** What tells the walk of the time index, and the engine's candidates. */
const WALK = "INDEXED BY";
const CANDIDATES = "d.recency AS recency";

Deno.test("fts5 - x-order=recent: latest first, then the records with no time, ties by URI, a page at a time", async () => {
  const { db, node } = await setup(titleOf, undefined, undefined, atOf);
  try {
    const N = "mutable://app/notes/";
    const records: Timed[] = [
      [`${N}a`, { title: "dentist", at: 5 }],
      [`${N}b`, { title: "Dentist again", at: 30 }],
      [`${N}c`, { title: "dentist, undated" }],
      [`${N}d`, { title: "dentist", at: 30 }],
      [`${N}e`, { title: "dentist", at: -2 }],
      [`${N}f`, { title: "dentist", at: 0 }],
      [`${N}g`, { title: "dentist, undated too" }],
      [`${N}h`, { title: "dentist", at: 1e21 }],
      [`${N}i`, { title: "dentist", at: 1.5 }],
      [`${N}j`, { title: "something else", at: 99 }],
    ];
    await node.receive(records);
    const order = ["h", "b", "d", "a", "i", "f", "e", "c", "g"].map((id) =>
      `${N}${id}`
    );
    const asked = `${N}{id}?search=dent&x-order=recent`;
    const [[, all]] = await node.read([asked]);
    assertEquals(all, order);

    // A row at a time: each slot names its row and that row's time.
    const one = await paged(node, `${asked}&limit=1`);
    assertEquals(one.pages.flat(), order);
    assertEquals(
      one.slots.map((slot) => {
        const params = new URLSearchParams(slot.split("?")[1]);
        return [params.get("cursor"), params.get("x-after")];
      }),
      [
        [`${N}h`, "1e+21"],
        [`${N}b`, "30"],
        [`${N}d`, "30"],
        [`${N}a`, "5"],
        [`${N}i`, "1.5"],
        [`${N}f`, "0"],
        [`${N}e`, "-2"],
        [`${N}c`, "none"],
        [`${N}g`, "none"],
      ],
    );
    for (const limit of [2, 3, 4, 8, 9, 10]) {
      const { pages } = await paged(node, `${asked}&limit=${limit}`);
      assertEquals(pages.flat(), order, `limit=${limit}`);
      assert(pages.every((page) => page.length <= limit));
    }
    // Rows, where rows are asked for.
    const [[, rows]] = await node.read([
      `${asked}&format=records&limit=2`,
    ]);
    assertEquals((rows as Output[]).slice(0, 2), [
      [`${N}h`, { title: "dentist", at: 1e21 }],
      [`${N}b`, { title: "Dentist again", at: 30 }],
    ]);

    // A cursor is a place in the order, whether or not a row stands there.
    const after = async (cursor: string, key: string) =>
      (await node.read([
        `${asked}&cursor=${encodeURIComponent(cursor)}&x-after=${key}`,
      ]))[0][1];
    assertEquals(await after(`${N}zzz`, "30"), order.slice(3));
    assertEquals(await after(`${N}0`, "30"), order.slice(1));
    assertEquals(await after(`${N}0`, "3"), order.slice(4));
    assertEquals(await after(`${N}f`, "-0"), order.slice(6));
    assertEquals(await after(`${N}c`, "none"), [`${N}g`]);
    assertEquals(await after(`${N}zzz`, "none"), []);
    assertEquals(await after(`${N}0`, "1e99"), order);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - recent is the same found by the walk or by the engine, and each is done when it should be", async () => {
  for (
    const scope of [["mutable://app/"], ["mutable://app/n/{s}/"]]
  ) {
    const { db, executor, inner, options } = await setup(
      titleOf,
      scope,
      undefined,
      atOf,
    );
    try {
      const records: Timed[] = [];
      for (let i = 0; i < 600; i++) {
        const id = String(i).padStart(4, "0");
        const title = i % 3 === 0
          ? "common dentist"
          : i % 97 === 0
          ? "rare words"
          : "other";
        // Few times, so ties are the rule; some records have none.
        const at = i % 7 === 0 ? undefined : (i * 37) % 23;
        records.push([
          `mutable://app/n/${i % 2 ? "a" : "b"}/${id}`,
          at === undefined ? { title } : { title, at },
        ]);
      }
      const log = logged(executor);
      const node = ftsSearch(inner, { ...options, executor: log });
      await node.receive(records);
      for (const folder of ["a", "b"]) {
        const under = records.filter(([uri]) =>
          uri.startsWith(`mutable://app/n/${folder}/`)
        );
        for (const search of ["dent", "rare", "other", "nothing"]) {
          const expected = latestFirst(
            under.filter(([, p]) => p.title.includes(search)),
          );
          for (const limit of [undefined, 1, 5, 7, 50, 400]) {
            const first =
              `mutable://app/n/${folder}/{id}?search=${search}&x-order=recent${
                limit ? `&limit=${limit}` : ""
              }`;
            log.take("");
            const got = limit === undefined
              ? (await node.read([first]))[0][1] as string[]
              : (await paged(node, first)).pages.flat();
            assertEquals(
              got,
              expected,
              `${search} limit=${limit} under ${folder}, scope ${scope}`,
            );
          }
        }
        // A word most records hold, a short page. The first round is sized
        // from the limit: the engine is asked for `limit + 1` candidates
        // and the walk reads three times as many records. Where the scope
        // entry is the folder searched, the walk is done in that round,
        // having read what one round reads and no more. Where it is above
        // both folders, half of what the walk reads is the other folder's,
        // and it may take the round after, twice the size, and no more.
        log.take("");
        await node.read([
          `mutable://app/n/${folder}/{id}?search=other&x-order=recent&limit=5`,
        ]);
        const walks = log.log.filter((entry) => entry.sql.includes(WALK));
        const asks = log.log.filter((entry) => entry.sql.includes(CANDIDATES));
        const rounds = scope[0].includes("{") ? 1 : walks.length;
        assert(rounds === 1 || rounds === 2, `${rounds} rounds, ${scope}`);
        assertEquals(
          [asks.map((e) => e.rows.length), walks.map((e) => e.rows.length)],
          [[6, 12].slice(0, rounds), [18, 36].slice(0, rounds)],
          String(scope),
        );
        // A word few hold: the engine is done before any walk.
        log.take("");
        await node.read([
          `mutable://app/n/${folder}/{id}?search=rare&x-order=recent&limit=5`,
        ]);
        assertEquals(log.log.filter((e) => e.sql.includes(WALK)).length, 0);
        // No limit: every match is wanted, and only the engine is asked.
        log.take("");
        await node.read([
          `mutable://app/n/${folder}/{id}?search=other&x-order=recent`,
        ]);
        assertEquals(log.log.filter((e) => e.sql.includes(WALK)).length, 0);
      }
    } finally {
      db.close();
    }
  }
});

Deno.test("fts5 - a recent search that starts at its scope entry walks that entry's records and no others", async () => {
  const walkedUnder = async (scope: string[]) => {
    const { db, executor, inner, options } = await setup(
      titleOf,
      scope,
      undefined,
      atOf,
    );
    try {
      const log = logged(executor);
      const node = ftsSearch(inner, { ...options, executor: log });
      const records: Timed[] = [];
      // Her 60 records are the oldest of 660: every other member's are
      // later.
      for (let i = 0; i < 660; i++) {
        const member = i < 60 ? "ana" : `m${i % 10}`;
        records.push([
          `mutable://app/orgs/acme/${member}/notes/${
            String(i).padStart(4, "0")
          }`,
          { title: "meeting notes", at: i },
        ]);
      }
      await node.receive(records);
      log.take("");
      const asked =
        "mutable://app/orgs/acme/ana/notes/{id}?search=meet&x-order=recent&limit=5";
      const { pages } = await paged(node, asked);
      assertEquals(
        pages.flat(),
        latestFirst(records.filter(([uri]) => uri.includes("/ana/"))),
      );
      const walked = log.log.filter((e) => e.sql.includes(WALK))
        .flatMap((e) => e.rows.map((row) => String(row.uri)));
      return {
        walked: walked.length,
        others: walked.filter((uri) => !uri.includes("/ana/")).length,
      };
    } finally {
      db.close();
    }
  };
  // Scope entries where searches start: her records only are walked.
  const narrow = await walkedUnder(["mutable://app/orgs/{org}/{account}/"]);
  assertEquals(narrow.others, 0);
  assert(narrow.walked > 0 && narrow.walked <= 12 * 48, String(narrow.walked));
  // One entry above them all: the walk passes the others' later records,
  // and the engine's side, bound by her folder's token, is done first.
  const wide = await walkedUnder(["mutable://app/"]);
  assert(wide.others > 0, JSON.stringify(wide));
});

Deno.test("fts5 - a rewrite writes the time only when it moved, and the words only when they did", async () => {
  const { db, executor, inner, options } = await setup(
    titleOf,
    undefined,
    undefined,
    atOf,
  );
  try {
    const log = logged(executor);
    const node = ftsSearch(inner, { ...options, executor: log });
    const N = "mutable://app/notes/";
    /** The statements one write makes to the index, by their first words. */
    const writes = async (uri: string, payload: unknown) => {
      log.take("");
      await node.receive([[uri, payload]]);
      return log.log.filter((e) => e.sql.includes("t_search"))
        .filter((e) => !e.sql.startsWith("SELECT"))
        .map((e) =>
          e.sql.replace(/"t_search_(\w+)"/g, "$1").split(" WHERE")[0]
        );
    };
    const recent = async () =>
      (await node.read([`${N}{id}?search=note&x-order=recent`]))[0][1];

    assertEquals(await writes(`${N}1`, { title: "note one", at: 10 }), [
      "INSERT INTO docs (uri, words, scope, recency) VALUES (?, ?, ?, ?)",
      "INSERT INTO fts (rowid, words) SELECT id, ? FROM docs",
    ]);
    await node.receive([[`${N}2`, { title: "note two", at: 20 }]]);
    assertEquals(await recent(), [`${N}2`, `${N}1`]);

    // The same again: nothing is written.
    assertEquals(await writes(`${N}1`, { title: "note one", at: 10 }), []);
    // The time moved and the words stand: the row's time, and no FTS row.
    assertEquals(await writes(`${N}1`, { title: "note one", at: 30 }), [
      "UPDATE docs SET recency = ?",
    ]);
    assertEquals(await recent(), [`${N}1`, `${N}2`]);
    // The words moved and the time stands: no time is named.
    assertEquals(await writes(`${N}1`, { title: "note one more", at: 30 }), [
      "DELETE FROM fts",
      "UPDATE docs SET words = ?",
      "INSERT INTO fts (rowid, words) SELECT id, ? FROM docs",
    ]);
    // Both moved.
    assertEquals(await writes(`${N}1`, { title: "note one", at: 5 }), [
      "DELETE FROM fts",
      "UPDATE docs SET words = ?, recency = ?",
      "INSERT INTO fts (rowid, words) SELECT id, ? FROM docs",
    ]);
    assertEquals(await recent(), [`${N}2`, `${N}1`]);
    // Its time taken away: it comes after every record that has one.
    assertEquals(await writes(`${N}2`, { title: "note two" }), [
      "UPDATE docs SET recency = ?",
    ]);
    assertEquals(await recent(), [`${N}1`, `${N}2`]);
    assertEquals(await writes(`${N}2`, { title: "note two", at: 0 }), [
      "UPDATE docs SET recency = ?",
    ]);
    assertEquals(await writes(`${N}2`, { title: "note two", at: -0 }), []);
    // A record with no words keeps no row, whatever its time.
    assertEquals(await writes(`${N}3`, { title: "", at: 50 }), []);
    assertEquals(await writes(`${N}1`, null), [
      "DELETE FROM fts",
      "DELETE FROM docs",
    ]);
    assertEquals(await recent(), [`${N}2`]);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - times are asked of a new index; an index made without them refuses recent until it is made again and filled", async () => {
  // times has no default.
  const blank = new Database(":memory:");
  try {
    assertThrows(
      () =>
        provisionFtsSearch(
          executorOf(blank),
          "t_search",
          { prefixes: [] } as unknown as FtsSchemaOptions,
        ),
      Error,
      "times must be true",
    );
    assertEquals(blank.prepare("SELECT name FROM sqlite_master").all(), []);
  } finally {
    blank.close();
  }
  assertEquals(
    ftsSearchSchema("t_search", { prefixes: [], times: false }).length,
    3,
  );
  const withTimes = ftsSearchSchema("t_search", { prefixes: [], times: true });
  assertEquals(withTimes.length, 4);
  assert(withTimes[0].includes("recency TEXT NOT NULL"), withTimes[0]);
  assert(
    withTimes[3].startsWith('CREATE INDEX IF NOT EXISTS "t_search_recent"'),
  );

  // An index as it was made before times were kept, holding records.
  const { db, executor, inner, options, node } = await setup(titleOf);
  const version = () =>
    Number(
      executor.query(`SELECT version FROM "t_search_layout"`).rows[0].version,
    );
  const made = () =>
    executor.query(
      `SELECT name FROM sqlite_master WHERE name LIKE 't_search%' AND name NOT LIKE 't_search_fts_%' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    ).rows.map((row) => row.name);
  try {
    const N = "mutable://app/notes/";
    const records: Timed[] = [
      [`${N}1`, { title: "old note", at: 3 }],
      [`${N}2`, { title: "old note", at: 9 }],
      [`${N}3`, { title: "old note" }],
      [`${N}4`, { title: "old note", at: 6 }],
    ];
    await node.receive(records);
    assertEquals(version(), FTS_LAYOUT);
    assertEquals(made(), [
      "t_search_docs",
      "t_search_fts",
      "t_search_layout",
      "t_search_vocab",
    ]);
    const asked = `${N}{id}?search=old`;
    const uris = records.map(([uri]) => uri);
    // With no timeOf it refuses recent as it always did.
    await assertRejects(
      () => node.read([`${asked}&x-order=recent`]),
      SearchError,
      "recent needs the protocol's timeOf",
    );

    // The node is given a timeOf. The index holds no time for any record:
    // it answers as before, and refuses recent rather than guess an order.
    const timed: FtsSearchOptions = { ...options, timeOf: atOf };
    const later = ftsSearch(inner, timed);
    assertEquals((await later.read([asked]))[0][1], uris);
    assertEquals(
      ((await later.read([`${asked}&x-order=relevance`]))[0][1] as string[])
        .slice().sort(),
      uris,
    );
    const refused = await assertRejects(
      () => later.read([`${asked}&x-order=recent`]),
      SearchError,
      "this index keeps no time for its records",
    );
    assertEquals(refused.code, "INVALID_URI");
    const told = (await later.status()).details?.search as string;
    assert(told.includes("x-order=recent is refused"), told);
    assert(told.includes("provision again with times: true"), told);
    // A write through it keeps no time either, and is found as before.
    await later.receive([[`${N}5`, { title: "old note", at: 1 }]]);
    assertEquals((await later.read([asked]))[0][1], [...uris, `${N}5`]);

    // Provisioning again with times does not change an index already made.
    provisionFtsSearch(executor, "t_search", { prefixes: [], times: true });
    assertEquals(version(), FTS_LAYOUT);
    assertEquals(made().includes("t_search_recent"), false);
    await assertRejects(
      () => ftsSearch(inner, timed).read([`${asked}&x-order=recent`]),
      SearchError,
    );
    await backfillFts(inner, timed);
    await assertRejects(
      () => ftsSearch(inner, timed).read([`${asked}&x-order=recent`]),
      SearchError,
    );

    // Dropped, made again with times and filled: recent is answered.
    for (const name of ["docs", "fts", "vocab", "layout"]) {
      db.exec(`DROP TABLE "t_search_${name}"`);
    }
    provisionFtsSearch(executor, "t_search", { prefixes: [], times: true });
    assertEquals(version(), FTS_LAYOUT_TIMES);
    assert(made().includes("t_search_recent"));
    await backfillFts(inner, timed);
    const filled = ftsSearch(inner, timed);
    assertEquals(
      (await filled.read([`${asked}&x-order=recent`]))[0][1],
      [`${N}2`, `${N}4`, `${N}1`, `${N}5`, `${N}3`],
    );
    assert(
      ((await filled.status()).details?.search as string).includes(
        "x-order=relevance or x-order=recent; receive indexes",
      ),
    );
    // Made without times again: asked of a new index only.
    provisionFtsSearch(executor, "t_search", { prefixes: [], times: false });
    assertEquals(version(), FTS_LAYOUT_TIMES);

    // An index that keeps times refuses a node that has none to give.
    assertThrows(
      () => ftsSearch(inner, options),
      Error,
      "keeps each record's time",
    );
    await assertRejects(
      () => backfillFts(inner, options),
      Error,
      "keeps each record's time",
    );
    // And timeOf itself has no default.
    assertThrows(
      () =>
        ftsSearch(
          inner,
          { ...options, timeOf: undefined } as unknown as FtsSearchOptions,
        ),
      Error,
      "timeOf is required",
    );
  } finally {
    db.close();
  }
});

Deno.test("fts5 - backfill gives a record its time, and moves it when the record's time moved", async () => {
  const { db, executor, inner, options } = await setup(
    titleOf,
    undefined,
    undefined,
    atOf,
  );
  try {
    const log = logged(executor);
    const timed = { ...options, executor: log };
    const node = ftsSearch(inner, timed);
    const N = "mutable://app/notes/";
    const records: Timed[] = [];
    for (let i = 0; i < 40; i++) {
      records.push([
        `${N}${String(i).padStart(2, "0")}`,
        i % 6 === 0
          ? { title: "filled note" }
          : { title: "filled note", at: (i * 7) % 11 },
      ]);
    }
    // Past the wrapper: the index learns of them by backfill alone.
    await inner.receive(records);
    await backfillAll(inner, timed, 9);
    const asked = `${N}{id}?search=fill&x-order=recent`;
    assertEquals((await node.read([asked]))[0][1], latestFirst(records));

    // One record's time moves, its words stand.
    records[3] = [records[3][0], { title: "filled note", at: 1000 }];
    records[6] = [records[6][0], { title: "filled note", at: -4 }];
    await inner.receive([records[3], records[6]]);
    log.take("");
    await backfillAll(inner, timed, 9);
    assertEquals(
      log.log.filter((e) => !e.sql.startsWith("SELECT")).map((e) =>
        e.sql.split(" WHERE")[0]
      ),
      [
        `UPDATE "t_search_docs" SET recency = ?`,
        `UPDATE "t_search_docs" SET recency = ?`,
      ],
    );
    assertEquals((await node.read([asked]))[0][1], latestFirst(records));
    assertEquals(
      (await paged(node, `${asked}&limit=7`)).pages.flat(),
      latestFirst(records),
    );
    // In step: a rerun writes nothing.
    log.take("");
    await backfillAll(inner, timed, 9);
    assertEquals(log.log.filter((e) => !e.sql.startsWith("SELECT")), []);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - a time that is not a finite number is refused loudly, as a text that throws is", async () => {
  for (const bad of [NaN, Infinity, "2026-01-01"]) {
    const { db, node } = await setup(
      titleOf,
      undefined,
      undefined,
      () => bad as unknown as number,
    );
    try {
      await assertRejects(
        () => node.receive([["mutable://app/notes/1", { title: "a note" }]]),
        Error,
        "a time is a finite number or null",
      );
      // A record with no words is asked for no time.
      await node.receive([["mutable://app/notes/2", { title: "" }]]);
    } finally {
      db.close();
    }
  }
});

Deno.test("fts5 - recent: a row the node behind no longer holds is skipped, and the page still fills", async () => {
  const { db, inner, node } = await setup(
    titleOf,
    undefined,
    undefined,
    atOf,
  );
  try {
    const records: Timed[] = [5, 3, undefined, 9, undefined, 7].map((at, i) => [
      `mutable://app/notes/${i}`,
      at === undefined
        ? { title: "Ana dentist" }
        : { title: "Ana dentist", at },
    ]);
    await node.receive(records);
    const order = latestFirst(records);
    // The node behind takes deletes the index has not followed yet: the
    // second latest, and the first of the two with no time.
    const gone = [order[1], order[4]];
    await inner.receive(gone.map((uri) => [uri, null]));
    const left = order.filter((uri) => !gone.includes(uri));
    const { pages } = await paged(
      node,
      "mutable://app/notes/{id}?search=dent&format=records&x-order=recent&limit=2",
    );
    assertEquals(pages, [[left[0], left[1]], [left[2], left[3]]]);
  } finally {
    db.close();
  }
});

Deno.test("fts5 - recent in a batch: each search answers what it answers alone, beside URI order and relevance", async () => {
  const { db, node } = await setup(titleOf, undefined, [1, 2, 3], atOf);
  try {
    const records: Timed[] = [];
    for (let i = 0; i < 240; i++) {
      records.push([
        `mutable://app/orgs/o${i % 3}/u${i % 4}/notes/${
          String(i).padStart(3, "0")
        }`,
        {
          title: i % 5 === 0 ? "Ana dentist" : "ana anatomy",
          ...(i % 9 === 0 ? {} : { at: (i * 13) % 31 }),
        },
      ]);
    }
    await node.receive(records);
    const locators = [
      "mutable://app/orgs/o0/{u}/notes/{id}?search=an&x-order=recent&limit=5",
      "mutable://app/orgs/o1/u1/notes/{id}?search=dent&x-order=recent",
      "mutable://app/orgs/o2/**?fn=find&format=uris&search=a&x-order=recent&limit=3",
      "mutable://app/orgs/o0/{u}/notes/{id}?search=an&limit=5",
      "mutable://app/orgs/o0/{u}/notes/{id}?search=an&x-order=relevance&limit=5",
      "mutable://app/orgs/{o}/{u}/notes/{id}?search=dent&x-order=recent&limit=40",
      "mutable://app/orgs/o1/u1/notes/{id}?search=zzz&x-order=recent&limit=5",
    ];
    const together = await node.read(locators);
    assertEquals(together.map(([locator]) => locator), locators);
    for (const [i, locator] of locators.entries()) {
      const [[, alone]] = await node.read([locator]);
      assertEquals(together[i][1], alone, locator);
    }
    const first = (together[0][1] as unknown[]).slice(0, 5);
    assertEquals(
      first,
      latestFirst(records.filter(([uri]) => uri.includes("/o0/"))).slice(0, 5),
    );
  } finally {
    db.close();
  }
});

Deno.test("fts5 - recent: past the deadline no statement starts, and the searches not answered are refused naming FTS5", async () => {
  const { db, executor, inner, options } = await setup(
    titleOf,
    ["mutable://app/"],
    [1, 2, 3],
    atOf,
  );
  try {
    const folders = ["a", "b", "c", "d"];
    await ftsSearch(inner, options).receive(
      folders.map((f) => [`mutable://app/${f}/1`, {
        title: "Ana dentist",
        at: 1,
      }]),
    );
    const engine = slowed(executor, (sql) => sql.includes(" MATCH "), 70);
    const node = ftsSearch(inner, {
      ...options,
      executor: engine,
      deadlineMs: 100,
    });
    const locators = folders.map((f) =>
      `mutable://app/${f}/{id}?search=ana&x-order=recent&limit=5`
    );
    const answers = await node.read(locators);
    assertEquals(engine.slow, 2);
    assertEquals((answers[0][1] as unknown[])[0], "mutable://app/a/1");
    assertEquals((answers[1][1] as unknown[])[0], "mutable://app/b/1");
    for (const [, payload] of answers.slice(2)) {
      assert(isSearchRefusal(payload), JSON.stringify(payload));
      assertEquals(payload.refused.code, "deadline");
      assertEquals(payload.refused.waitingOn, "FTS5");
    }
  } finally {
    db.close();
  }
});

Deno.test("fts5 - a time is kept as text that orders as the times do, and reads back as it was", () => {
  const times = [
    0,
    -0,
    1,
    -1,
    1.5,
    -1.5,
    5e-324,
    -5e-324,
    Number.MAX_VALUE,
    -Number.MAX_VALUE,
    2 ** 53,
    2 ** 53 + 2,
    2 ** 63,
    -(2 ** 63),
    1e21,
    -1e21,
    1_700_000_000_000,
    1_700_000_000_000.5,
    0.1 + 0.2,
  ];
  // And any 64 bits that are a finite number.
  const view = new DataView(new ArrayBuffer(8));
  let seed = 7;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  while (times.length < 4000) {
    view.setUint32(0, next());
    view.setUint32(4, next());
    const time = view.getFloat64(0);
    if (Number.isFinite(time)) times.push(time);
  }
  for (const time of times) {
    const kept = recencyOf(time);
    assert(/^[0-9a-f]{16}$/.test(kept), kept);
    // Minus zero is zero.
    assert(Object.is(timeOfRecency(kept), time === 0 ? 0 : time), `${time}`);
  }
  assertEquals(recencyOf(-0), recencyOf(0));
  assertEquals(timeOfRecency(recencyOf(null)), null);
  // Ascending as text is latest first, and none after them all.
  const byText = [...times, null].map(recencyOf).sort(compareUris);
  const latest = [...new Set(times.map((t) => t === 0 ? 0 : t))]
    .sort((a, b) => b - a);
  assertEquals(
    [...new Set(byText)].map(timeOfRecency),
    [...latest, null],
  );
});
