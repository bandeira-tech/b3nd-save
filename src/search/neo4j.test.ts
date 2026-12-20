/// <reference lib="deno.ns" />
/**
 * `neo4jSearch`: `?search=` answered from a Neo4j graph of the URI tree.
 *
 * The unit tests run anywhere. The integration tests run against a real
 * Neo4j and skip unless `B3ND_NEO4J_URL` names one (its HTTP port):
 *
 *     podman run -d --name b3nd-search-neo4j -p 127.0.0.1:7474:7474 -p 127.0.0.1:7687:7687 \
 *       -e NEO4J_AUTH=none docker.io/library/neo4j:5
 *     B3ND_NEO4J_URL=http://localhost:7474 deno test -A src/search/neo4j.test.ts
 *
 * They wipe the database they are pointed at.
 */

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../clients/mod.ts";
import { BYTES_ENTITY } from "../entity.ts";
import { MemoryStore } from "../memory/mod.ts";
import { neo4jHttp } from "../../tests/helpers/neo4j-http.ts";
import { searchConformance, type SearchSubject } from "./conformance.ts";
import { compareUris } from "./locator.ts";
import { backfillReach, coversReach } from "./reach.ts";
import {
  backfillNeo4j,
  dropNeo4jSpace,
  foldersOf,
  type Neo4jExecutor,
  neo4jSearch,
  type Neo4jSearchOptions,
  orderKey,
  provisionNeo4jSearch,
} from "./neo4j.ts";
import { jsonText, SearchError, type TextOf } from "./text.ts";

const encoder = new TextEncoder();

/** What the wire carries: a payload as JSON bytes, or null to delete. */
const asBytes = (outputs: Output[]): Output[] =>
  outputs.map(([uri, payload]) => [
    uri,
    payload === null ? null : encoder.encode(JSON.stringify(payload)),
  ]);

/** An executor that records what it is asked and answers nothing. */
function recording() {
  const calls: { cypher: string; params?: Record<string, unknown> }[] = [];
  const executor: Neo4jExecutor = {
    run: (cypher, params) => {
      calls.push({ cypher, params });
      return Promise.resolve([]);
    },
  };
  return { calls, executor };
}

// ── units ────────────────────────────────────────────────────────────

Deno.test("neo4j - orderKey orders as code points do, under UTF-16 comparison", () => {
  const points = [
    0x41,
    0x7a,
    0xe9,
    0x4e2d,
    0xd7fe,
    0xd7ff,
    0xe000,
    0xfb01,
    0xffff,
    0x10000,
    0x1f600,
    0x10ffff,
  ];
  let s = 7;
  const random = () => (s = (s * 1103515245 + 12345) >>> 0) / 4294967296;
  const strings = Array.from({ length: 400 }, () =>
    "a/" + Array.from(
      { length: Math.floor(random() * 4) },
      () => String.fromCodePoint(points[Math.floor(random() * points.length)]),
    ).join(""));
  const utf16 = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  for (const a of strings) {
    const ka = orderKey(a);
    assert(!/[\uD800-\uDFFF]/.test(ka), `a key holds a surrogate: ${a}`);
    for (const b of strings.slice(0, 60)) {
      const kb = orderKey(b);
      assertEquals(
        Math.sign(utf16(ka, kb)),
        Math.sign(compareUris(a, b)),
        `${JSON.stringify(a)} vs ${JSON.stringify(b)}`,
      );
      assertEquals(kb.startsWith(ka), b.startsWith(a));
    }
  }
  // The plain URIs a node mostly holds are their own key.
  assertEquals(orderKey("mutable://app/x/1"), "mutable://app/x/1");
  // And JavaScript's own order is not code-point order: the reason for it.
  assert("a\u{1F600}" < "a￿");
  assert(compareUris("a\u{1F600}", "a￿") > 0);
});

Deno.test("neo4j - foldersOf names every '/'-ended folder above a URI", () => {
  assertEquals(foldersOf("mutable://app/orgs/acme/n/1"), [
    "mutable://",
    "mutable://app/",
    "mutable://app/orgs/",
    "mutable://app/orgs/acme/",
    "mutable://app/orgs/acme/n/",
  ]);
  assertEquals(foldersOf("mutable://app/dir/"), [
    "mutable://",
    "mutable://app/",
  ]);
  assertEquals(foldersOf("plain"), []);
});

Deno.test("neo4j - receive sends folded words, the last write of a URI, and deletes", async () => {
  const { calls, executor } = recording();
  const node = neo4jSearch({
    executor,
    space: "t",
    covers: () => true,
    textOf: (uri, payload) =>
      uri.endsWith("sealed") ? null : (payload as { t: string }).t,
  });
  const results = await node.receive([
    ["mutable://a/1", { t: "José ﬁle José" }],
    ["mutable://a/2", { t: "first" }],
    ["mutable://a/2", { t: "second" }],
    ["mutable://a/3", null],
    ["mutable://a/sealed", { t: "hidden" }],
    ["mutable://a/4", { t: "!!" }],
  ]);
  assertEquals(results.every((r) => r.accepted), true);
  assertEquals(calls.length, 1);
  const rows = calls[0].params!.rows as {
    uri: string;
    words: string[] | null;
    folders: string[];
  }[];
  assertEquals(
    rows.map((r) => [r.uri, r.words]),
    [
      ["mutable://a/1", ["jose", "file"]],
      ["mutable://a/2", ["second"]],
      ["mutable://a/3", null],
      ["mutable://a/sealed", null],
      ["mutable://a/4", null],
    ],
  );
  assertEquals(rows[0].folders, ["mutable://", "mutable://a/"]);
});

Deno.test("neo4j - a write the graph refuses is answered as not accepted", async () => {
  const node = neo4jSearch({
    executor: { run: () => Promise.reject(new Error("down")) },
    space: "t",
    covers: () => true,
    textOf: jsonText,
  });
  const results = await node.receive([["mutable://a/1", { t: "x" }]]);
  assertEquals(results[0].accepted, false);
  assert(results[0].error?.includes("down"));
});

Deno.test("neo4j - read refuses before it asks the graph anything", async () => {
  const { calls, executor } = recording();
  const node = neo4jSearch({
    executor,
    space: "t",
    covers: () => true,
    textOf: jsonText,
  });
  const refused = async (locators: string[]) => {
    const e = await assertRejects(() => node.read(locators), SearchError);
    assertEquals((e as SearchError).code, "INVALID_URI");
  };
  // Not a search, even beside one.
  await refused(["mutable://a/1"]);
  await refused(["mutable://a/{id}?search=x", "mutable://a/**?fn=find"]);
  // No words, too many words.
  await refused(["mutable://a/{id}?search=%20"]);
  await refused(["mutable://a/{id}?search=a%20b%20c%20d%20e%20f%20g%20h%20i"]);
  // Rows, with no store to read them from: a template with
  // format=records, a glob listing without format=uris.
  await refused(["mutable://a/{id}?search=x&format=records"]);
  await refused(["mutable://a/**?fn=find&search=x"]);
  assertEquals(calls.length, 0);
  // Nothing to observe.
  const it = node.observe(["mutable://a/**"], new AbortController().signal);
  await assertRejects(() => it[Symbol.asyncIterator]().next(), SearchError);
});

Deno.test("neo4j - a batch of searches is one statement per round, answers in input order", async () => {
  const calls: Record<string, unknown>[] = [];
  const executor: Neo4jExecutor = {
    run(_cypher, params) {
      calls.push(params!);
      const asks = params!.asks as { i: number; terms: string[] }[];
      return Promise.resolve(asks.map((ask) => ({
        i: ask.i,
        mode: "words",
        hits: ask.terms[0] === "b"
          ? ["mutable://r2/b2", "mutable://r2/b1"]
          : ["mutable://r1/a1"],
        scanned: null,
        last: null,
      })));
    },
  };
  const node = neo4jSearch({
    executor,
    space: "t",
    covers: () => true,
    textOf: jsonText,
  });
  const answers = await node.read([
    "mutable://r1/{id}?search=a",
    "mutable://r2/{id}?search=b&limit=1",
  ]);
  assertEquals(calls.length, 1);
  assertEquals(answers[0], ["mutable://r1/{id}?search=a", ["mutable://r1/a1"]]);
  assertEquals(answers[1][1], [
    "mutable://r2/b1",
    [
      "mutable://r2/{id}?search=b&limit=1&cursor=mutable%3A%2F%2Fr2%2Fb1",
      { next: "mutable://r2/b1" },
    ],
  ]);
  assertThrows(() => neo4jSearch({} as Neo4jSearchOptions));
});

Deno.test("neo4j - a write the index does not cover sends nothing; space and covers are required", async () => {
  const { calls, executor } = recording();
  const node = neo4jSearch({
    executor,
    space: "app.notes@1",
    covers: (uri) => uri.startsWith("mutable://a/n/"),
    textOf: jsonText,
  });
  const results = await node.receive([
    ["mutable://a/links/1", { t: "x" }],
    ["mutable://a/links/2", null],
  ]);
  assertEquals(results.every((r) => r.accepted), true);
  assertEquals(calls.length, 0);
  await node.receive([["mutable://a/n/1", { t: "x" }]]);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].params!.space, "app.notes@1");
  const [row] = calls[0].params!.rows as { dir: string }[];
  assertEquals(row.dir, "mutable://a/n/");
  for (
    const missing of [
      { executor, covers: () => true, textOf: jsonText },
      { executor, space: "", covers: () => true, textOf: jsonText },
      { executor, space: "s", textOf: jsonText },
    ]
  ) {
    assertThrows(() => neo4jSearch(missing as unknown as Neo4jSearchOptions));
  }
});

// ── integration ──────────────────────────────────────────────────────

const URL = Deno.env.get("B3ND_NEO4J_URL");
const ignore = !URL;
const SEEDS = [1, 2, 3, 4, 5, 6];

async function connect() {
  const executor = neo4jHttp(URL!);
  await provisionNeo4jSearch(executor);
  await executor.wipe();
  return executor;
}

async function memoryStore(): Promise<ProtocolInterfaceNode> {
  const store = new MemoryStore();
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  return new SaveClient(mapToBytes, BYTES_ENTITY, store);
}

/**
 * The subject of the check: writes go to the store and to the search
 * node; `?search=` reads go to the search node, every other read to the
 * store.
 */
/** How often each way of answering was taken, and how often a walk gave way. */
const ways = {
  none: 0,
  words: 0,
  rest: 0,
  walk: 0,
  afterWalk: 0,
  ranked: 0,
};

async function subject(
  textOf: TextOf,
  options: Partial<Neo4jSearchOptions> = {},
) {
  const http = await connect();
  const executor: Neo4jExecutor = {
    async run(cypher, params) {
      const rows = await http.run(cypher, params);
      const asks = params?.asks as { i: number; walked: number }[] | undefined;
      for (const row of asks ? rows : []) {
        ways[row.mode as "none" | "words" | "rest" | "walk" | "ranked"]++;
        if (asks![Number(row.i)].walked > 0) ways.afterWalk++;
      }
      return rows;
    },
  };
  const store = await memoryStore();
  const search = neo4jSearch({
    executor,
    space: "t",
    covers: () => true,
    textOf,
    store,
    ...options,
  });
  const read = async (locators: string[]): Promise<Output[]> => {
    const searches = locators.filter((l) => l.includes("search="));
    const rest = locators.filter((l) => !l.includes("search="));
    const found = searches.length > 0 ? await search.read(searches) : [];
    const kept = rest.length > 0 ? await store.read(rest) : [];
    return locators.map((l) =>
      l.includes("search=") ? found.shift()! : kept.shift()!
    );
  };
  const write = async (outputs: Output[]) => {
    const bytes = asBytes(outputs);
    const stored = await store.receive(bytes);
    if (!stored.every((r) => r.accepted)) throw new Error("store refused");
    const indexed = await search.receive(bytes);
    if (!indexed.every((r) => r.accepted)) {
      throw new Error(
        `search refused: ${JSON.stringify(indexed.find((r) => !r.accepted))}`,
      );
    }
  };
  return { executor, store, search, read, write };
}

Deno.test({
  name: "neo4j - Neo4j compares strings by UTF-16 unit, not by code point",
  ignore,
  async fn() {
    const executor = neo4jHttp(URL!);
    const a = "a\u{1F600}";
    const b = "a￿";
    const [row] = await executor.run(
      "RETURN $a < $b AS lt, [x IN [$b, $a] | x] AS xs",
      { a, b },
    );
    // Neo4j: a < b. Code points: a > b.
    assertEquals(row.lt, true);
    assert(compareUris(a, b) > 0);
    const [sorted] = await executor.run(
      "UNWIND [$b, $a] AS x WITH x ORDER BY x RETURN collect(x) AS xs",
      { a, b },
    );
    assertEquals(sorted.xs, [a, b]);
    // Their keys compare as the URIs do.
    const [keyed] = await executor.run("RETURN $a < $b AS lt", {
      a: orderKey(a),
      b: orderKey(b),
    });
    assertEquals(keyed.lt, false);
  },
});

Deno.test({
  name: "neo4j - searchConformance passes",
  ignore,
  sanitizeResources: false,
  async fn() {
    for (const seed of SEEDS) {
      // Half the seeds with a page of 3, so a search turns many rounds and
      // a dense word walks, fills nothing, and goes on from the words.
      const page = seed % 2 === 0 ? 3 : undefined;
      const { found, searches } = await searchConformance(
        async (textOf, timeOf) => {
          const s = await subject(textOf, { page, timeOf });
          return { write: s.write, read: s.read } satisfies SearchSubject;
        },
        {
          seed,
          globs: true,
          rewrite: true,
          deletes: true,
          orders: ["relevance", "recent"],
        },
      );
      console.log(
        `seed ${seed} page ${
          page ?? 256
        }: ${searches} searches, ${found} found`,
      );
      assert(found > 0, `seed ${seed} found nothing`);
    }
    // Every way of answering that a word of the corpus can take was taken:
    // from the words, a walk, and a walk that gave way to the words. (Every
    // search of the check starts some word, so none finds no edges.)
    console.log(`rounds by way: ${JSON.stringify(ways)}`);
    assert(ways.words > 0 && ways.walk > 0);
    assert(ways.afterWalk > 0);
  },
});

Deno.test({
  name:
    "neo4j - searchConformance passes when writes reach the graph only by backfill",
  ignore,
  sanitizeResources: false,
  async fn() {
    for (const seed of [1, 2]) {
      await searchConformance(async (textOf, timeOf) => {
        const s = await subject(textOf, { timeOf });
        return {
          write: async (outputs) => {
            const stored = await s.store.receive(asBytes(outputs));
            if (!stored.every((r) => r.accepted)) throw new Error("refused");
            let mark: string | null = null;
            let runs = 0;
            do {
              ({ mark } = await backfillNeo4j(s.store, s.search, {
                prefix: "mutable://app/",
                budget: 50,
                from: mark,
              }));
              if (++runs > 1000) throw new Error("backfill does not finish");
            } while (mark !== null);
          },
          read: s.read,
        };
      }, { seed, globs: true, orders: ["relevance", "recent"] });
    }
  },
});

Deno.test({
  name:
    "neo4j - backfill repairs a missed write and a missed delete, then writes nothing new",
  ignore,
  sanitizeResources: false,
  async fn() {
    const s = await subject(jsonText);
    await s.write([["mutable://app/n/1", { t: "kept" }], [
      "mutable://app/n/2",
      { t: "dropped" },
    ]]);
    // The store takes a write and a delete the search node never sees.
    await s.store.receive(asBytes([
      ["mutable://app/n/3", { t: "missed" }],
      ["mutable://app/n/2", null],
    ]));
    const ask = (q: string) =>
      s.search.read([`mutable://app/n/{id}?search=${q}`]).then((
        [[, a]],
      ) => a);
    assertEquals(await ask("missed"), []);
    assertEquals(await ask("dropped"), ["mutable://app/n/2"]);
    const first = await backfillNeo4j(s.store, s.search, {
      prefix: "mutable://app/",
    });
    assertEquals(first, { mark: null, records: 2, removed: 1 });
    assertEquals(await ask("missed"), ["mutable://app/n/3"]);
    assertEquals(await ask("dropped"), []);
    const again = await backfillNeo4j(s.store, s.search, {
      prefix: "mutable://app/",
    });
    assertEquals(again.removed, 0);
    await assertRejects(() =>
      backfillNeo4j(s.store, s.store, { prefix: "mutable://app/" })
    );
  },
});

Deno.test({
  name:
    "neo4j - URIs past the Basic Multilingual Plane page in code-point order",
  ignore,
  sanitizeResources: false,
  async fn() {
    const s = await subject(jsonText);
    const ids = ["a", "a￿", "a\u{1F600}", "a", "a퟿", "b", "\u{10FFFF}"];
    await s.write(
      ids.map((id): Output => [`mutable://app/x/${id}`, { t: "same" }]),
    );
    const want = ids.map((id) => `mutable://app/x/${id}`).sort(compareUris);
    for (const page of [1, 2, 3, undefined]) {
      const got: string[] = [];
      let at: string | null = `mutable://app/x/{id}?search=same${
        page === undefined ? "" : `&limit=${page}`
      }`;
      while (at !== null) {
        const [[, answer]] = await s.search.read([at]);
        const rows = answer as unknown[];
        if (page === undefined) {
          got.push(...(rows as string[]));
          break;
        }
        const [again, { next }] = rows[rows.length - 1] as [
          string,
          { next: string | null },
        ];
        got.push(...(rows.slice(0, -1) as string[]));
        at = next === null ? null : again;
      }
      assertEquals(got, want, `limit ${page}`);
    }
  },
});

Deno.test({
  name: "neo4j - a batch answers what each locator answers alone",
  ignore,
  sanitizeResources: false,
  async fn() {
    const s = await subject(jsonText, { page: 4 });
    const vocabulary = ["alpha", "alpine", "beta", "gamma", "delta", "dense"];
    let n = 11;
    const random = () => (n = (n * 1103515245 + 12345) >>> 0) / 4294967296;
    const records: Output[] = [];
    for (const owner of ["o1", "o2", "o3", "o4"]) {
      for (let i = 0; i < 40; i++) {
        const said = ["dense"];
        for (let k = 0; k < 3; k++) {
          said.push(vocabulary[Math.floor(random() * vocabulary.length)]);
        }
        if (owner === "o3" && i % 13 === 0) said.push("rare");
        records.push([`mutable://app/${owner}/notes/${i}`, {
          t: said.join(" "),
        }]);
      }
    }
    await s.write(records);
    const locators = [
      "mutable://app/o1/notes/{id}?search=alp&limit=5",
      "mutable://app/o2/notes/{id}?search=dense&limit=3",
      "mutable://app/o3/notes/{id}?search=rare",
      "mutable://app/o4/notes/{id}?search=absent",
      "mutable://app/o1/notes/{id}?search=dense%20beta&format=records&limit=2",
      "mutable://app/o2/**?fn=find&search=gam&limit=4",
      "mutable://app/{owner}/notes/{id}?search=rare&limit=1&cursor=mutable%3A%2F%2Fapp%2Fo3%2Fnotes%2F0",
      "mutable://app/o3/notes/{id}?search=de&limit=7&cursor=mutable%3A%2F%2Fapp%2Fo3%2Fnotes%2F2",
      "mutable://app/o1/notes/{id}?search=alp&limit=5",
    ];
    const together = await s.search.read(locators);
    const alone: Output[] = [];
    for (const locator of locators) {
      alone.push(...await s.search.read([locator]));
    }
    assertEquals(together, alone);
    assertEquals(together.map(([l]) => l), locators);
    // The records come from the store.
    const records4 = together[4][1] as unknown[];
    assert(records4.length > 1);
    assert((records4[0] as Output)[1] instanceof Uint8Array);
  },
});

Deno.test({
  name:
    "neo4j - two spaces over the same records answer apart; filling or dropping one leaves the other alone",
  ignore,
  sanitizeResources: false,
  async fn() {
    const http = await connect();
    const store = await memoryStore();
    const decoder = new TextDecoder();
    const field = (name: string): TextOf => (_uri, payload) =>
      (JSON.parse(decoder.decode(payload as Uint8Array)) as Record<
        string,
        string
      >)[name] ?? null;
    const NOTES = "mutable://app/orgs/{org}/{space}/notes/{id}";
    const titles = neo4jSearch({
      executor: http,
      space: "app.titles@1",
      covers: () => true,
      textOf: field("title"),
      store,
    });
    const bodies = neo4jSearch({
      executor: http,
      space: "app.bodies@1",
      covers: (uri) => /\/notes\/[^/]+$/.test(uri),
      textOf: field("body"),
      store,
    });
    const records: Output[] = [];
    for (let i = 0; i < 30; i++) {
      const app = i % 3 === 0 ? "notes" : "links";
      records.push([`mutable://app/orgs/o${i % 2}/s/${app}/${i}`, {
        title: "alpha",
        body: "beta",
      }]);
    }
    await store.receive(asBytes(records));
    const docs = async (space: string) =>
      Number(
        (await http.run(
          "MATCH (d:Doc) WHERE d.space = $space RETURN count(d) AS n",
          { space },
        ))[0].n,
      );
    // Titles over the whole prefix; bodies over the reach of its covers.
    await backfillNeo4j(store, titles, { prefix: "mutable://app/" });
    assertEquals(await docs("app.titles@1"), 30);
    const listed: string[] = [];
    let mark: string | null = null;
    do {
      const run: { mark: string | null } = await backfillReach(
        coversReach([NOTES]),
        { from: mark ?? undefined, budget: 4 },
        (r, run) => {
          listed.push(r.glob);
          return backfillNeo4j(store, bodies, { ...r, ...run });
        },
      );
      mark = run.mark;
    } while (mark !== null);
    assertEquals(listed.every((g) => g === "*/*/notes/**"), true);
    assertEquals(await docs("app.bodies@1"), 10);
    assertEquals(await docs("app.titles@1"), 30);

    const ask = async (node: ProtocolInterfaceNode, q: string) =>
      ((await node.read([`${NOTES}?search=${q}`]))[0][1] as string[]).length;
    assertEquals(await ask(titles, "alpha"), 10);
    assertEquals(await ask(titles, "beta"), 0);
    assertEquals(await ask(bodies, "beta"), 10);
    assertEquals(await ask(bodies, "alpha"), 0);

    // Dropped, one space is gone and the other answers as before.
    await dropNeo4jSpace(http, "app.bodies@1", 7);
    assertEquals(await docs("app.bodies@1"), 0);
    assertEquals(await ask(bodies, "beta"), 0);
    assertEquals(await ask(titles, "alpha"), 10);
    const words = await http.run(
      "MATCH (w:Word) WHERE w.space = $space RETURN count(w) AS n",
      { space: "app.bodies@1" },
    );
    assertEquals(Number(words[0].n), 0);
  },
});
