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
  warmNeo4jSearch,
} from "./neo4j.ts";
import { jsonText, SearchError, type TextOf } from "./text.ts";
import { isSearchRefusal, type SearchRefusal } from "./refusal.ts";

const encoder = new TextEncoder();

/** What the wire carries: a payload as JSON bytes, or null to delete. */
const asBytes = (outputs: Output[]): Output[] =>
  outputs.map(([uri, payload]) => [
    uri,
    payload === null ? null : encoder.encode(JSON.stringify(payload)),
  ]);

/** The knobs every node here is made with: the page the measures ran. */
const KNOBS = {
  page: 256,
  deadlineMs: 30_000,
  space: "t",
  covers: () => true,
};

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
    ...KNOBS,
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
    ...KNOBS,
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
  const node = neo4jSearch({ ...KNOBS, executor, textOf: jsonText });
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
      const asks = (params!.round as Record<string, unknown>).asks as {
        i: number;
        terms: string[];
      }[];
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
  const node = neo4jSearch({ ...KNOBS, executor, textOf: jsonText });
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

Deno.test("neo4j - a search statement takes no list of its own, so one plan serves every batch", async () => {
  // Neo4j caches a plan per size class of each list parameter; a list
  // inside the `round` map is not sized. Plain and ranked, one and many.
  const params: Record<string, unknown>[] = [];
  const executor: Neo4jExecutor = {
    run(_cypher, p) {
      params.push(p!);
      return Promise.resolve([]);
    },
  };
  const node = neo4jSearch({
    ...KNOBS,
    executor,
    textOf: jsonText,
    timeOf: () => 1,
  });
  await node.read(["mutable://r1/{id}?search=a"]);
  await node.read([
    "mutable://r1/{id}?search=a b",
    "mutable://r2/**?fn=find&search=b&format=uris",
    "mutable://r3/{id}?search=c&x-order=relevance",
    "mutable://r4/{id}?search=c&x-order=recent",
  ]);
  // One statement for the first read; the second's plain searches share
  // one, its ranked searches another.
  assertEquals(params.length, 3);
  for (const p of params) {
    for (const [key, value] of Object.entries(p)) {
      assert(!Array.isArray(value), `${key} travels as a list of its own`);
    }
    const round = p.round as Record<string, unknown>;
    assert(Array.isArray(round.asks));
  }
});

Deno.test("neo4j - warmNeo4jSearch asks each search statement once, for no locator", async () => {
  const seen: { cypher: string; params: Record<string, unknown> }[] = [];
  const executor: Neo4jExecutor = {
    run(cypher, params) {
      seen.push({ cypher, params: params! });
      return Promise.resolve([]);
    },
  };
  const node = neo4jSearch({
    ...KNOBS,
    executor,
    textOf: jsonText,
    timeOf: () => 1,
  });
  await node.read(["mutable://r1/{id}?search=a"]);
  await node.read(["mutable://r1/{id}?search=a&x-order=recent"]);
  const asked = seen.map((s) => s.cypher);
  seen.length = 0;
  await warmNeo4jSearch(executor, "t");
  // The very statements a read asks, with parameters of the same names.
  assertEquals(seen.map((s) => s.cypher), asked);
  for (const { params } of seen) {
    assertEquals(params.space, "t");
    assertEquals((params.round as { asks: unknown[] }).asks, []);
  }
  await assertRejects(() => warmNeo4jSearch(executor, ""));
});

Deno.test("neo4j - a write the index does not cover sends nothing; space and covers are required", async () => {
  const { calls, executor } = recording();
  const node = neo4jSearch({
    ...KNOBS,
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
      { ...KNOBS, executor, textOf: jsonText, space: undefined },
      { ...KNOBS, executor, textOf: jsonText, space: "" },
      { ...KNOBS, executor, textOf: jsonText, covers: undefined },
    ]
  ) {
    assertThrows(() => neo4jSearch(missing as unknown as Neo4jSearchOptions));
  }
});

Deno.test("neo4j - page and deadlineMs are required, with no default", () => {
  const { executor } = recording();
  const base = { executor, space: "t", covers: () => true, textOf: jsonText };
  const refused = (options: Record<string, unknown>, says: string) =>
    assertThrows(
      () =>
        neo4jSearch({ ...base, ...options } as unknown as Neo4jSearchOptions),
      Error,
      says,
    );
  refused({ deadlineMs: 1_000 }, "page is required");
  for (const page of [0, -1, 1.5, NaN, "256"]) {
    refused({ page, deadlineMs: 1_000 }, "page is required");
  }
  refused({ page: 256 }, "deadlineMs is required");
  for (const deadlineMs of [0, -5, NaN, Infinity, "1000"]) {
    refused({ page: 256, deadlineMs }, "deadlineMs is required");
  }
  neo4jSearch({ ...base, page: 1, deadlineMs: 1 });
});

/**
 * A graph held in memory that answers the statement of a search in URI
 * order (not a ranked one): every URI it holds is said to say every word.
 * ASCII URIs only, so a URI is its own `orderKey`.
 */
function scriptedGraph(uris: string[]) {
  const held = [...uris].sort();
  let statements = 0;
  const executor: Neo4jExecutor = {
    run(_cypher, params) {
      statements++;
      const asks = (params!.round as Record<string, unknown>).asks as {
        i: number;
        from: string;
        to: string;
      }[];
      const take = params!.take as number;
      return Promise.resolve(asks.map((ask) => ({
        i: ask.i,
        mode: "words",
        hits: held.filter((uri) => uri >= ask.from && uri < ask.to).slice(
          0,
          take,
        ),
        scanned: null,
        last: null,
      })));
    },
  };
  return { executor, statements: () => statements };
}

/** Read every page of a paged search, each page's rows as URIs. */
async function pages(
  node: ProtocolInterfaceNode,
  first: string,
): Promise<string[][]> {
  const out: string[][] = [];
  for (let at: string | null = first; at !== null;) {
    const [[, answer]] = await node.read([at]);
    const rows = answer as unknown[];
    const [again, { next }] = rows[rows.length - 1] as [
      string,
      { next: string | null },
    ];
    out.push(
      rows.slice(0, -1).map((row) =>
        typeof row === "string" ? row : (row as Output)[0]
      ),
    );
    at = next === null ? null : again;
    if (out.length > 20) throw new Error("the paging does not end");
  }
  return out;
}

Deno.test("neo4j - a row the graph names and the store no longer holds is skipped, and the page still fills", async () => {
  const uris = [1, 2, 3, 4, 5, 6].map((i) => `mutable://app/n/${i}`);
  const graph = scriptedGraph(uris);
  // The store took deletes of 3 and 4 that the graph has not followed yet.
  const gone = new Set([uris[2], uris[3]]);
  const store = {
    read: <T>(asked: string[]) =>
      Promise.resolve(asked.map((uri): Output<T> => [
        uri,
        (gone.has(uri) ? undefined : { t: uri }) as T,
      ])),
  };
  const node = neo4jSearch({
    ...KNOBS,
    executor: graph.executor,
    textOf: jsonText,
    store,
  });

  // Rows: 3 and 4 are skipped, and the second page is filled from after
  // them, its cursor its own last row.
  assertEquals(
    await pages(node, "mutable://app/n/{id}?search=x&format=records&limit=2"),
    [[uris[0], uris[1]], [uris[4], uris[5]]],
  );
  // A page whose every row is gone is filled from what follows.
  assertEquals(
    await pages(
      node,
      `mutable://app/n/{id}?search=x&format=records&limit=2&cursor=${
        encodeURIComponent(uris[1])
      }`,
    ),
    [[uris[4], uris[5]]],
  );
  // Unpaged, the rows the store holds.
  const [[, all]] = await node.read([
    "mutable://app/n/{id}?search=x&format=records",
  ]);
  assertEquals((all as Output[]).map(([uri]) => uri), [
    uris[0],
    uris[1],
    uris[4],
    uris[5],
  ]);
  // URIs only: the graph alone answers, and still names them until it
  // takes the deletes.
  const [[, named]] = await node.read(["mutable://app/n/{id}?search=x"]);
  assertEquals(named, uris);
});

/** An engine that never answers, keeping the signal of each request. */
function pausedGraph() {
  const signals: (AbortSignal | undefined)[] = [];
  const executor: Neo4jExecutor = {
    run(_cypher, _params, options) {
      signals.push(options?.signal);
      return new Promise(() => {});
    },
  };
  return { executor, signals };
}

/** The refusal in a slot, or a failure naming what the slot holds. */
function refusalIn(payload: unknown): SearchRefusal["refused"] {
  assert(isSearchRefusal(payload), `not a refusal: ${JSON.stringify(payload)}`);
  return payload.refused;
}

Deno.test("neo4j - a paused graph refuses each search in its slot within the deadline, naming Neo4j, and aborts the statements", async () => {
  const { executor, signals } = pausedGraph();
  const node = neo4jSearch({
    executor,
    space: "t",
    covers: () => true,
    textOf: jsonText,
    page: 256,
    deadlineMs: 100,
  });
  const locators = [
    "mutable://app/a/{id}?search=x",
    "mutable://app/b/{id}?search=y&limit=5",
    "mutable://app/c/{id}?search=z&x-order=relevance&limit=5",
  ];
  const began = performance.now();
  const answers = await node.read(locators);
  const took = performance.now() - began;
  assert(took >= 90 && took < 2_000, `answered after ${took} ms`);
  // A read answered, every slot its own refusal.
  assertEquals(answers.map(([l]) => l), locators);
  for (const [, payload] of answers) {
    const refused = refusalIn(payload);
    assertEquals(refused.code, "deadline");
    assertEquals(refused.waitingOn, "Neo4j");
    assert(
      refused.message.includes(
        "Neo4j did not answer within the deadline of 100 ms",
      ),
      refused.message,
    );
  }
  // One statement for the plain searches, one for the ranked, both aborted.
  assertEquals(signals.length, 2);
  for (const signal of signals) assert(signal?.aborted);
});

Deno.test("neo4j - an executor that ignores the signal is not waited for, and nothing more is asked after the deadline", async () => {
  const uris = Array.from({ length: 20 }, (_, i) => `mutable://app/n/${i}`);
  const graph = scriptedGraph(uris);
  let statements = 0;
  const executor: Neo4jExecutor = {
    // Answers a full page each time, late: another round would be asked.
    async run(cypher, params) {
      statements++;
      await new Promise((resolve) => setTimeout(resolve, 150));
      return graph.executor.run(cypher, params);
    },
  };
  const node = neo4jSearch({
    executor,
    space: "t",
    covers: () => true,
    textOf: jsonText,
    page: 2,
    deadlineMs: 50,
  });
  const [[, payload]] = await node.read(["mutable://app/n/{id}?search=x"]);
  assertEquals(refusalIn(payload).code, "deadline");
  // The late answer comes, and is dropped: no second round is asked.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assertEquals(statements, 1);
});

Deno.test("neo4j - status is bounded by the deadline: a paused graph is unhealthy in time, and its probe aborted", async () => {
  const { executor, signals } = pausedGraph();
  const node = neo4jSearch({
    executor,
    space: "t",
    covers: () => true,
    textOf: jsonText,
    page: 256,
    deadlineMs: 100,
  });
  const began = performance.now();
  const status = await node.status();
  const took = performance.now() - began;
  assert(took >= 90 && took < 2_000, `answered after ${took} ms`);
  assertEquals(status.status, "unhealthy");
  assert(
    status.message?.includes(
      "Neo4j did not answer within the deadline of 100 ms",
    ),
    status.message,
  );
  assertEquals(signals.length, 1);
  assert(signals[0]?.aborted);
});

Deno.test("neo4j - status answers healthy in time, and unhealthy on a failed probe", async () => {
  const { executor } = recording();
  const node = neo4jSearch({ ...KNOBS, executor, textOf: jsonText });
  assertEquals((await node.status()).status, "healthy");
  const failing = neo4jSearch({
    ...KNOBS,
    executor: { run: () => Promise.reject(new Error("connection refused")) },
    textOf: jsonText,
  });
  const status = await failing.status();
  assertEquals(status.status, "unhealthy");
  assert(status.message?.includes("connection refused"), status.message);
});

/**
 * A graph whose plain searches answer from `uris` and whose ranked ones do
 * what `ranked` says: stall, or fail.
 */
function halfGraph(uris: string[], ranked: "stall" | "fail") {
  const graph = scriptedGraph(uris);
  const executor: Neo4jExecutor = {
    run(cypher, params, options) {
      if (params?.whole === undefined) {
        return graph.executor.run(cypher, params, options);
      }
      return ranked === "stall"
        ? new Promise(() => {})
        : Promise.reject(new Error("Neo.TransientError.General.OutOfMemory"));
    },
  };
  return executor;
}

const BATCH = [
  "mutable://app/a/{id}?search=x&limit=2",
  "mutable://app/b/{id}?search=x&x-order=relevance&limit=2",
  "mutable://app/a/{id}?search=x",
];

Deno.test("neo4j - a round's shared statement that fails is asked again per search, and refuses only the search whose own statement fails", async () => {
  const graph = scriptedGraph([
    "mutable://app/a/1",
    "mutable://app/b/1",
    "mutable://app/c/1",
  ]);
  const asked: number[] = [];
  const executor: Neo4jExecutor = {
    run(cypher, params, options) {
      const asks = (params!.round as Record<string, unknown>).asks as {
        from: string;
      }[];
      asked.push(asks.length);
      // The statement for several searches fails, as does any for b.
      if (
        asks.length > 1 ||
        asks.some((a) => a.from.startsWith("mutable://app/b/"))
      ) {
        return Promise.reject(
          new Error("Neo.TransientError.General.OutOfMemory"),
        );
      }
      return graph.executor.run(cypher, params, options);
    },
  };
  const node = neo4jSearch({ ...KNOBS, executor, textOf: jsonText });
  const answers = await node.read([
    "mutable://app/a/{id}?search=x",
    "mutable://app/b/{id}?search=x",
    "mutable://app/c/{id}?search=x&limit=1",
  ]);
  assertEquals(answers[0][1], ["mutable://app/a/1"]);
  const refused = refusalIn(answers[1][1]);
  assertEquals(refused.code, "engine");
  assert(refused.message.includes("OutOfMemory"), refused.message);
  assertEquals((answers[2][1] as unknown[])[0], "mutable://app/c/1");
  // One shared statement, then one for each search alone.
  assertEquals(asked, [3, 1, 1, 1]);
});

Deno.test("neo4j - one search stalls: the others in the read answer, and it alone is refused at the deadline", async () => {
  const node = neo4jSearch({
    executor: halfGraph(["mutable://app/a/1", "mutable://app/a/2"], "stall"),
    space: "t",
    covers: () => true,
    textOf: jsonText,
    page: 256,
    deadlineMs: 150,
  });
  const began = performance.now();
  const answers = await node.read(BATCH);
  const took = performance.now() - began;
  assert(took < 2_000, `answered after ${took} ms`);
  assertEquals(answers.map(([l]) => l), BATCH);
  assertEquals(answers[0][1], [
    "mutable://app/a/1",
    "mutable://app/a/2",
    [
      "mutable://app/a/{id}?search=x&limit=2&cursor=mutable%3A%2F%2Fapp%2Fa%2F2",
      { next: null },
    ],
  ]);
  assertEquals(answers[2][1], ["mutable://app/a/1", "mutable://app/a/2"]);
  const refused = refusalIn(answers[1][1]);
  assertEquals(refused.code, "deadline");
  assertEquals(refused.waitingOn, "Neo4j");
});

Deno.test("neo4j - one search's statement fails: it alone is refused, naming the engine's error", async () => {
  const node = neo4jSearch({
    executor: halfGraph(["mutable://app/a/1"], "fail"),
    space: "t",
    covers: () => true,
    textOf: jsonText,
    page: 256,
    deadlineMs: 5_000,
  });
  const answers = await node.read(BATCH);
  assertEquals(answers[0][1], [
    "mutable://app/a/1",
    [
      "mutable://app/a/{id}?search=x&limit=2&cursor=mutable%3A%2F%2Fapp%2Fa%2F1",
      { next: null },
    ],
  ]);
  assertEquals(answers[2][1], ["mutable://app/a/1"]);
  const refused = refusalIn(answers[1][1]);
  assertEquals(refused.code, "engine");
  assertEquals(refused.waitingOn, "Neo4j");
  assert(refused.message.includes("OutOfMemory"), refused.message);
});

Deno.test("neo4j - a store that stalls for rows refuses the searches that want rows, and the searches for URIs answer", async () => {
  const graph = scriptedGraph(["mutable://app/n/1"]);
  const node = neo4jSearch({
    executor: graph.executor,
    space: "t",
    covers: () => true,
    textOf: jsonText,
    store: { read: () => new Promise(() => {}) },
    page: 256,
    deadlineMs: 100,
  });
  const [[, rows], [, uris]] = await node.read([
    "mutable://app/n/{id}?search=x&format=records",
    "mutable://app/n/{id}?search=x",
  ]);
  const refused = refusalIn(rows);
  assertEquals(refused.code, "deadline");
  assertEquals(refused.waitingOn, "the store");
  assertEquals(uris, ["mutable://app/n/1"]);
});

Deno.test("neo4j - a store that fails refuses the searches that want rows, with code store", async () => {
  const graph = scriptedGraph(["mutable://app/n/1"]);
  const node = neo4jSearch({
    executor: graph.executor,
    space: "t",
    covers: () => true,
    textOf: jsonText,
    store: { read: () => Promise.reject(new Error("disk full")) },
    page: 256,
    deadlineMs: 5_000,
  });
  const [[, rows], [, uris]] = await node.read([
    "mutable://app/n/{id}?search=x&format=records",
    "mutable://app/n/{id}?search=x",
  ]);
  const refused = refusalIn(rows);
  assertEquals(refused.code, "store");
  assert(refused.message.includes("disk full"), refused.message);
  assertEquals(uris, ["mutable://app/n/1"]);
});

Deno.test("neo4j - a locator it could never answer still throws, before anything is asked", async () => {
  const { executor, signals } = pausedGraph();
  const node = neo4jSearch({ ...KNOBS, executor, textOf: jsonText });
  await assertRejects(
    () =>
      node.read([
        "mutable://app/a/{id}?search=x",
        "mutable://app/a/{id}?search=%20",
      ]),
    SearchError,
  );
  assertEquals(signals.length, 0);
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
      const asks = (params?.round as Record<string, unknown> | undefined)
        ?.asks as { i: number; walked: number }[] | undefined;
      for (const row of asks ? rows : []) {
        ways[row.mode as "none" | "words" | "rest" | "walk" | "ranked"]++;
        if (asks![Number(row.i)].walked > 0) ways.afterWalk++;
      }
      return rows;
    },
  };
  const store = await memoryStore();
  const search = neo4jSearch({ ...KNOBS, executor, textOf, store, ...options });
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
      const page = seed % 2 === 0 ? 3 : 256;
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
        `seed ${seed} page ${page}: ${searches} searches, ${found} found`,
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
      ...KNOBS,
      executor: http,
      space: "app.titles@1",
      covers: () => true,
      textOf: field("title"),
      store,
    });
    const bodies = neo4jSearch({
      ...KNOBS,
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
