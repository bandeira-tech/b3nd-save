/// <reference lib="deno.ns" />
/**
 * `elasticsearchSearch`, held to `searchConformance`.
 *
 * The unit tests run against an in-memory executor that answers the few
 * queries the node asks (term, prefix, range, bool; sorted on `uri`,
 * paged by `search_after`). The integration tests run the same check
 * against a real cluster, and are skipped unless `B3ND_ES_URL` is set:
 *
 *     podman run -d --name b3nd-search-es -p 127.0.0.1:9200:9200 \
 *       -e discovery.type=single-node -e xpack.security.enabled=false \
 *       -e ES_JAVA_OPTS="-Xms512m -Xmx512m" \
 *       docker.elastic.co/elasticsearch/elasticsearch:8.15.0
 *     B3ND_ES_URL=http://localhost:9200 deno test -A src/search/elasticsearch.test.ts
 *
 * `B3ND_ES_INDEX_PREFIX` names the test indexes on a shared cluster.
 *
 * Each integration test works in an index of its own and deletes it.
 */

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../clients/mod.ts";
import { BYTES_ENTITY } from "../entity.ts";
import { MemoryStore } from "../memory/mod.ts";
import { fetchExecutor } from "../../tests/helpers/elasticsearch-search-executor.ts";
import {
  type ConformanceOptions,
  searchConformance,
  type SearchSubject,
} from "./conformance.ts";
import {
  backfillElasticsearchSearch,
  type ElasticsearchBulkItem,
  elasticsearchSearch,
  type ElasticsearchSearchDoc,
  type ElasticsearchSearchExecutor,
  type ElasticsearchSearchOptions,
  type ElasticsearchSearchResponse,
  provisionElasticsearchSearch,
  searchDocId,
  searchScopes,
} from "./elasticsearch.ts";
import { compareUris, isSearch } from "./locator.ts";
import { jsonText, SearchError, type TextOf } from "./text.ts";
import { isSearchRefusal, type SearchRefusal } from "./refusal.ts";

const encoder = new TextEncoder();

/** What the wire carries: a payload as JSON bytes, or null to delete. */
const asBytes = (outputs: Output[]): Output[] =>
  outputs.map(([uri, payload]) => [
    uri,
    payload === null ? null : encoder.encode(JSON.stringify(payload)),
  ]);

// ── an executor in memory ───────────────────────────────────────────

type Query = Record<string, Record<string, unknown>>;

function test(doc: ElasticsearchSearchDoc, query: Query): boolean {
  const [[kind, clause]] = Object.entries(query);
  if (kind === "exists") {
    return (doc as unknown as Record<string, unknown>)[
      clause.field as string
    ] !== undefined;
  }
  if (kind === "function_score") return test(doc, clause.query as Query);
  if (kind === "constant_score") return test(doc, clause.filter as Query);
  const [[field, value]] = Object.entries(clause);
  const values = (f: string): string[] => {
    const v = (doc as unknown as Record<string, string | string[]>)[f];
    return Array.isArray(v) ? v : [v];
  };
  switch (kind) {
    case "term":
      return values(field).includes(value as string);
    case "prefix":
      return values(field).some((v) => v.startsWith(value as string));
    case "range": {
      const r = value as { gt?: string; lte?: string };
      return values(field).some((v) =>
        (r.gt === undefined || compareUris(v, r.gt) > 0) &&
        (r.lte === undefined || compareUris(v, r.lte) <= 0)
      );
    }
    case "bool": {
      const all = [
        ...((clause.filter ?? []) as Query[]),
        ...((clause.must ?? []) as Query[]),
      ];
      const none = (clause.must_not ?? []) as Query[];
      return all.every((q) => test(doc, q)) && !none.some((q) => test(doc, q));
    }
  }
  throw new Error(`the fake executor does not answer ${kind}`);
}

interface Fake extends ElasticsearchSearchExecutor {
  docs: Map<string, ElasticsearchSearchDoc>;
  calls: { bulk: number; msearch: number; searches: number };
  failBulk: boolean;
}

function fakeExecutor(): Fake {
  const docs = new Map<string, ElasticsearchSearchDoc>();
  const fake: Fake = {
    docs,
    calls: { bulk: 0, msearch: 0, searches: 0 },
    failBulk: false,
    createIndex: () => Promise.resolve("created"),
    bulk(_index, ops) {
      fake.calls.bulk++;
      if (fake.failBulk) return Promise.reject(new Error("cluster is down"));
      return Promise.resolve(ops.map((op): ElasticsearchBulkItem => {
        if ("index" in op) {
          const created = !docs.has(op.index.id);
          docs.set(op.index.id, structuredClone(op.index.doc));
          return { status: created ? 201 : 200 };
        }
        return { status: docs.delete(op.delete.id) ? 200 : 404 };
      }));
    },
    msearch(_index, bodies) {
      fake.calls.msearch++;
      fake.calls.searches += bodies.length;
      return Promise.resolve(bodies.map((body): ElasticsearchSearchResponse => {
        const query = body.query as Query;
        // Sort values per doc: the key first when there is one, then uri.
        const sort = JSON.stringify(body.sort);
        const valuesOf = (doc: ElasticsearchSearchDoc): unknown[] => {
          if (sort === JSON.stringify([{ uri: "asc" }])) return [doc.uri];
          if (sort === JSON.stringify([{ time: "desc" }, { uri: "asc" }])) {
            return [doc.time, doc.uri];
          }
          assertEquals(body.sort, [{ _score: "desc" }, { uri: "asc" }]);
          const inner = (query.function_score.query as Query).bool;
          const whole = (inner.should as Query[]).filter((q) =>
            test(doc, q)
          ).length;
          return [whole * 4096 + doc.brevity, doc.uri];
        };
        const order = (a: unknown[], b: unknown[]) =>
          a.length === 1
            ? compareUris(a[0] as string, b[0] as string)
            : (b[0] as number) - (a[0] as number) ||
              compareUris(a[1] as string, b[1] as string);
        const after = body.search_after as unknown[] | undefined;
        const hits = [...docs.entries()]
          .filter(([, doc]) => test(doc, query))
          .map(([id, doc]) => ({ _id: id, sort: valuesOf(doc) }))
          .filter((hit) => after === undefined || order(hit.sort, after) > 0)
          .sort((a, b) => order(a.sort, b.sort))
          .slice(0, body.size as number);
        return { hits: { hits } };
      }));
    },
  };
  return fake;
}

// ── a store, and the search node beside it ──────────────────────────

async function memoryNode(): Promise<ProtocolInterfaceNode> {
  const store = new MemoryStore();
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  return new SaveClient(mapToBytes, BYTES_ENTITY, store);
}

/**
 * Writes go to the store and to the search node; `?search=` reads go to
 * the search node and everything else to the store, as a rig routes them.
 */
function subjectOf(
  store: ProtocolInterfaceNode,
  search: ProtocolInterfaceNode,
): SearchSubject {
  return {
    async write(outputs) {
      const bytes = asBytes(outputs);
      const kept = await store.receive(bytes);
      const indexed = await search.receive(bytes);
      for (const r of [...kept, ...indexed]) {
        if (!r.accepted) throw new Error(`not accepted: ${r.error}`);
      }
    },
    async read(locators) {
      const searches = locators.filter(isSearch);
      const others = locators.filter((l) => !isSearch(l));
      const found = searches.length > 0 ? await search.read(searches) : [];
      const kept = others.length > 0 ? await store.read(others) : [];
      let s = 0;
      let o = 0;
      return locators.map((l) => isSearch(l) ? found[s++] : kept[o++]);
    },
  };
}

async function setup(
  executor: ElasticsearchSearchExecutor,
  index: string,
  textOf: TextOf = jsonText,
  extra: Partial<ElasticsearchSearchOptions> = {},
) {
  const store = await memoryNode();
  await provisionElasticsearchSearch(executor, index);
  const options: ElasticsearchSearchOptions = {
    executor,
    index,
    textOf,
    covers: () => true,
    store,
    refresh: "wait_for",
    page: 256,
    deadlineMs: 30_000,
    ...extra,
  };
  const search = elasticsearchSearch(options);
  return { store, search, options, subject: subjectOf(store, search) };
}

const SEEDS = [1, 2, 3, 4, 5, 6];
const ALL = {
  globs: true,
  rewrite: true,
  deletes: true,
  orders: ["relevance", "recent"],
} satisfies ConformanceOptions;

const NOTES = "mutable://app/orgs/acme/u1/notes/";

// ── unit ────────────────────────────────────────────────────────────

Deno.test("elasticsearch search: the check passes over the fake executor", async () => {
  for (const seed of SEEDS) {
    const fake = fakeExecutor();
    const { found } = await searchConformance(
      async (textOf, timeOf) =>
        (await setup(fake, "t", textOf, { timeOf })).subject,
      { seed, ...ALL },
    );
    assert(found > 0, `seed ${seed} found nothing`);
  }
});

Deno.test("elasticsearch search: a small page turns many rounds and still passes", async () => {
  for (const seed of SEEDS.slice(0, 3)) {
    const fake = fakeExecutor();
    await searchConformance(
      async (textOf, timeOf) =>
        (await setup(fake, "t", textOf, { page: 3, timeOf })).subject,
      { seed, ...ALL },
    );
  }
});

Deno.test("elasticsearch search: a doc id is a hash, whatever the URI's length", async () => {
  const long = NOTES + "x".repeat(5_000);
  const id = await searchDocId(long);
  assertEquals(id.length, 43);
  assert(/^[A-Za-z0-9_-]+$/.test(id));
  assert(id !== await searchDocId(long + "y"));
  assertEquals(searchScopes("mutable://app/a/b"), [
    "mutable:/",
    "mutable://",
    "mutable://app/",
    "mutable://app/a/",
  ]);
});

Deno.test("elasticsearch search: a document holds the library's folded words", async () => {
  const fake = fakeExecutor();
  const { search } = await setup(fake, "t");
  await search.receive([[`${NOTES}1`, { title: "José ﬁle Café" }]]);
  const [doc] = [...fake.docs.values()];
  assertEquals(doc.uri, `${NOTES}1`);
  assertEquals(doc.words, ["jose", "file", "cafe"]);
  assert(doc.scopes.includes(NOTES));
});

Deno.test("elasticsearch search: null text, no words and a delete take the document out", async () => {
  const fake = fakeExecutor();
  const { search } = await setup(
    fake,
    "t",
    (uri, payload) => uri.endsWith("sealed") ? null : String(payload),
  );
  const results = await search.receive([
    [`${NOTES}a`, "ana"],
    [`${NOTES}b`, "bia"],
    [`${NOTES}c`, "caio"],
  ]);
  assert(results.every((r) => r.accepted));
  assertEquals(fake.docs.size, 3);
  await search.receive([
    [`${NOTES}a`, null],
    [`${NOTES}b`, " ,, "],
    [`${NOTES}never`, null],
  ]);
  assertEquals([...fake.docs.values()].map((d) => d.uri), [`${NOTES}c`]);
  await search.receive([[`${NOTES}sealed`, "x"]]);
  assertEquals(fake.docs.size, 1);
});

Deno.test("elasticsearch search: a URI with a lone surrogate is refused, the rest indexed", async () => {
  const fake = fakeExecutor();
  const { search } = await setup(fake, "t");
  const results = await search.receive([
    [`${NOTES}\ud800x`, { t: "ana" }],
    [`${NOTES}\u{1F600}`, { t: "ana" }],
  ]);
  assertEquals(results.map((r) => r.accepted), [false, true]);
  assertEquals(fake.docs.size, 1);
});

Deno.test("elasticsearch search: a failed bulk answers not accepted, it does not throw", async () => {
  const fake = fakeExecutor();
  const { search } = await setup(fake, "t");
  fake.failBulk = true;
  const results = await search.receive([[`${NOTES}1`, { t: "ana" }]]);
  assertEquals(results[0].accepted, false);
  assert(results[0].error?.includes("cluster is down"));
});

Deno.test("elasticsearch search: anything but a search is refused", async () => {
  const { search } = await setup(fakeExecutor(), "t");
  for (const locator of [`${NOTES}1`, `${NOTES}**?fn=find`]) {
    const e = await assertRejects(() => search.read([locator]), SearchError);
    assertEquals(e.code, "INVALID_URI");
  }
  await assertRejects(
    () => search.read([`${NOTES}{id}?search=`]),
    SearchError,
  );
});

Deno.test("elasticsearch search: rows need a store; URIs do not", async () => {
  const fake = fakeExecutor();
  const search = elasticsearchSearch({
    executor: fake,
    index: "t",
    textOf: jsonText,
    covers: () => true,
    refresh: "wait_for",
    page: 256,
    deadlineMs: 30_000,
  });
  await search.receive([[`${NOTES}1`, { t: "ana" }]]);
  const [[, uris]] = await search.read([`${NOTES}{id}?search=an`]);
  assertEquals(uris, [`${NOTES}1`]);
  await assertRejects(
    () => search.read([`${NOTES}{id}?search=an&format=records`]),
    SearchError,
    "no store",
  );
  await assertRejects(
    () => search.read([`mutable://app/orgs/acme/**?fn=find&search=an`]),
    SearchError,
    "no store",
  );
});

Deno.test("elasticsearch search: rows are the store's current records, checked again", async () => {
  const fake = fakeExecutor();
  const { store, search } = await setup(fake, "t");
  const records: Output[] = [
    [`${NOTES}1`, { t: "ana one" }],
    [`${NOTES}2`, { t: "ana two" }],
    [`${NOTES}3`, { t: "ana three" }],
  ];
  await store.receive(asBytes(records));
  await search.receive(records);
  // The store moves on and the index misses it: 2 no longer says "ana",
  // 3 is gone.
  await store.receive(asBytes([[`${NOTES}2`, { t: "bia" }], [
    `${NOTES}3`,
    null,
  ]]));
  const [[, rows]] = await search.read<Output[]>([
    `${NOTES}{id}?search=ana&format=records`,
  ]);
  assertEquals(rows.map(([uri]) => uri), [`${NOTES}1`]);
  // URIs come from the index alone, which still says all three.
  const [[, uris]] = await search.read([`${NOTES}{id}?search=ana`]);
  assertEquals((uris as string[]).length, 3);
});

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

Deno.test("elasticsearch search: a row the index names and the store no longer holds is skipped, and the page still fills", async () => {
  const fake = fakeExecutor();
  const { store, search } = await setup(fake, "t", jsonText, { page: 2 });
  const uris = [1, 2, 3, 4, 5, 6].map((i) => `${NOTES}${i}`);
  const records: Output[] = uris.map((uri) => [uri, { t: "ana" }]);
  await store.receive(asBytes(records));
  await search.receive(records);
  // The store takes deletes the index has not taken yet.
  await store.receive([[uris[2], null], [uris[3], null]]);
  for (const order of ["", "&x-order=relevance"]) {
    assertEquals(
      await pages(
        search,
        `${NOTES}{id}?search=ana&format=records&limit=2${order}`,
      ),
      [[uris[0], uris[1]], [uris[4], uris[5]]],
      order,
    );
  }
  // URIs only: the index alone answers, and still names them.
  const [[, named]] = await search.read([`${NOTES}{id}?search=ana`]);
  assertEquals(named, uris);
});

Deno.test("elasticsearch search: page and deadlineMs are required, with no default", async () => {
  const fake = fakeExecutor();
  const base = {
    executor: fake,
    index: "t",
    textOf: jsonText,
    covers: () => true,
    refresh: "wait_for" as const,
  };
  const refused = (options: Record<string, unknown>, says: string) =>
    assertThrows(
      () =>
        elasticsearchSearch(
          { ...base, ...options } as unknown as ElasticsearchSearchOptions,
        ),
      Error,
      says,
    );
  refused({ deadlineMs: 1_000 }, "page is required");
  for (const page of [0, 1.5, 10_001, NaN, "256"]) {
    refused({ page, deadlineMs: 1_000 }, "page is required");
  }
  refused({ page: 256 }, "deadlineMs is required");
  for (const deadlineMs of [0, -1, NaN, Infinity, "1000"]) {
    refused({ page: 256, deadlineMs }, "deadlineMs is required");
  }
  elasticsearchSearch({ ...base, page: 10_000, deadlineMs: 1 });
  // A backfill takes the same options, and refuses them the same way.
  const records = await memoryNode();
  await assertRejects(
    () =>
      backfillElasticsearchSearch(
        records,
        { ...base, deadlineMs: 1_000 } as unknown as ElasticsearchSearchOptions,
        { prefix: NOTES },
      ),
    Error,
    "page is required",
  );
});

/** The refusal in a slot, or a failure naming what the slot holds. */
function refusalIn(payload: unknown): SearchRefusal["refused"] {
  assert(isSearchRefusal(payload), `not a refusal: ${JSON.stringify(payload)}`);
  return payload.refused;
}

Deno.test("elasticsearch search: a paused engine refuses each search in its slot within the deadline, naming Elasticsearch, and aborts the _msearch", async () => {
  const fake = fakeExecutor();
  const { search } = await setup(fake, "t", jsonText, { deadlineMs: 100 });
  const signals: (AbortSignal | undefined)[] = [];
  fake.msearch = (_index, _bodies, options) => {
    signals.push(options?.signal);
    return new Promise(() => {});
  };
  const locators = [
    `${NOTES}{id}?search=ana&limit=5`,
    "mutable://app/orgs/acme/u2/notes/{id}?search=bia&format=records",
    "mutable://app/orgs/beta/**?fn=find&search=caf&limit=3",
  ];
  const began = performance.now();
  const answers = await search.read(locators);
  const took = performance.now() - began;
  assert(took >= 90 && took < 2_000, `answered after ${took} ms`);
  assertEquals(answers.map(([l]) => l), locators);
  for (const [, payload] of answers) {
    const refused = refusalIn(payload);
    assertEquals(refused.code, "deadline");
    assertEquals(refused.waitingOn, "Elasticsearch (index t)");
    assert(
      refused.message.includes(
        "Elasticsearch (index t) did not answer within the deadline of 100 ms",
      ),
      refused.message,
    );
  }
  // One _msearch for the batch, and it was aborted.
  assertEquals(signals.length, 1);
  assert(signals[0]?.aborted);
});

Deno.test("elasticsearch search: an error in one search's response refuses that search alone", async () => {
  const fake = fakeExecutor();
  const { store, search } = await setup(fake, "t");
  const records: Output[] = [[`${NOTES}1`, { t: "ana" }]];
  await store.receive(asBytes(records));
  await search.receive(records);
  const real = fake.msearch.bind(fake);
  // The engine answers the batch, and fails the search that asks for "bia"
  // (a shard that rejects it, say).
  fake.msearch = async (index, bodies, options) => {
    const answers = await real(index, bodies, options);
    return answers.map((answer, i) =>
      JSON.stringify(bodies[i]).includes('"bia"')
        ? { error: { type: "search_phase_execution_exception" } }
        : answer
    );
  };
  const answers = await search.read([
    `${NOTES}{id}?search=ana`,
    `${NOTES}{id}?search=bia`,
    `${NOTES}{id}?search=ana&format=records`,
  ]);
  assertEquals(answers[0][1], [`${NOTES}1`]);
  const refused = refusalIn(answers[1][1]);
  assertEquals(refused.code, "engine");
  assert(
    refused.message.includes("search_phase_execution_exception"),
    refused.message,
  );
  assertEquals((answers[2][1] as Output[]).map(([uri]) => uri), [`${NOTES}1`]);
});

Deno.test("elasticsearch search: a failed, partial or unreadable response refuses its own search; the others in the _msearch answer", async () => {
  const fake = fakeExecutor();
  const { store, search } = await setup(fake, "t");
  const records: Output[] = [
    [`${NOTES}1`, { t: "ana bia cid dan eva fia" }],
    [`${NOTES}2`, { t: "ana bia cid dan eva fia" }],
  ];
  await store.receive(asBytes(records));
  await search.receive(asBytes(records));
  const real = fake.msearch.bind(fake);
  // Each search for a word below is failed its own way, in a response of
  // its own; the searches for "ana" answer as the engine has them.
  const failures: Record<string, (r: ElasticsearchSearchResponse) => unknown> =
    {
      bia: () => ({ status: 503 }),
      cid: (r) => ({ ...r, timed_out: true }),
      dan: (r) => ({
        ...r,
        _shards: { failed: 1, failures: [{ reason: "shard lost" }] },
      }),
      eva: () => ({ hits: { hits: [{ _id: "x" }] } }), // no sort values
      fia: () => ({ status: 200 }), // no hits
    };
  let bodies = 0;
  fake.msearch = async (index, asked, options) => {
    bodies = asked.length;
    const answers = await real(index, asked, options);
    return answers.map((answer, i) => {
      const word = Object.keys(failures).find((w) =>
        JSON.stringify(asked[i]).includes(`"${w}"`)
      );
      return (word === undefined
        ? answer
        : failures[word](answer)) as ElasticsearchSearchResponse;
    });
  };
  const locators = [
    `${NOTES}{id}?search=ana`,
    ...Object.keys(failures).map((w) => `${NOTES}{id}?search=${w}`),
    `${NOTES}{id}?search=ana&format=records`,
  ];
  const answers = await search.read(locators);
  // One _msearch held every search.
  assertEquals(bodies, locators.length);
  assertEquals(answers.map(([l]) => l), locators);
  assertEquals(answers[0][1], [`${NOTES}1`, `${NOTES}2`]);
  assertEquals(
    (answers[locators.length - 1][1] as Output[]).map(([uri]) => uri),
    [`${NOTES}1`, `${NOTES}2`],
  );
  const says = [
    "status 503",
    "timed out",
    "shard lost",
    "carries no uri",
    "no hits",
  ];
  says.forEach((said, k) => {
    const refused = refusalIn(answers[k + 1][1]);
    assertEquals(refused.code, "engine");
    assertEquals(refused.waitingOn, "Elasticsearch (index t)");
    assert(refused.message.includes(said), refused.message);
  });
});

Deno.test("elasticsearch search: a response that fails in a later round refuses its search alone; the others go on to their end", async () => {
  const fake = fakeExecutor();
  const { store, search } = await setup(fake, "t", jsonText, { page: 1 });
  const records: Output[] = [1, 2, 3, 4].map((
    i,
  ) => [`${NOTES}${i}`, { t: "ana" }]);
  await store.receive(asBytes(records));
  await search.receive(asBytes(records));
  const real = fake.msearch.bind(fake);
  let round = 0;
  fake.msearch = async (index, asked, options) => {
    round++;
    const answers = await real(index, asked, options);
    // In the second round, the search for rows loses a shard.
    return answers.map((answer, i) =>
      round === 2 && i === asked.length - 1
        ? { ...answer, _shards: { failed: 1 } }
        : answer
    );
  };
  const [[, uris], [, rows]] = await search.read([
    `${NOTES}{id}?search=ana&limit=3`,
    `${NOTES}{id}?search=ana&format=records&limit=3`,
  ]);
  assert(round > 2, `${round} rounds`);
  assertEquals((uris as unknown[]).length, 4); // three, and the cursor slot
  assertEquals(refusalIn(rows).code, "engine");
  assert(refusalIn(rows).message.includes("shard(s) failed"));
});

Deno.test("elasticsearch search: a backfill refuses a partial answer of the index", async () => {
  const fake = fakeExecutor();
  const { store, options } = await setup(fake, "t");
  await store.receive(asBytes([[`${NOTES}1`, { t: "ana" }]]));
  const real = fake.msearch.bind(fake);
  fake.msearch = async (index, asked, opts) =>
    (await real(index, asked, opts)).map((answer) => ({
      ...answer,
      _shards: { failed: 1 },
    }));
  await assertRejects(
    () => backfillElasticsearchSearch(store, options, { prefix: NOTES }),
    Error,
    "shard(s) failed",
  );
});

Deno.test("elasticsearch search: a store that stalls for rows refuses the searches that want rows; the searches for URIs answer", async () => {
  const fake = fakeExecutor();
  const { store, search } = await setup(fake, "t", jsonText, {
    deadlineMs: 100,
  });
  await search.receive([[`${NOTES}1`, { t: "ana" }]]);
  store.read = () => new Promise(() => {});
  const began = performance.now();
  const [[, uris], [, rows]] = await search.read([
    `${NOTES}{id}?search=ana`,
    `${NOTES}{id}?search=ana&format=records`,
  ]);
  assert(performance.now() - began < 2_000);
  assertEquals(uris, [`${NOTES}1`]);
  const refused = refusalIn(rows);
  assertEquals(refused.code, "deadline");
  assertEquals(refused.waitingOn, "the store");
});

Deno.test("elasticsearch search: an engine that answers in time is not refused, and one that fails refuses every search it held", async () => {
  const fake = fakeExecutor();
  const { store, search } = await setup(fake, "t", jsonText, {
    deadlineMs: 5_000,
  });
  await store.receive(asBytes([[`${NOTES}1`, { t: "ana" }]]));
  await search.receive([[`${NOTES}1`, { t: "ana" }]]);
  const [[, uris]] = await search.read([`${NOTES}{id}?search=an`]);
  assertEquals(uris, [`${NOTES}1`]);
  fake.msearch = () => Promise.reject(new Error("cluster is down"));
  const answers = await search.read([
    `${NOTES}{id}?search=an`,
    `${NOTES}{id}?search=x&limit=3`,
  ]);
  for (const [, payload] of answers) {
    const refused = refusalIn(payload);
    assertEquals(refused.code, "engine");
    assert(refused.message.includes("cluster is down"), refused.message);
  }
  // A locator it could never answer still throws, before anything is asked.
  await assertRejects(
    () => search.read([`${NOTES}{id}?search=an`, `${NOTES}1`]),
    SearchError,
  );
});

/** Searches of every shape, over one corpus. */
function batchCorpus(): { records: Output[]; locators: string[] } {
  const records: Output[] = [];
  const said = ["ana dentist", "ana tuesday", "bia dentist", "café ana"];
  for (const org of ["acme", "beta"]) {
    for (const account of ["u1", "u2"]) {
      for (let i = 0; i < 30; i++) {
        records.push([
          `mutable://app/orgs/${org}/${account}/notes/${
            String(i).padStart(2, "0")
          }`,
          { t: said[(i + account.length + org.length) % said.length] },
        ]);
      }
    }
  }
  const locators = [
    "mutable://app/orgs/acme/u1/notes/{id}?search=ana&limit=5",
    "mutable://app/orgs/beta/{account}/notes/{id}?search=dent&limit=3&cursor=mutable://app/orgs/beta/u1/notes/20",
    "mutable://app/orgs/{org}/u2/notes/{id}?search=caf%20an&format=records",
    "mutable://app/orgs/acme/**?fn=find&search=tue&limit=4",
    "mutable://app/orgs/beta/**?fn=find&format=uris&search=bia",
    "mutable://app/orgs/acme/u1/notes/{id}?search=zzz&limit=2",
  ];
  return { records, locators };
}

Deno.test("elasticsearch search: a batch answers what each locator answers alone, in one _msearch a round", async () => {
  const fake = fakeExecutor();
  const { store, search } = await setup(fake, "t");
  const { records, locators } = batchCorpus();
  await store.receive(asBytes(records));
  await search.receive(asBytes(records));

  const alone: unknown[] = [];
  for (const locator of locators) {
    const [[asked, answer]] = await search.read([locator]);
    assertEquals(asked, locator);
    alone.push(answer);
  }
  fake.calls.msearch = 0;
  fake.calls.searches = 0;
  const batch = await search.read(locators);
  assertEquals(batch.map(([l]) => l), locators);
  assertEquals(batch.map(([, a]) => a), alone);
  // Every search here fills in one round: one round trip for six searches.
  assertEquals(fake.calls.msearch, 1);
  assertEquals(fake.calls.searches, locators.length);
});

Deno.test("elasticsearch search: backfill repairs what the node missed, a budget at a time", async () => {
  const fake = fakeExecutor();
  const { store, search, options, subject } = await setup(fake, "t");
  const records: Output[] = Array.from({ length: 45 }, (_, i) => [
    `${NOTES}${String(i).padStart(2, "0")}`,
    { t: i % 3 === 0 ? "ana" : "bia" },
  ]);
  // The store keeps these; the node never hears of them.
  await store.receive(asBytes(records));
  const ask = async () => {
    const [[, uris]] = await subject.read([`${NOTES}{id}?search=ana`]);
    return (uris as string[]).length;
  };
  assertEquals(await ask(), 0);

  let mark: string | null = null;
  let runs = 0;
  do {
    const run: { mark: string | null; records: number } =
      await backfillElasticsearchSearch(store, options, {
        prefix: NOTES,
        from: mark ?? undefined,
        budget: 10,
      });
    mark = run.mark;
    runs++;
    assert(runs < 20, "backfill does not finish");
  } while (mark !== null);
  assert(runs >= 5, `${runs} runs for 45 records at 10 a run`);
  assertEquals(await ask(), 15);

  // The store deletes some and the node misses it; a backfill takes them out.
  await store.receive([[`${NOTES}00`, null], [`${NOTES}03`, null]]);
  await search.receive([]); // nothing reaches the node
  assertEquals(await ask(), 15);
  const done = await backfillElasticsearchSearch(store, options, {
    prefix: NOTES,
  });
  assertEquals(done.mark, null);
  assertEquals(done.removed, 2);
  assertEquals(await ask(), 13);
  // In step: a run again writes nothing away.
  assertEquals(
    (await backfillElasticsearchSearch(store, options, { prefix: NOTES }))
      .removed,
    0,
  );
});

Deno.test("elasticsearch search: what the index does not cover sends nothing, unless it held it", async () => {
  const fake = fakeExecutor();
  const ops: string[] = [];
  const bulk = fake.bulk;
  fake.bulk = (index, list, options) => {
    for (const op of list) {
      ops.push("index" in op ? `index ${op.index.doc.uri}` : "delete");
    }
    return bulk(index, list, options);
  };
  const store = await memoryNode();
  const LINKS = "mutable://app/orgs/acme/u1/links/";
  // An index made before over everything holds a link.
  const wide = elasticsearchSearch({
    executor: fake,
    index: "t",
    textOf: jsonText,
    covers: () => true,
    refresh: "wait_for",
    page: 256,
    deadlineMs: 30_000,
  });
  await wide.receive([[`${LINKS}old`, { t: "ana" }]]);
  ops.length = 0;

  const options: ElasticsearchSearchOptions = {
    executor: fake,
    index: "t",
    textOf: jsonText,
    covers: (uri) => uri.startsWith(NOTES),
    store,
    refresh: "wait_for",
    page: 256,
    deadlineMs: 30_000,
  };
  const search = elasticsearchSearch(options);
  // A live write it does not cover: accepted, nothing sent.
  const results = await search.receive([
    [`${LINKS}1`, { t: "ana" }],
    [`${LINKS}2`, null],
    [`${NOTES}1`, { t: "ana" }],
  ]);
  assertEquals(results.every((r) => r.accepted), true);
  assertEquals(ops, [`index ${NOTES}1`]);

  // The store holds notes and links; a backfill of the whole prefix sends
  // the notes, takes out the link it held, and sends nothing for the rest.
  await store.receive(asBytes([
    [`${NOTES}1`, { t: "ana" }],
    [`${NOTES}2`, { t: "bia" }],
    [`${LINKS}old`, { t: "ana" }],
    ...Array.from({ length: 20 }, (_, i): Output => [`${LINKS}${i}`, {
      t: "ana",
    }]),
  ]));
  ops.length = 0;
  const done = await backfillElasticsearchSearch(store, options, {
    prefix: "mutable://app/orgs/acme/",
  });
  assertEquals(done, { mark: null, records: 23, removed: 1 });
  assertEquals(ops.sort(), ["delete", `index ${NOTES}1`, `index ${NOTES}2`]);
  const [[, uris]] = await search.read([
    "mutable://app/orgs/acme/**?fn=find&format=uris&search=ana",
  ]);
  assertEquals(uris, [`${NOTES}1`]);

  // With the glob of its reach, only the notes are listed.
  ops.length = 0;
  const glob = await backfillElasticsearchSearch(store, options, {
    prefix: "mutable://app/orgs/acme/",
    glob: "*/notes/**",
  });
  assertEquals(glob, { mark: null, records: 2, removed: 0 });
  assertEquals(ops.length, 2);
});

Deno.test("elasticsearch search: observe yields nothing and ends when aborted", async () => {
  const { search } = await setup(fakeExecutor(), "t");
  const abort = new AbortController();
  const seen: unknown[] = [];
  const done = (async () => {
    for await (const uris of search.observe([`${NOTES}*`], abort.signal)) {
      seen.push(uris);
    }
  })();
  abort.abort();
  await done;
  assertEquals(seen, []);
  assertEquals((await search.status()).status, "healthy");
});

// ── integration ─────────────────────────────────────────────────────

const ES_URL = Deno.env.get("B3ND_ES_URL");
/** Where test indexes are named, for a cluster shared with other runs. */
const INDEX_PREFIX = Deno.env.get("B3ND_ES_INDEX_PREFIX") ??
  "b3nd-search-test-";

/** An index of its own for one test, deleted after it. */
async function withIndex(
  fn: (
    executor: ReturnType<typeof fetchExecutor>,
    index: string,
  ) => Promise<void>,
): Promise<void> {
  const executor = fetchExecutor(ES_URL!);
  const index = `${INDEX_PREFIX}${crypto.randomUUID().slice(0, 8)}`;
  try {
    await fn(executor, index);
  } finally {
    await executor.deleteIndex(index);
  }
}

Deno.test({
  name: "elasticsearch search (integration): the check passes, every seed",
  ignore: !ES_URL,
  async fn() {
    const counts: string[] = [];
    for (const seed of SEEDS) {
      await withIndex(async (executor, index) => {
        const { searches, found } = await searchConformance(
          async (textOf, timeOf) =>
            (await setup(executor, index, textOf, { timeOf })).subject,
          { seed, ...ALL },
        );
        assert(found > 0, `seed ${seed} found nothing`);
        counts.push(`seed ${seed}: ${searches} searches, ${found} found`);
      });
    }
    console.log(counts.join("\n"));
  },
});

Deno.test({
  name: "elasticsearch search (integration): a small page, many rounds",
  ignore: !ES_URL,
  async fn() {
    for (const seed of [7, 8]) {
      await withIndex(async (executor, index) => {
        await searchConformance(
          async (textOf, timeOf) =>
            (await setup(executor, index, textOf, { page: 3, timeOf }))
              .subject,
          { seed, ...ALL },
        );
      });
    }
  },
});

Deno.test({
  name:
    "elasticsearch search (integration): URIs come back in code-point order, astral too",
  ignore: !ES_URL,
  async fn() {
    await withIndex(async (executor, index) => {
      const { subject } = await setup(executor, index);
      const tails = [
        "z",
        "é",
        "ࠀ",
        "퟿",
        "",
        "￿",
        "\u{10000}",
        "\u{1F600}",
        "\u{1F600}a",
      ];
      // Written in JavaScript's UTF-16 order, which differs.
      const uris = tails.map((t) => NOTES + t).sort();
      await subject.write(uris.map((uri) => [uri, { t: "ana" }]));
      const want = [...uris].sort(compareUris);
      assert(JSON.stringify(want) !== JSON.stringify(uris));
      // One at a time, by cursor, and all at once.
      const got: string[] = [];
      let at: string | null = `${NOTES}{id}?search=ana&limit=1`;
      while (at !== null) {
        const [[, page]] = await subject.read([at]);
        const answer = page as unknown[];
        const slot = answer[answer.length - 1] as [string, { next: unknown }];
        got.push(...(answer.slice(0, -1) as string[]));
        at = slot[1].next === null ? null : slot[0];
      }
      assertEquals(got, want);
      const [[, all]] = await subject.read([`${NOTES}{id}?search=ana`]);
      assertEquals(all, want);
    });
  },
});

Deno.test({
  name:
    "elasticsearch search (integration): a batch answers what each locator answers alone",
  ignore: !ES_URL,
  async fn() {
    await withIndex(async (executor, index) => {
      const { store, search } = await setup(executor, index);
      const { records, locators } = batchCorpus();
      await store.receive(asBytes(records));
      await search.receive(asBytes(records));
      const alone: unknown[] = [];
      for (const locator of locators) {
        alone.push((await search.read([locator]))[0][1]);
      }
      const batch = await search.read(locators);
      assertEquals(batch.map(([l]) => l), locators);
      assertEquals(batch.map(([, a]) => a), alone);
    });
  },
});

Deno.test({
  name: "elasticsearch search (integration): backfill fills and repairs",
  ignore: !ES_URL,
  async fn() {
    await withIndex(async (executor, index) => {
      const { store, options, subject } = await setup(executor, index);
      const records: Output[] = Array.from({ length: 30 }, (_, i) => [
        `${NOTES}${String(i).padStart(2, "0")}`,
        { t: i % 3 === 0 ? "ana" : "bia" },
      ]);
      await store.receive(asBytes(records));
      let mark: string | null = null;
      do {
        ({ mark } = await backfillElasticsearchSearch(store, options, {
          prefix: NOTES,
          from: mark ?? undefined,
          budget: 7,
        }));
      } while (mark !== null);
      const ask = async () =>
        ((await subject.read([`${NOTES}{id}?search=ana`]))[0][1] as string[])
          .length;
      assertEquals(await ask(), 10);
      await store.receive([[`${NOTES}00`, null]]);
      const { removed } = await backfillElasticsearchSearch(store, options, {
        prefix: NOTES,
      });
      assertEquals(removed, 1);
      assertEquals(await ask(), 9);
    });
  },
});
