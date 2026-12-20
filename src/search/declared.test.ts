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
  type IndexDeclaration,
  type Interpreted,
  parseDeclaration,
} from "./declaration.ts";
import { declaredSearch, type Unnamed } from "./declared.ts";
import {
  backfillFts,
  ftsSearch,
  type FtsSearchOptions,
  provisionFtsSearch,
} from "./fts5.ts";
import {
  elasticsearchSearch,
  provisionElasticsearchSearch,
} from "./elasticsearch.ts";
import { isSearch } from "./locator.ts";
import { searchable } from "./scan.ts";
import { fetchExecutor } from "../../tests/helpers/elasticsearch-search-executor.ts";
import { jsonText, SearchError } from "./text.ts";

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

const scanLayer = (below: ProtocolInterfaceNode, d: Interpreted) =>
  searchable(below, { textOf: d.textOf, ordered: true });

function ftsOptions(
  executor: SqliteExecutor,
  d: Interpreted,
): FtsSearchOptions {
  return {
    executor,
    textOf: d.textOf,
    scope: ["mutable://app/accounts/{account}/notes/"],
    table: tableFor(d.key),
  };
}

/** Each way of answering, set up with the declarations it serves. */
const WAYS: {
  name: string;
  make(
    declarations: IndexDeclaration[],
    unnamed: Unnamed,
  ): Promise<{ node: ProtocolInterfaceNode; close(): void }>;
}[] = [
  {
    name: "scan",
    async make(declarations, unnamed) {
      const node = declaredSearch(await memoryNode(), {
        declarations,
        decoders: {},
        unnamed,
        layer: scanLayer,
      });
      return { node, close: () => {} };
    },
  },
  {
    name: "fts5",
    async make(declarations, unnamed) {
      const { db, executor } = sqlite();
      const store = new SqliteStore("t", executor);
      await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
      const records = new SaveClient(mapToBytes, BYTES_ENTITY, store);
      const node = declaredSearch(records, {
        declarations,
        decoders: {},
        unnamed,
        layer: (below, d) => {
          provisionFtsSearch(executor, tableFor(d.key), { prefixes: [] });
          return ftsSearch(below, ftsOptions(executor, d));
        },
      });
      return { node, close: () => db.close() };
    },
  },
];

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
      for (
        const index of ["app-c.notes@1", "app-a.notes@2", "app-a.notes@01"]
      ) {
        await assertRejects(
          () => uris(node, `${NOTES}{id}?search=dent&x-search.index=${index}`),
          SearchError,
          index === "app-a.notes@01" ? "name@version" : "does not serve",
        );
      }
      const error = await assertRejects(
        () =>
          uris(node, `${NOTES}{id}?search=dent&x-search.index=app-a.notes@2`),
        SearchError,
      );
      // It says what it does serve.
      assert(error.message.includes("app-a.notes@1, app-b.notes@1"));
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
  const node = declaredSearch(await memoryNode(), {
    declarations: [appA],
    decoders: {},
    unnamed: "refuse",
    layer: (below, d) =>
      searchable(below, {
        textOf: d.textOf,
        timeOf: d.timeOf ?? undefined,
        ordered: true,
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

Deno.test("declaredSearch: unnamed pass sends a bare search to the node behind", async () => {
  // Behind it, an older node that searches under its own text.
  const older = searchable(await memoryNode(), { textOf: jsonText });
  const node = declaredSearch(older, {
    declarations: [appB],
    decoders: {},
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
  provisionFtsSearch(executor, "plain", { prefixes: [] });
  const nodes: ProtocolInterfaceNode[] = [
    searchable(inner, { textOf: jsonText }),
    ftsSearch(inner, {
      executor,
      textOf: jsonText,
      scope: [NOTES],
      table: "plain",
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
  const base = { decoders: {}, layer: scanLayer };
  let error: unknown;
  try {
    declaredSearch(records, {
      ...base,
      declarations: [appA, { ...appA }],
      unnamed: "refuse",
    });
  } catch (e) {
    error = e;
  }
  assert(String(error).includes("declared twice"));
  error = undefined;
  try {
    declaredSearch(records, {
      ...base,
      declarations: [appA],
      unnamed: { as: "app-b.notes@1" },
    });
  } catch (e) {
    error = e;
  }
  assert(String(error).includes("not served"));
});

Deno.test("declaredSearch (fts5): a new version is filled beside the old and served with it", async () => {
  const { db, executor } = sqlite();
  try {
    const store = new SqliteStore("t", executor);
    await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
    const records = new SaveClient(mapToBytes, BYTES_ENTITY, store);
    const layer = (below: ProtocolInterfaceNode, d: Interpreted) => {
      provisionFtsSearch(executor, tableFor(d.key), { prefixes: [] });
      return ftsSearch(below, ftsOptions(executor, d));
    };

    // Version 1 is served while the notes are written.
    const v1 = declaredSearch(records, {
      declarations: [appA],
      decoders: {},
      unnamed: "refuse",
      layer,
    });
    await v1.receive([
      ...notes,
      [`${NOTES}4`, json({ title: "Trip", body: "", tags: ["travel"] })],
    ]);

    // app-a declares version 2, which reads tags too. The operator mounts
    // both, and fills version 2's index from what the store holds.
    const appA2: IndexDeclaration = {
      ...appA,
      version: 2,
      text: ["/title", "/body", "/tags"],
    };
    let below: Interpreted | null = null;
    const both = declaredSearch(records, {
      declarations: [appA, appA2],
      decoders: {},
      unnamed: "refuse",
      layer: (inner, d) => {
        if (d.key === "app-a.notes@2") below = d;
        return layer(inner, d);
      },
    });
    let mark: string | null = null;
    do {
      ({ mark } = await backfillFts(records, ftsOptions(executor, below!), {
        from: mark ?? undefined,
        budget: 2,
      }));
    } while (mark !== null);

    const ask = (index: string) =>
      uris(both, `${NOTES}{id}?search=travel&x-search.index=${index}`);
    assertEquals(await ask("app-a.notes@1"), []);
    assertEquals(await ask("app-a.notes@2"), [`${NOTES}4`]);

    // New writes reach both.
    await both.receive([
      [`${NOTES}5`, json({ title: "Travel plans", body: "", tags: [] })],
    ]);
    assertEquals(await ask("app-a.notes@1"), [`${NOTES}5`]);
    assertEquals(await ask("app-a.notes@2"), [`${NOTES}4`, `${NOTES}5`]);

    // Version 1 retired: a reader still asking for it is refused.
    const after = declaredSearch(records, {
      declarations: [appA2],
      decoders: {},
      unnamed: "refuse",
      layer,
    });
    await assertRejects(
      () =>
        uris(after, `${NOTES}{id}?search=travel&x-search.index=app-a.notes@1`),
      SearchError,
      "it serves app-a.notes@2",
    );
  } finally {
    db.close();
  }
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
  const node = declaredSearch(records, {
    declarations: [parseDeclaration(stored)],
    decoders: {},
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

// ── Elasticsearch, live: skipped unless B3ND_ES_URL is set ──────────

const ES_URL = Deno.env.get("B3ND_ES_URL");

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
    "declaredSearch (elasticsearch, live): two declarations, two indexes, two answers",
  ignore: !ES_URL,
  async fn() {
    const executor = fetchExecutor(ES_URL!);
    const run = crypto.randomUUID().slice(0, 8);
    const made: string[] = [];
    try {
      const node = declaredSearch(await memoryNode(), {
        declarations: [appA, appB],
        decoders: {},
        unnamed: "refuse",
        layer: (below, d) => {
          const index = `declare-${run}-${
            tableFor(d.key).replaceAll("_", "-")
          }`;
          made.push(index);
          return inFront(
            below,
            elasticsearchSearch({
              executor,
              index,
              textOf: d.textOf,
              store: below,
              refresh: "wait_for",
            }),
          );
        },
      });
      for (const index of made) {
        await provisionElasticsearchSearch(executor, index);
      }
      await node.receive(notes);
      const ask = (index: string) =>
        uris(node, `${NOTES}{id}?search=dentist&x-search.index=${index}`);
      assertEquals(await ask("app-a.notes@1"), [`${NOTES}1`, `${NOTES}2`]);
      assertEquals(await ask("app-b.notes@1"), [`${NOTES}1`]);
      await assertRejects(
        () => ask("app-a.notes@2"),
        SearchError,
        "does not serve",
      );
    } finally {
      for (const index of made) await executor.deleteIndex(index);
    }
  },
});
