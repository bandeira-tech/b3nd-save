/// <reference lib="deno.ns" />
/**
 * `declaredSearch`: one node serving several index declarations over the
 * same records, each asked for by name, through scan and through FTS5.
 */

import { assert, assertEquals, assertRejects } from "@std/assert";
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
import {
  declarationHash,
  type IndexDeclaration,
  type Interpreted,
  parseDeclaration,
} from "./declaration.ts";
import type { FollowBackfillResult } from "./follow.ts";
import {
  type DeclarationLedger,
  type DeclaredSearch,
  declaredSearch,
  type DeclaredSearchOptions,
  type FillRun,
  type IndexStatus,
  type Unnamed,
  withIndex,
} from "./declared.ts";
import {
  backfillFts,
  ftsSearch,
  type FtsSearchOptions,
  provisionFtsSearch,
} from "./fts5.ts";
import {
  backfillElasticsearchSearch,
  elasticsearchSearch,
  type ElasticsearchSearchExecutor,
  type ElasticsearchSearchOptions,
  provisionElasticsearchSearch,
} from "./elasticsearch.ts";
import { isSearch, type SearchOrder } from "./locator.ts";
import { searchConformance } from "./conformance.ts";
import { searchable } from "./scan.ts";
import { fetchExecutor } from "../../tests/helpers/elasticsearch-search-executor.ts";
import { jsonText, SearchError } from "./text.ts";
import { isSearchRefusal, type SearchRefusal } from "./refusal.ts";
import type { SearchCost } from "./cost.ts";

/** The refusal in a slot, or a failure naming what the slot holds. */
function refusalIn(payload: unknown): SearchRefusal["refused"] {
  assert(isSearchRefusal(payload), `not a refusal: ${JSON.stringify(payload)}`);
  return payload.refused;
}

const encoder = new TextEncoder();
const json = (value: unknown) => encoder.encode(JSON.stringify(value));

const NOTES = "mutable://app/accounts/ana/notes/";

/** app-a writes the notes and searches them by title and body. */
const appA: IndexDeclaration = {
  name: "app-a.notes",
  version: 1,
  covers: ["mutable://app/accounts/{account}/notes/{id}"],
  text: ["/title", "/body"],
  time: ["/updatedAt"],
};

/** app-b collaborates over the same notes and finds them by title only. */
const appB: IndexDeclaration = {
  name: "app-b.notes",
  version: 1,
  covers: ["mutable://app/accounts/{account}/notes/{id}"],
  text: ["/title"],
};

const notes: Output<Uint8Array>[] = ([
  [`${NOTES}1`, { title: "Dentist", body: "Tuesday, bring the forms" }],
  [`${NOTES}2`, { title: "Groceries", body: "milk, dentist floss" }],
  [`${NOTES}3`, { title: "Tuesday standup", body: "notes for the team" }],
  [`${NOTES}3/status`, { state: "done, dentist" }],
] as [string, unknown][]).map(([uri, payload]) => [uri, json(payload)]);

async function memoryNode() {
  const store = new MemoryStore();
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  return new SaveClient(mapToBytes, BYTES_ENTITY, store);
}

function sqlite() {
  const db = new Database(":memory:");
  const executor: SqliteExecutor = {
    query(sql, args) {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql)) {
        const rows = stmt.all(...((args ?? []) as BindValue[])) as Record<
          string,
          unknown
        >[];
        return { rows, rowCount: rows.length };
      }
      stmt.run(...((args ?? []) as BindValue[]));
      return { rows: [], rowCount: db.changes };
    },
    transaction: (fn) => fn(executor),
  };
  return { db, executor };
}

/** The table an index lives in, named by the operator from its key. */
const tableFor = (key: string) => "search_" + key.replace(/[^a-z0-9]/g, "_");

// A layer takes the declaration's time with its text: a declaration that
// names one is served with x-order=recent, and the mount checks it.
const scanLayer = (below: ProtocolInterfaceNode, d: Interpreted) =>
  searchable(below, {
    textOf: d.textOf,
    timeOf: d.timeOf ?? undefined,
    ordered: true,
    page: 256,
  });

function ftsOptions(
  executor: SqliteExecutor,
  d: Interpreted,
): FtsSearchOptions {
  return {
    executor,
    textOf: d.textOf,
    // The declaration's time, or none: an index is made to keep times
    // when its declaration names one.
    timeOf: d.timeOf,
    scope: ["mutable://app/accounts/{account}/notes/"],
    table: tableFor(d.key),
    receive: "index",
    deadlineMs: 30_000,
    batch: 40,
    cost: null,
  };
}

/**
 * A ledger kept in memory. A node that outlives its process keeps one in
 * the data layer (see the test "a ledger kept as records").
 */
function memoryLedger(): DeclarationLedger & { hashes: Map<string, string> } {
  const hashes = new Map<string, string>();
  return {
    hashes,
    recorded: (key) => Promise.resolve(hashes.get(key) ?? null),
    record(key, hash) {
      if (hashes.has(key)) throw new Error(`${key} is recorded already`);
      hashes.set(key, hash);
      return Promise.resolve();
    },
  };
}

/** Run fill steps until the index is served; the number of steps. */
async function fillAll(
  node: DeclaredSearch,
  key: string,
  run: FillRun,
): Promise<number> {
  let steps = 0;
  let state: IndexStatus;
  do {
    state = await node.fill(key, run);
    steps++;
    if (steps > 10_000) throw new Error("the fill does not finish");
  } while (state.state === "filling");
  return steps;
}

interface Made {
  node: DeclaredSearch;
  /** The store the records are kept in. */
  records: ProtocolInterfaceNode;
  /** A fill step for a declaration: the strategy's backfill, bound. */
  run(d: Interpreted, budget: number): FillRun;
  close(): void | Promise<void>;
}

/** Each way of answering, set up with the declarations it serves. */
const WAYS: {
  name: string;
  make(
    declarations: IndexDeclaration[],
    unnamed: Unnamed,
    ledger?: DeclarationLedger,
  ): Promise<Made>;
}[] = [
  {
    name: "scan",
    async make(declarations, unnamed, ledger = memoryLedger()) {
      const records = await memoryNode();
      const node = await declaredSearch(records, {
        declarations,
        decoders: {},
        cost: null,
        ledger,
        unnamed,
        layer: scanLayer,
      });
      // A scan keeps no index: there is nothing to fill.
      const run = () => () => Promise.resolve({ mark: null, records: 0 });
      return { node, records, run, close: () => {} };
    },
  },
  {
    name: "fts5",
    async make(declarations, unnamed, ledger = memoryLedger()) {
      const { db, executor } = sqlite();
      const store = new SqliteStore("t", executor);
      await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
      const records = new SaveClient(mapToBytes, BYTES_ENTITY, store);
      const node = await declaredSearch(records, {
        declarations,
        decoders: {},
        cost: null,
        ledger,
        unnamed,
        layer: (below, d) => {
          provisionFtsSearch(executor, tableFor(d.key), {
            prefixes: [],
            times: d.timeOf !== null,
          });
          return ftsSearch(below, ftsOptions(executor, d));
        },
      });
      const run = (d: Interpreted, budget: number): FillRun => (from) =>
        backfillFts(records, ftsOptions(executor, d), { from, budget });
      return { node, records, run, close: () => db.close() };
    },
  },
];

// Elasticsearch joins the ways when a cluster is named. Every index a test
// makes is named under B3ND_ES_INDEX_PREFIX (a cluster may be shared) and
// deleted after it.
const ES_URL = Deno.env.get("B3ND_ES_URL");
const ES_PREFIX = Deno.env.get("B3ND_ES_INDEX_PREFIX") ?? "b3nd-search-test-";

/** The Elasticsearch index a declaration's search lives in. */
const esIndexFor = (run: string, key: string) =>
  `${ES_PREFIX}declare-${run}-${tableFor(key).replaceAll("_", "-")}`;

function esOptions(
  executor: ElasticsearchSearchExecutor,
  run: string,
  records: ProtocolInterfaceNode,
  d: Interpreted,
): ElasticsearchSearchOptions {
  return {
    executor,
    index: esIndexFor(run, d.key),
    textOf: d.textOf,
    covers: d.covers,
    timeOf: d.timeOf ?? undefined,
    store: records,
    refresh: "wait_for",
    page: 256,
    deadlineMs: 30_000,
  };
}

if (ES_URL) {
  WAYS.push({
    name: "elasticsearch, live",
    async make(declarations, unnamed, ledger = memoryLedger()) {
      const executor = fetchExecutor(ES_URL);
      const run = crypto.randomUUID().slice(0, 8);
      // The operator provisions an index before it declares; these tests
      // declare these keys.
      const keys = ["app-a.notes@1", "app-a.notes@2", "app-b.notes@1"];
      for (const key of keys) {
        await provisionElasticsearchSearch(executor, esIndexFor(run, key));
      }
      const close = async () => {
        for (const key of keys) {
          await executor.deleteIndex(esIndexFor(run, key));
        }
      };
      try {
        const records = await memoryNode();
        const node = await declaredSearch(records, {
          declarations,
          decoders: {},
          cost: null,
          ledger,
          unnamed,
          layer: (below, d) =>
            inFront(
              below,
              elasticsearchSearch(esOptions(executor, run, records, d)),
            ),
        });
        const fill = (d: Interpreted, budget: number): FillRun => (from) =>
          backfillElasticsearchSearch(
            records,
            esOptions(executor, run, records, d),
            { prefix: "mutable://app/accounts/", from, budget },
          );
        return { node, records, run: fill, close };
      } catch (e) {
        await close();
        throw e;
      }
    },
  });
}

async function uris(
  node: ProtocolInterfaceNode,
  locator: string,
): Promise<unknown> {
  const [[, answer]] = await node.read([locator]);
  return answer;
}

for (const way of WAYS) {
  Deno.test(`declaredSearch (${way.name}): two declarations over the same records answer differently`, async () => {
    const { node, close } = await way.make([appA, appB], "refuse");
    try {
      const results = await node.receive(notes);
      assert(results.every((r) => r.accepted));
      const ask = (index: string, words: string) =>
        uris(
          node,
          `${NOTES}{id}?search=${words}&x-search.index=${index}`,
        );
      // app-a reads bodies: "dentist" is in one title and one body.
      assertEquals(await ask("app-a.notes@1", "dentist"), [
        `${NOTES}1`,
        `${NOTES}2`,
      ]);
      // app-b reads titles only.
      assertEquals(await ask("app-b.notes@1", "dentist"), [`${NOTES}1`]);
      assertEquals(await ask("app-a.notes@1", "tue"), [
        `${NOTES}1`,
        `${NOTES}3`,
      ]);
      assertEquals(await ask("app-b.notes@1", "tue"), [`${NOTES}3`]);
      // The status leaf is no one's record, whatever it says.
      assertEquals(await ask("app-a.notes@1", "done"), []);
      // One read may ask both, and plain locators beside them.
      const both = await node.read([
        `${NOTES}{id}?search=forms&x-search.index=app-a.notes@1`,
        `${NOTES}{id}?search=forms&x-search.index=app-b.notes@1`,
        `${NOTES}1`,
      ]);
      assertEquals(both[0][1], [`${NOTES}1`]);
      assertEquals(both[1][1], []);
      assert(both[2][1] instanceof Uint8Array);
    } finally {
      close();
    }
  });

  Deno.test(`declaredSearch (${way.name}): an index it does not serve is refused, not substituted`, async () => {
    const { node, close } = await way.make([appA, appB], "refuse");
    try {
      await node.receive(notes);
      // An index it does not serve is refused in the search's own slot:
      // the node's state, not the caller's grammar.
      for (const index of ["app-c.notes@1", "app-a.notes@2"]) {
        const refused = refusalIn(
          await uris(node, `${NOTES}{id}?search=dent&x-search.index=${index}`),
        );
        assertEquals(refused.code, "unserved");
        assert(refused.message.includes("does not serve"), refused.message);
        // It says what it does serve.
        assert(refused.message.includes("app-a.notes@1, app-b.notes@1"));
      }
      // Beside a search it serves, in the same read: that one answers.
      const [[, refusedSlot], [, served]] = await node.read([
        `${NOTES}{id}?search=dent&x-search.index=app-c.notes@1`,
        `${NOTES}{id}?search=dent&x-search.index=app-b.notes@1`,
      ]);
      assertEquals(refusalIn(refusedSlot).code, "unserved");
      assertEquals(served, [`${NOTES}1`]);
      // A key that is not name@version is the caller's grammar: it throws,
      // and refuses the whole read.
      const error = await assertRejects(
        () =>
          node.read([
            `${NOTES}{id}?search=dent&x-search.index=app-a.notes@01`,
            `${NOTES}{id}?search=dent&x-search.index=app-b.notes@1`,
          ]),
        SearchError,
        "name@version",
      );
      assertEquals((error as SearchError).code, "INVALID_URI");
      // A search that names no index, where the node refuses those.
      await assertRejects(
        () => uris(node, `${NOTES}{id}?search=dent`),
        SearchError,
        "names no index",
      );
      // The index param on a locator that is not a search.
      await assertRejects(
        () => uris(node, `${NOTES}1?x-search.index=app-a.notes@1`),
        SearchError,
        "is not a search",
      );
    } finally {
      close();
    }
  });

  Deno.test(`declaredSearch (${way.name}): a page's cursor asks again under the same index`, async () => {
    const { node, close } = await way.make([appA, appB], {
      as: "app-b.notes@1",
    });
    try {
      await node.receive(notes);
      const first = await uris(
        node,
        `${NOTES}**?fn=find&format=uris&search=t&limit=1&x-search.index=app-a.notes@1`,
      ) as unknown[];
      assertEquals(first[0], `${NOTES}1`);
      const [again] = first[1] as [string, { next: string | null }];
      assert(again.includes("x-search.index=app-a.notes%401"), again);
      const second = await uris(node, again) as unknown[];
      // Note 2 has no word starting with "t" under app-a's text.
      assertEquals(second[0], `${NOTES}3`);
      // With no index named, this node answers as app-b and says so.
      const unnamed = await uris(
        node,
        `${NOTES}{id}?search=tue&limit=5`,
      ) as unknown[];
      assertEquals(unnamed[0], `${NOTES}3`);
      const [slot] = unnamed[1] as [string, unknown];
      assert(slot.includes("x-search.index=app-b.notes%401"), slot);
    } finally {
      close();
    }
  });
}

Deno.test("declaredSearch: a declared time answers x-order=recent, a page at a time", async () => {
  const node = await declaredSearch(await memoryNode(), {
    declarations: [appA],
    decoders: {},
    cost: null,
    ledger: memoryLedger(),
    unnamed: "refuse",
    layer: (below, d) =>
      searchable(below, {
        textOf: d.textOf,
        timeOf: d.timeOf ?? undefined,
        ordered: true,
        page: 256,
      }),
  });
  await node.receive(([
    [`${NOTES}a`, { title: "Dentist", updatedAt: "2026-03-01T09:00:00Z" }],
    [`${NOTES}b`, {
      title: "Dentist again",
      updatedAt: "2026-05-01T09:00:00Z",
    }],
    [`${NOTES}c`, { title: "Dentist forms" }],
    [`${NOTES}d`, { title: "Dentist", updatedAt: "2026-04-01T09:00:00Z" }],
  ] as [string, unknown][]).map(([uri, payload]) => [uri, json(payload)]));
  const asked =
    `${NOTES}{id}?search=dent&x-order=recent&limit=2&x-search.index=app-a.notes@1`;
  const first = await uris(node, asked) as unknown[];
  assertEquals(first.slice(0, 2), [`${NOTES}b`, `${NOTES}d`]);
  const [next] = first[2] as [string, unknown];
  assert(next.includes("x-search.index=app-a.notes%401"), next);
  assert(next.includes("x-order=recent"), next);
  const second = await uris(node, next) as unknown[];
  // The one with no time comes after all that have one.
  assertEquals(second.slice(0, 2), [`${NOTES}a`, `${NOTES}c`]);
});

Deno.test("declaredSearch (fts5): a declared time answers x-order=recent from its own index; a declaration with none refuses it", async () => {
  const fts5 = WAYS.find((way) => way.name === "fts5")!;
  const { node, close } = await fts5.make([appA, appB], "refuse");
  try {
    await node.receive(([
      [`${NOTES}a`, { title: "Dentist", updatedAt: "2026-03-01T09:00:00Z" }],
      [`${NOTES}b`, {
        title: "Dentist again",
        updatedAt: "2026-05-01T09:00:00Z",
      }],
      [`${NOTES}c`, { title: "Dentist forms" }],
      [`${NOTES}d`, { title: "Dentist", updatedAt: "2026-04-01T09:00:00Z" }],
      [`${NOTES}e`, { title: "Dentist", updatedAt: "2026-04-01T09:00:00Z" }],
    ] as [string, unknown][]).map(([uri, payload]) => [uri, json(payload)]));
    const asked =
      `${NOTES}{id}?search=dent&x-order=recent&limit=2&x-search.index=app-a.notes@1`;
    const first = await uris(node, asked) as unknown[];
    assertEquals(first.slice(0, 2), [`${NOTES}b`, `${NOTES}d`]);
    const [next] = first[2] as [string, unknown];
    assert(next.includes("x-search.index=app-a.notes%401"), next);
    assert(next.includes("x-order=recent"), next);
    assert(
      next.includes(`x-after=${Date.parse("2026-04-01T09:00:00Z")}`),
      next,
    );
    const second = await uris(node, next) as unknown[];
    assertEquals(second.slice(0, 2), [`${NOTES}e`, `${NOTES}a`]);
    const [last] = second[2] as [string, unknown];
    // The one with no time comes after all that have one.
    assertEquals((await uris(node, last) as unknown[])[0], `${NOTES}c`);
    // app-b declares no time: its index keeps none, and refuses the order.
    await assertRejects(
      () =>
        uris(
          node,
          `${NOTES}{id}?search=dent&x-order=recent&x-search.index=app-b.notes@1`,
        ),
      SearchError,
      "recent needs the protocol's timeOf",
    );
  } finally {
    await close();
  }
});

Deno.test("declaredSearch: a declaration that names a time is refused, at mount and at declare, by a layer that refuses x-order=recent", async () => {
  const base = { decoders: {}, cost: null, unnamed: "refuse" as const };
  // A strategy handed no timeOf.
  const refused = await assertRejects(
    async () =>
      void await declaredSearch(await memoryNode(), {
        ...base,
        ledger: memoryLedger(),
        declarations: [appA],
        layer: (below, d) =>
          searchable(below, { textOf: d.textOf, ordered: true, page: 256 }),
      }),
    Error,
    "app-a.notes@1 names a time, so it is served with x-order=recent",
  );
  assert(
    refused.message.includes("Give the layer the declaration's timeOf"),
    refused.message,
  );

  // An FTS5 index provisioned without times, under a node given the
  // declaration's time: what used to refuse recent read by read.
  const { db, executor } = sqlite();
  try {
    const store = new SqliteStore("t", executor);
    await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
    const records = new SaveClient(mapToBytes, BYTES_ENTITY, store);
    let times = false;
    const layer = (below: ProtocolInterfaceNode, d: Interpreted) => {
      provisionFtsSearch(executor, tableFor(d.key), { prefixes: [], times });
      return ftsSearch(below, ftsOptions(executor, d));
    };
    const said = await assertRejects(
      async () =>
        void await declaredSearch(records, {
          ...base,
          ledger: memoryLedger(),
          declarations: [appA],
          layer,
        }),
      Error,
      "provisionFtsSearch(…, { times: true })",
    );
    assert(said.message.includes("app-a.notes@1 names a time"), said.message);
    assert(said.message.includes("this index keeps no time"), said.message);

    // A declaration that names no time mounts on such an index, and
    // refuses recent as it always did.
    const node = await declaredSearch(records, {
      ...base,
      ledger: memoryLedger(),
      declarations: [appB],
      layer,
    });
    await assertRejects(
      () =>
        node.read([
          `${NOTES}{id}?search=dent&x-order=recent&x-search.index=app-b.notes@1`,
        ]),
      SearchError,
      "recent needs the protocol's timeOf",
    );

    // Declared while the node runs, over the index made without times
    // above: refused, and not taken.
    await assertRejects(() => node.declare(appA), Error, "names a time");
    assertEquals(node.indexes().map((i) => i.key), ["app-b.notes@1"]);

    // Its tables dropped and made again with times: taken, and served
    // with recent once filled.
    for (const name of ["docs", "fts", "vocab", "layout"]) {
      db.exec(`DROP TABLE "${tableFor("app-a.notes@1")}_${name}"`);
    }
    times = true;
    const d = await node.declare(appA);
    await node.fill(
      d.key,
      (from) => backfillFts(records, ftsOptions(executor, d), { from }),
    );
    await node.receive([
      [`${NOTES}a`, json({ title: "Dentist", updatedAt: "2026-01-01" })],
      [`${NOTES}b`, json({ title: "Dentist", updatedAt: "2026-03-01" })],
    ]);
    assertEquals(
      (await node.read([
        `${NOTES}{id}?search=dent&x-order=recent&x-search.index=app-a.notes@1`,
      ]))[0][1],
      [`${NOTES}b`, `${NOTES}a`],
    );
  } finally {
    db.close();
  }
});

Deno.test("declaredSearch: unnamed pass sends a bare search to the node behind", async () => {
  // Behind it, an older node that searches under its own text.
  const older = searchable(await memoryNode(), { textOf: jsonText, page: 256 });
  const node = await declaredSearch(older, {
    declarations: [appB],
    decoders: {},
    cost: null,
    ledger: memoryLedger(),
    unnamed: "pass",
    layer: scanLayer,
  });
  await node.receive(notes);
  // jsonText reads everything, the status leaf too.
  assertEquals(await uris(node, `${NOTES}**?fn=find&format=uris&search=done`), [
    `${NOTES}3/status`,
  ]);
  assertEquals(
    await uris(node, `${NOTES}{id}?search=done&x-search.index=app-b.notes@1`),
    [],
  );
});

Deno.test("a search node that serves no declarations refuses one that names an index", async () => {
  const inner = await memoryNode();
  await inner.receive(notes);
  const { db, executor } = sqlite();
  provisionFtsSearch(executor, "plain", { prefixes: [], times: false });
  const nodes: ProtocolInterfaceNode[] = [
    searchable(inner, { textOf: jsonText, page: 256 }),
    ftsSearch(inner, {
      executor,
      textOf: jsonText,
      timeOf: null,
      scope: [NOTES],
      table: "plain",
      receive: "index",
      deadlineMs: 30_000,
      batch: 40,
      cost: null,
    }),
  ];
  for (const node of nodes) {
    for (
      const locator of [
        `${NOTES}{id}?search=dent&x-search.index=app-a.notes@1`,
        `${NOTES}**?fn=find&search=dent&x-search.index=app-a.notes@1`,
      ]
    ) {
      await assertRejects(
        () => uris(node, locator),
        SearchError,
        "serves no index declarations",
      );
    }
  }
  db.close();
});

Deno.test("declaredSearch: a key declared twice, or an unserved unnamed, is refused at mount", async () => {
  const records = await memoryNode();
  const base = {
    decoders: {},
    layer: scanLayer,
    ledger: memoryLedger(),
    cost: null,
  };
  await assertRejects(
    () =>
      declaredSearch(records, {
        ...base,
        declarations: [appA, { ...appA }],
        unnamed: "refuse",
      }),
    Error,
    "declared twice",
  );
  await assertRejects(
    () =>
      declaredSearch(records, {
        ...base,
        declarations: [appA],
        unnamed: { as: "app-b.notes@1" },
      }),
    Error,
    "not served",
  );
  // No ledger: no way to tell a rewritten version from a new one.
  await assertRejects(
    () =>
      declaredSearch(records, {
        decoders: {},
        cost: null,
        layer: scanLayer,
        declarations: [appA],
        unnamed: "refuse",
      } as unknown as DeclaredSearchOptions),
    Error,
    "ledger is required",
  );
});

/** app-a's next version, which reads tags too. */
const appA2: IndexDeclaration = {
  ...appA,
  version: 2,
  text: ["/title", "/body", "/tags"],
};

for (const way of WAYS) {
  Deno.test(`declaredSearch (${way.name}): a new version is declared while running, filled, served, and the old one retired`, async () => {
    const made = await way.make([appA], "refuse");
    const { node } = made;
    try {
      // Version 1 is served while the notes are written.
      await node.receive([
        ...notes,
        [`${NOTES}4`, json({ title: "Trip", body: "", tags: ["travel"] })],
      ]);
      const ask = (index: string) =>
        uris(node, `${NOTES}{id}?search=travel&x-search.index=${index}`);

      // app-a declares version 2. It gets an index of its own, filling.
      const d2 = await node.declare(appA2);
      assertEquals(d2.key, "app-a.notes@2");
      const filling = refusalIn(await ask("app-a.notes@2"));
      assertEquals(filling.code, "filling");
      assert(filling.message.includes("is filling"), filling.message);
      assert(filling.message.includes("never part-filled"), filling.message);
      assert(filling.message.includes("it serves app-a.notes@1"));
      // Version 1 answers as before meanwhile.
      assertEquals(await ask("app-a.notes@1"), []);

      // A write during the fill reaches the new index too.
      await node.receive([
        [`${NOTES}5`, json({ title: "Travel plans", body: "", tags: [] })],
      ]);
      const steps = await fillAll(node, d2.key, made.run(d2, 2));
      assert(steps >= 1);
      assertEquals(await ask("app-a.notes@2"), [`${NOTES}4`, `${NOTES}5`]);
      assertEquals(await ask("app-a.notes@1"), [`${NOTES}5`]);

      // Version 1 retired: a reader still asking for it is refused, told
      // it is retired, and never answered under version 2.
      await node.retire("app-a.notes@1");
      const gone = refusalIn(await ask("app-a.notes@1"));
      assertEquals(gone.code, "unserved");
      assert(
        gone.message.includes("which is retired; it serves app-a.notes@2"),
        gone.message,
      );
      // Writes still reach version 2, through the layer that stood on 1.
      await node.receive([
        [`${NOTES}6`, json({ title: "x", body: "", tags: ["travel"] })],
      ]);
      assertEquals(await ask("app-a.notes@2"), [
        `${NOTES}4`,
        `${NOTES}5`,
        `${NOTES}6`,
      ]);
      // Plain reads are untouched.
      const [[, row]] = await node.read([`${NOTES}6`]);
      assert(row instanceof Uint8Array);
      assertEquals(
        node.indexes().map(({ key, state }) => [key, state]),
        [["app-a.notes@2", "serving"], ["app-a.notes@1", "retired"]],
      );
      await assertRejects(() => node.retire("app-a.notes@1"), Error, "retired");
      await assertRejects(
        () => node.fill("app-a.notes@1", made.run(d2, 2)),
        Error,
        "not filling here (retired)",
      );
    } finally {
      await made.close();
    }
  });

  Deno.test(`declaredSearch (${way.name}): a version is never rewritten`, async () => {
    const ledger = memoryLedger();
    const made = await way.make([], "refuse", ledger);
    const { node } = made;
    try {
      await node.receive(notes);
      const d = await node.declare(appA);
      // Twice while it is declared: refused, whatever it says.
      await assertRejects(
        () => node.declare(appA),
        Error,
        "already declared here (filling)",
      );
      // Retired before it was ever served: nothing was recorded, so the
      // key is free to say something else.
      await node.retire(d.key);
      assertEquals(ledger.hashes.size, 0);
      const titles = { ...appA, text: ["/title"] };
      const t = await node.declare(titles);
      await fillAll(node, t.key, made.run(t, 3));
      assertEquals(
        ledger.hashes.get("app-a.notes@1"),
        await declarationHash(titles),
      );
      assertEquals(
        await uris(
          node,
          `${NOTES}{id}?search=forms&x-search.index=app-a.notes@1`,
        ),
        [],
      );
      // Served once: from now on app-a.notes@1 says exactly that.
      await node.retire(t.key);
      const rewritten = await assertRejects(
        () => node.declare(appA),
        Error,
        "A version is never rewritten: declare app-a.notes@2",
      );
      assert(rewritten.message.includes(await declarationHash(titles)));
      // The same content, keys in another order, comes back and fills.
      const again = await node.declare({
        time: titles.time,
        text: titles.text,
        covers: titles.covers,
        version: 1,
        name: "app-a.notes",
      });
      await fillAll(node, again.key, made.run(again, 3));
      assertEquals(
        await uris(
          node,
          `${NOTES}{id}?search=dentist&x-search.index=app-a.notes@1`,
        ),
        [`${NOTES}1`],
      );
    } finally {
      await made.close();
    }
    // Another node over the same ledger refuses the rewrite at mount too.
    await assertRejects(
      () => way.make([appA], "refuse", ledger),
      Error,
      "never rewritten",
    );
  });

  Deno.test(`declaredSearch (${way.name}): the filling state is visible to a reader`, async () => {
    const made = await way.make([appB], { as: "app-b.notes@1" }, undefined);
    const { node } = made;
    try {
      await node.receive(notes);
      const d = await node.declare(appA);
      let status = (await node.status()).details as Record<string, unknown>;
      assertEquals(status.indexes, ["app-b.notes@1"]);
      assertEquals(status.filling, {
        "app-a.notes@1": { mark: null, records: 0 },
      });
      if (way.name !== "scan") {
        // One step of two records: the fill stands at the second note.
        const step = await node.fill(d.key, made.run(d, 2));
        assertEquals(step.state, "filling");
        assertEquals(step.mark, `${NOTES}2`);
        status = (await node.status()).details as Record<string, unknown>;
        assertEquals(status.filling, {
          "app-a.notes@1": { mark: `${NOTES}2`, records: 2 },
        });
        const filling = refusalIn(
          await uris(
            node,
            `${NOTES}{id}?search=dent&x-search.index=app-a.notes@1`,
          ),
        );
        assertEquals(filling.code, "filling");
        assert(
          filling.message.includes(`filling (2 records listed, at ${NOTES}2)`),
          filling.message,
        );
      }
      await fillAll(node, d.key, made.run(d, 2));
      status = (await node.status()).details as Record<string, unknown>;
      assertEquals(status.indexes, ["app-b.notes@1", "app-a.notes@1"]);
      assertEquals(status.filling, {});
      // A fill run that answers something else is refused, and changes
      // nothing.
      const d2 = await node.declare(appA2);
      await assertRejects(
        () =>
          node.fill(
            d2.key,
            () =>
              Promise.resolve({ mark: 3 } as unknown as FollowBackfillResult),
          ),
        Error,
        "not { mark, records }",
      );
      assertEquals(
        node.indexes().find((i) => i.key === d2.key)?.state,
        "filling",
      );
      // The unnamed default retired: a bare search is refused, not sent
      // to another index.
      await node.retire("app-b.notes@1");
      const gone = refusalIn(await uris(node, `${NOTES}{id}?search=dent`));
      assertEquals(gone.code, "unserved");
      assert(
        gone.message.includes("which is retired; it serves app-a.notes@1"),
        gone.message,
      );
      status = (await node.status()).details as Record<string, unknown>;
      assertEquals(status.retired, ["app-b.notes@1"]);
    } finally {
      await made.close();
    }
  });
}

Deno.test("declaredSearch: a fill step holds back the writes it covers, and only those", async () => {
  const records = await memoryNode();
  const node = await declaredSearch(records, {
    declarations: [],
    decoders: {},
    cost: null,
    ledger: memoryLedger(),
    unnamed: "refuse",
    layer: scanLayer,
  });
  const d = await node.declare(appA);
  let open!: () => void;
  const gate = new Promise<void>((resolve) => open = resolve);
  const order: string[] = [];
  const step = node.fill(d.key, async () => {
    order.push("fill begins");
    await gate;
    order.push("fill ends");
    return { mark: null, records: 0 };
  });
  // Let the step begin.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const covered = node.receive([[`${NOTES}7`, json({ title: "Covered" })]])
    .then(() => order.push("covered write"));
  const other = node.receive([[
    "mutable://app/accounts/ana/files/7",
    json({ title: "Not covered" }),
  ]]).then(() => order.push("other write"));
  await other;
  await new Promise((resolve) => setTimeout(resolve, 0));
  open();
  await Promise.all([step, covered]);
  assertEquals(order, [
    "fill begins",
    "other write",
    "fill ends",
    "covered write",
  ]);
  // A second step while one goes is refused.
  const d2 = await node.declare(appA2);
  let release!: () => void;
  const held = new Promise<void>((resolve) => release = resolve);
  const first = node.fill(d2.key, async () => {
    await held;
    return { mark: `${NOTES}1`, records: 1 };
  });
  await assertRejects(
    () => node.fill(d2.key, () => Promise.resolve({ mark: null, records: 0 })),
    Error,
    "already going",
  );
  // Retired while its step runs: retire waits for the step, and the step
  // does not serve it.
  const retiring = node.retire(d2.key);
  release();
  await assertRejects(() => first, Error, "was retired while its fill ran");
  await retiring;
  assertEquals(node.indexes().map((i) => [i.key, i.state]), [
    ["app-a.notes@1", "serving"],
    ["app-a.notes@2", "retired"],
  ]);
});

Deno.test("declaredSearch: a ledger kept as records, across a restart", async () => {
  const records = await memoryNode();
  // The operator keeps one record per key under a prefix of its own.
  const at = (key: string) => `mutable://node/search/served/${key}`;
  const ledger: DeclarationLedger = {
    async recorded(key) {
      const [[, payload]] = await records.read([at(key)]);
      return payload instanceof Uint8Array
        ? new TextDecoder().decode(payload)
        : null;
    },
    async record(key, hash) {
      const [result] = await records.receive([
        [at(key), new TextEncoder().encode(hash)],
      ]);
      if (!result.accepted) throw new Error(result.error);
    },
  };
  const first = await declaredSearch(records, {
    declarations: [],
    decoders: {},
    cost: null,
    ledger,
    unnamed: "refuse",
    layer: scanLayer,
  });
  // The declaration is data: the app wrote it, the operator reads it back.
  const declaredAt = "mutable://app/apps/app-a/indexes/notes/1";
  await records.receive([[declaredAt, json(appA)]]);
  const [[, stored]] = await records.read([declaredAt]);
  const d = await first.declare(parseDeclaration(stored));
  await fillAll(
    first,
    d.key,
    () => Promise.resolve({ mark: null, records: 0 }),
  );

  // The node restarts. The rewritten version is refused on the way up.
  const rewritten = { ...appA, text: ["/title"] };
  await assertRejects(
    () =>
      declaredSearch(records, {
        declarations: [rewritten],
        decoders: {},
        cost: null,
        ledger,
        unnamed: "refuse",
        layer: scanLayer,
      }),
    Error,
    "never rewritten",
  );
  const second = await declaredSearch(records, {
    declarations: [],
    decoders: {},
    cost: null,
    ledger,
    unnamed: "refuse",
    layer: scanLayer,
  });
  await assertRejects(
    () => second.declare(rewritten),
    Error,
    "never rewritten",
  );
  await second.declare(appA);
});

Deno.test("declaredSearch: a sealed note is found through the companion its app writes", async () => {
  // The app seals the note and writes, beside it, the words it lets out:
  // its title, and nothing of the body.
  const sealed: IndexDeclaration = {
    name: "app-a.sealed-notes",
    version: 1,
    covers: ["mutable://app/accounts/{account}/notes-search/{id}"],
    text: ["/title"],
  };
  const records = await memoryNode();
  // The declaration is data too: written, then read back by the operator.
  const at = "mutable://app/apps/app-a/indexes/sealed-notes/1";
  await records.receive([[at, json(sealed)]]);
  const [[, stored]] = await records.read([at]);
  const node = await declaredSearch(records, {
    declarations: [parseDeclaration(stored)],
    decoders: {},
    cost: null,
    ledger: memoryLedger(),
    unnamed: "refuse",
    layer: scanLayer,
  });
  const ciphertext = crypto.getRandomValues(new Uint8Array(48));
  await node.receive([
    [`${NOTES}9`, ciphertext],
    ["mutable://app/accounts/ana/notes-search/9", json({ title: "Lawyer" })],
  ]);
  const found = await uris(
    node,
    "mutable://app/accounts/ana/notes-search/{id}?search=law&x-search.index=app-a.sealed-notes@1",
  );
  // The companion is found; the app reads notes/9 by the same id.
  assertEquals(found, ["mutable://app/accounts/ana/notes-search/9"]);
  const status = await node.status();
  assertEquals(
    (status.details as Record<string, unknown>).indexes,
    ["app-a.sealed-notes@1"],
  );
});

// ── Declared while writes go on, then held to the conformance check ──

/**
 * A declaration that reads the conformance corpus exactly as the check's
 * own `TextOf` and `TimeOf` do: every record under `mutable://app/orgs/`
 * (the check's "outside" records among them), sealed ones left out, its
 * time in `at` and not in its text.
 */
const corpus: IndexDeclaration = {
  name: "app-a.corpus",
  version: 1,
  covers: ["mutable://app/orgs/{+rest}"],
  except: ["mutable://app/orgs/{+rest}-sealed"],
  text: ["/title", "/body", "/tags", "/n"],
  time: ["/at"],
};
const CORPUS_KEY = "app-a.corpus@1";
const CORPUS_ROOT = "mutable://app/orgs/";

/** What the wire carries: a payload as JSON bytes, or null to delete. */
const asBytes = (outputs: Output[]): Output[] =>
  outputs.map(([uri, payload]) => [
    uri,
    payload === null ? null : json(payload),
  ]);

interface Rig {
  node: DeclaredSearch;
  run(d: Interpreted, budget: number): FillRun;
  close(): Promise<void> | void;
}

/**
 * Run the conformance check against a node that is already serving, and
 * that takes `corpus` halfway through the check's first write. Writes go on
 * in chunks while the fill runs a budget at a time; a search naming the
 * index is asked after every step and must be refused while it fills. The
 * check's reads wait for the fill, then name the index.
 */
async function conformsAfterLiveFill(
  rig: () => Promise<Rig>,
  options: {
    seed: number;
    orders: SearchOrder[];
    chunk: number;
    budget: number;
  },
): Promise<{ refused: number; writesWhileFilling: number; steps: number }> {
  let made: Rig | undefined;
  const seen = { refused: 0, writesWhileFilling: 0, steps: 0 };
  try {
    await searchConformance(async () => {
      made = await rig();
      const { node } = made;
      let fill: Promise<void> | null = null;
      let filling = false;
      const refusedNow = async () => {
        const [[, answer]] = await node.read([
          `${CORPUS_ROOT}acme/{account}/notes/{id}?search=ana&x-search.index=${CORPUS_KEY}`,
        ]);
        return isSearchRefusal(answer) && answer.refused.code === "filling";
      };
      return {
        async write(outputs) {
          const bytes = asBytes(outputs);
          for (let i = 0; i < bytes.length; i += options.chunk) {
            if (fill === null && i >= bytes.length / 2) {
              const d = await node.declare(corpus);
              filling = true;
              if (await refusedNow()) seen.refused++;
              fill = (async () => {
                let state: IndexStatus;
                do {
                  state = await node.fill(
                    CORPUS_KEY,
                    made!.run(d, options.budget),
                  );
                  seen.steps++;
                  if (state.state === "filling" && await refusedNow()) {
                    seen.refused++;
                  }
                } while (state.state === "filling");
                filling = false;
              })();
            }
            await node.receive(bytes.slice(i, i + options.chunk));
            if (filling) seen.writesWhileFilling++;
          }
        },
        async read(locators) {
          await fill;
          return await node.read(
            locators.map((l) => isSearch(l) ? withIndex(l, CORPUS_KEY) : l),
          );
        },
      };
    }, {
      seed: options.seed,
      globs: true,
      orders: options.orders,
      // The reads below name the index for the reader: every cursor slot
      // must name it too.
      index: CORPUS_KEY,
    });
  } finally {
    await made?.close();
  }
  assert(seen.refused > 0, "a search was refused while the index filled");
  assert(seen.writesWhileFilling > 0, "writes landed while the index filled");
  assert(seen.steps > 1, "the fill took more than one step");
  return seen;
}

Deno.test("declaredSearch (scan): a search that names no index, answered under a default one, is conformant and its cursor names that index", async () => {
  for (const seed of [1, 2]) {
    const { found } = await searchConformance(async () => {
      const node = await declaredSearch(await memoryNode(), {
        declarations: [corpus],
        decoders: {},
        cost: null,
        ledger: memoryLedger(),
        unnamed: { as: CORPUS_KEY },
        layer: scanLayer,
      });
      return {
        write: async (outputs) => void await node.receive(asBytes(outputs)),
        // Read as asked: the reader names no index.
        read: (locators) => node.read(locators),
      };
    }, {
      seed,
      globs: true,
      orders: ["relevance", "recent"],
      index: CORPUS_KEY,
    });
    assert(found > 0, `seed ${seed} found something`);
  }
});

Deno.test("declaredSearch (fts5): declared while writes go on, refused while filling, conformant after", async () => {
  for (const seed of [1, 2, 3, 4]) {
    await conformsAfterLiveFill(async () => {
      const { db, executor } = sqlite();
      const store = new SqliteStore("t", executor);
      await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
      const records = new SaveClient(mapToBytes, BYTES_ENTITY, store);
      const options = (d: Interpreted): FtsSearchOptions => ({
        executor,
        textOf: d.textOf,
        timeOf: d.timeOf,
        scope: [CORPUS_ROOT, "mutable://app/accounts/"],
        table: tableFor(d.key),
        receive: "index",
        deadlineMs: 30_000,
        batch: 40,
        cost: null,
      });
      // A node already serving another app's index.
      const node = await declaredSearch(records, {
        declarations: [appB],
        decoders: {},
        cost: null,
        ledger: memoryLedger(),
        unnamed: "refuse",
        layer: (below, d) => {
          // The corpus declares a time, the app already served does not.
          provisionFtsSearch(executor, tableFor(d.key), {
            prefixes: [],
            times: d.timeOf !== null,
          });
          return ftsSearch(below, options(d));
        },
      });
      return {
        node,
        run: (d, budget) => (from) =>
          backfillFts(records, options(d), { from, budget }),
        close: () => db.close(),
      };
    }, { seed, orders: ["relevance", "recent"], chunk: 9, budget: 5 });
  }
});

// ── Elasticsearch, live: skipped unless B3ND_ES_URL is set ──────────

/**
 * A node beside the store, put in front of it as `OPERATING.md` mounts
 * one: the store first, then the index; searches to the index, the rest
 * to the store.
 */
function inFront(
  below: ProtocolInterfaceNode,
  search: ProtocolInterfaceNode,
): ProtocolInterfaceNode {
  return {
    async receive(outputs) {
      const kept = await below.receive(outputs);
      const indexed = await search.receive(
        outputs.filter((_, i) => kept[i].accepted),
      );
      if (!indexed.every((r) => r.accepted)) throw new Error("not indexed");
      return kept;
    },
    async read<T = unknown>(locators: string[]): Promise<Output<T>[]> {
      const asks = locators.filter(isSearch);
      const plain = locators.filter((l) => !isSearch(l));
      const found = asks.length ? await search.read<T>(asks) : [];
      const kept = plain.length ? await below.read<T>(plain) : [];
      let s = 0;
      let p = 0;
      return locators.map((l) => isSearch(l) ? found[s++] : kept[p++]);
    },
    observe: (locators, signal) => below.observe(locators, signal),
    status: () => below.status(),
  };
}

Deno.test({
  name:
    "declaredSearch (elasticsearch, live): declared while writes go on, refused while filling, conformant after",
  ignore: !ES_URL,
  async fn() {
    for (const seed of [1, 2]) {
      const seen = await conformsAfterLiveFill(async () => {
        const executor = fetchExecutor(ES_URL!);
        const run = crypto.randomUUID().slice(0, 8);
        const index = esIndexFor(run, CORPUS_KEY);
        await provisionElasticsearchSearch(executor, index);
        const records = await memoryNode();
        const options = (d: Interpreted) =>
          esOptions(executor, run, records, d);
        const node = await declaredSearch(records, {
          declarations: [],
          decoders: {},
          cost: null,
          ledger: memoryLedger(),
          unnamed: "refuse",
          layer: (below, d) => inFront(below, elasticsearchSearch(options(d))),
        });
        return {
          node,
          run: (d, budget) => (from) =>
            backfillElasticsearchSearch(records, options(d), {
              prefix: CORPUS_ROOT,
              from,
              budget,
            }),
          close: () => executor.deleteIndex(index),
        };
      }, { seed, orders: ["relevance", "recent"], chunk: 40, budget: 40 });
      console.log(`seed ${seed}: ${JSON.stringify(seen)}`);
    }
  },
});

// ── one read, one index failing ─────────────────────────────────────

/**
 * A node serving app-a from Elasticsearch, whose `_msearch` does what
 * `engine` says, and app-b by scanning. Its records are the notes.
 */
async function twoEngines(
  engine: "stall" | "fail",
  layerB?: (below: ProtocolInterfaceNode) => ProtocolInterfaceNode,
) {
  const records = await memoryNode();
  await records.receive(notes);
  const signals: (AbortSignal | undefined)[] = [];
  const executor: ElasticsearchSearchExecutor = {
    createIndex: () => Promise.resolve("created"),
    bulk: (_index, ops) => Promise.resolve(ops.map(() => ({ status: 200 }))),
    msearch(_index, _bodies, options) {
      signals.push(options?.signal);
      return engine === "stall"
        ? new Promise(() => {})
        : Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:9200"));
    },
  };
  const node = await declaredSearch(records, {
    declarations: [appA, appB],
    decoders: {},
    cost: null,
    ledger: memoryLedger(),
    unnamed: "refuse",
    layer: (below, d) =>
      d.key === "app-a.notes@1"
        ? inFront(
          below,
          elasticsearchSearch({
            executor,
            index: "app-a-notes",
            textOf: d.textOf,
            covers: d.covers,
            timeOf: d.timeOf ?? undefined,
            store: records,
            refresh: false,
            page: 256,
            deadlineMs: 150,
          }),
        )
        : layerB?.(below) ?? scanLayer(below, d),
  });
  // app-a names a time, so the mount asked its layer once whether it
  // answers x-order=recent: that one search is not what the tests count.
  signals.length = 0;
  return { node, signals };
}

const BOTH = [
  `${NOTES}{id}?search=dent&x-search.index=app-a.notes@1`,
  `${NOTES}{id}?search=dent&x-search.index=app-b.notes@1`,
  `${NOTES}1`,
  `${NOTES}{id}?search=tue&x-search.index=app-a.notes@1&limit=2`,
];

Deno.test("declaredSearch: one index's engine stalls; the other index and the plain read answer, and its searches are refused at the deadline", async () => {
  const { node, signals } = await twoEngines("stall");
  const began = performance.now();
  const answers = await node.read(BOTH);
  const took = performance.now() - began;
  assert(took >= 140 && took < 2_000, `answered after ${took} ms`);
  assertEquals(answers.map(([l]) => l), BOTH);
  for (const i of [0, 3]) {
    const refused = refusalIn(answers[i][1]);
    assertEquals(refused.code, "deadline");
    assertEquals(refused.waitingOn, "Elasticsearch (index app-a-notes)");
  }
  // app-b says "dent" in titles only: note 1.
  assertEquals(answers[1][1], [`${NOTES}1`]);
  assert(answers[2][1] instanceof Uint8Array);
  // One _msearch for app-a's two searches, aborted at the deadline.
  assertEquals(signals.length, 1);
  assert(signals[0]?.aborted);
});

Deno.test("declaredSearch: one index's engine fails; its searches are refused with code engine, the rest answer", async () => {
  const { node } = await twoEngines("fail");
  const answers = await node.read(BOTH);
  for (const i of [0, 3]) {
    const refused = refusalIn(answers[i][1]);
    assertEquals(refused.code, "engine");
    assert(refused.message.includes("ECONNREFUSED"), refused.message);
  }
  assertEquals(answers[1][1], [`${NOTES}1`]);
  assert(answers[2][1] instanceof Uint8Array);
});

Deno.test("declaredSearch: a layer that throws refuses its own searches; one that finds a locator wrong throws the read", async () => {
  // A layer of the operator's own that throws where it should refuse.
  const throwing = (error: Error) =>
  (
    below: ProtocolInterfaceNode,
  ): ProtocolInterfaceNode => ({
    receive: (outputs) => below.receive(outputs),
    read: <T = unknown>(locators: string[]) =>
      locators.some(isSearch) ? Promise.reject(error) : below.read<T>(locators),
    observe: (locators, signal) => below.observe(locators, signal),
    status: () => below.status(),
  });
  const failing = await twoEngines(
    "fail",
    throwing(new Error("the layer is down")),
  );
  const answers = await failing.node.read(BOTH);
  const refused = refusalIn(answers[1][1]);
  assertEquals(refused.code, "engine");
  assertEquals(refused.waitingOn, "the index layer");
  assert(refused.message.includes("the layer is down"), refused.message);
  assert(answers[2][1] instanceof Uint8Array);

  const strict = await twoEngines(
    "fail",
    throwing(new SearchError("this layer finds the locator wrong")),
  );
  await assertRejects(
    () => strict.node.read(BOTH),
    SearchError,
    "finds the locator wrong",
  );
});

Deno.test("declaredSearch: cost is told once per read, summed over the layers it asked; a layer that reports nothing leaves the rows unknown", async () => {
  const { db, executor } = sqlite();
  try {
    // An executor that counts, as a Durable Object's does.
    const counted: SqliteExecutor = {
      query(sql, args) {
        const result = executor.query(sql, args);
        return { ...result, rowsRead: result.rows.length, rowsWritten: 0 };
      },
      transaction: (fn) => executor.transaction(() => fn(counted)),
    };
    const store = new SqliteStore("t", counted);
    await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
    const records = new SaveClient(mapToBytes, BYTES_ENTITY, store);
    const told: [SearchCost, readonly string[]][] = [];
    const layered: SearchCost[] = [];
    const node = await declaredSearch(records, {
      declarations: [appA, appB],
      decoders: {},
      ledger: memoryLedger(),
      unnamed: "refuse",
      cost: (cost, locators) => told.push([cost, locators]),
      // app-a's index is FTS5 and counts its statements; app-b's is a scan,
      // which reports nothing.
      layer: (below, d, cost) => {
        if (d.key === "app-b.notes@1") return scanLayer(below, d);
        provisionFtsSearch(counted, tableFor(d.key), {
          prefixes: [],
          times: d.timeOf !== null,
        });
        return ftsSearch(below, {
          ...ftsOptions(counted, d),
          cost: (part, asked) => {
            layered.push(part);
            cost?.(part, asked);
          },
        });
      },
    });
    await node.receive(notes);
    // The mount asked app-a's layer once (it names a time). This node's
    // cost was not told of it: it was no read of this node's.
    assertEquals(told.length, 0);
    assertEquals(layered.length, 1);
    layered.length = 0;

    // One index, which counts: one report, holding its layer's.
    const a = [
      `${NOTES}{id}?search=dentist&x-search.index=app-a.notes@1`,
      `${NOTES}1`,
      `${NOTES}{id}?search=tuesday&format=records&limit=1&x-search.index=app-a.notes@1`,
      `${NOTES}{id}?search=dentist&x-search.index=app-c.notes@1`,
    ];
    const answers = await node.read(a);
    assertEquals(told.length, 1);
    const [cost, asked] = told[0];
    assert(asked === a, "the array the read was given, itself");
    assertEquals(layered.length, 1);
    assertEquals(cost.locators, 4);
    assertEquals(cost.searches, 3);
    assertEquals(cost.threw, false);
    assertEquals(cost.statements, layered[0].statements);
    assertEquals(cost.rowsDrained, layered[0].rowsDrained);
    assertEquals(cost.rowsRead, layered[0].rowsRead);
    assert(cost.rowsRead !== null && cost.rowsRead > 0);
    assertEquals(cost.recordsRead, 1);
    // The slots are this node's own: its refusal of an index not served
    // is among them, each search at its place in the read.
    assertEquals(cost.slots, [
      { at: 0, rowsAnswered: 2, refused: null },
      { at: 2, rowsAnswered: 1, refused: null },
      { at: 3, rowsAnswered: 0, refused: "unserved" },
    ]);
    assertEquals(cost.refusals, { unserved: 1 });
    assertEquals(cost.rowsAnswered, 3);
    assertEquals((answers[0][1] as unknown[]).length, 2);

    // Two indexes in one read: the one that counts is summed; the one
    // that reports nothing leaves rows read and written unknown.
    told.length = 0;
    layered.length = 0;
    await node.read([
      `${NOTES}{id}?search=dentist&x-search.index=app-a.notes@1`,
      `${NOTES}{id}?search=dentist&x-search.index=app-b.notes@1`,
    ]);
    assertEquals(told.length, 1);
    assertEquals(told[0][0].statements, layered[0].statements);
    assertEquals(told[0][0].rowsRead, null);
    assertEquals(told[0][0].rowsWritten, null);
    assertEquals(told[0][0].slots, [
      { at: 0, rowsAnswered: 2, refused: null },
      { at: 1, rowsAnswered: 1, refused: null },
    ]);

    // A read the caller got wrong is told too, as thrown.
    told.length = 0;
    await assertRejects(
      () => node.read([`${NOTES}{id}?search=dentist`]),
      SearchError,
    );
    assertEquals(told.length, 1);
    assertEquals(told[0][0].threw, true);
    assertEquals(told[0][0].slots, []);
  } finally {
    db.close();
  }
});

Deno.test("declaredSearch: cost is required, with no default", async () => {
  const records = await memoryNode();
  const options = {
    declarations: [],
    decoders: {},
    ledger: memoryLedger(),
    unnamed: "refuse" as const,
    layer: scanLayer,
  };
  await assertRejects(
    () =>
      declaredSearch(
        records,
        options as unknown as Parameters<typeof declaredSearch>[1],
      ),
    Error,
    "cost is required",
  );
  await declaredSearch(records, { ...options, cost: null });
});
