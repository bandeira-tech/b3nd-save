import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { isSearchRefusal } from "./refusal.ts";
import { type BindValue, Database } from "@db/sqlite";
import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../clients/mod.ts";
import { BYTES_ENTITY } from "../entity.ts";
import { MemoryStore } from "../memory/mod.ts";
import { SqliteStore } from "../sqlite/store.ts";
import type { SqliteExecutor, SqliteExecutorResult } from "../sqlite/mod.ts";
import { nodeKeys, type OrderedKeys } from "../template/seek.ts";
import { searchConformance } from "./conformance.ts";
import { postingSearch } from "./posting-search.ts";
import {
  backfillPostings,
  compileLayout,
  indexing,
  indexRecord,
  type PostingLayout,
} from "./postings.ts";
import { jsonText, SearchError, type TextOf } from "./text.ts";

const encoder = new TextEncoder();
const json = (value: unknown) => encoder.encode(JSON.stringify(value));

/** What every read through the inner node cost. */
interface Meter {
  /** Keys answered to listing locators. */
  keys: number;
  /** Point reads (leaves, records). */
  points: number;
  /** Listing locators sent, as sent. */
  listings: string[];
  /** Calls to the inner node's read. */
  calls: number;
}

function metered(inner: ProtocolInterfaceNode, meter: Meter) {
  const node: ProtocolInterfaceNode = {
    receive: (outputs) => inner.receive(outputs),
    async read<T = unknown>(locators: string[]) {
      meter.calls++;
      const out = await inner.read<T>(locators);
      for (const [locator, answer] of out) {
        if (locator.includes("?")) {
          meter.listings.push(locator);
          if (Array.isArray(answer)) {
            meter.keys += answer.filter((k) => typeof k === "string").length;
          }
        } else meter.points++;
      }
      return out;
    },
    observe: (locators, signal) => inner.observe(locators, signal),
    status: () => inner.status(),
  };
  return node;
}

const meter = (): Meter => ({ keys: 0, points: 0, listings: [], calls: 0 });

async function memoryNode(): Promise<ProtocolInterfaceNode> {
  const store = new MemoryStore();
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  return new SaveClient(mapToBytes, BYTES_ENTITY, store);
}

/** A SQLite node, and the rows its statements answered. */
export async function sqliteNode(): Promise<
  { node: ProtocolInterfaceNode; rows: { n: number }; close: () => void }
> {
  const db = new Database(":memory:");
  const rows = { n: 0 };
  const executor: SqliteExecutor = {
    query(sql: string, args?: unknown[]): SqliteExecutorResult {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) {
        const got = stmt.all(...((args ?? []) as BindValue[])) as Record<
          string,
          unknown
        >[];
        rows.n += got.length;
        return { rows: got, rowCount: got.length };
      }
      stmt.run(...((args ?? []) as BindValue[]));
      return { rows: [], rowCount: db.changes };
    },
    transaction: (fn) => {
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
  const store = new SqliteStore("t", executor);
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  return {
    node: new SaveClient(mapToBytes, BYTES_ENTITY, store),
    rows,
    close: () => db.close(),
  };
}

/** Records as the corpus writes them: JSON payloads, as bytes. */
const asBytes = (outputs: Output[]): Output[] =>
  outputs.map((
    [uri, payload],
  ) => [uri, payload === null ? null : json(payload)]);

function subject(
  inner: ProtocolInterfaceNode,
  layout: PostingLayout,
  textOf: TextOf,
  keys: (node: ProtocolInterfaceNode) => OrderedKeys,
) {
  const writer = indexing(inner, { ...layout, textOf });
  const reader = postingSearch(inner, { ...layout, keys, page: 256 });
  return {
    writer,
    reader,
    write: async (outputs: Output[]) => {
      const results = await writer.receive(asBytes(outputs));
      const refused = results.find((r) => !r.accepted);
      if (refused) throw new Error(refused.error);
    },
    read: (locators: string[]) => reader.read(locators),
  };
}

// One index per org, beside the orgs: the check also asks glob listings
// of a whole org, which an index inside the org would be listed by.
const BY_ORG: PostingLayout = {
  scope: "mutable://app/orgs/{org}/",
  root: "mutable://app/search/{org}/notes",
  heads: [1, 2, 3],
  words: true,
};

// One index per account, inside the account, beside its notes.
const BY_ACCOUNT: PostingLayout = {
  scope: "mutable://app/orgs/{org}/{account}/notes/",
  root: "mutable://app/orgs/{org}/{account}/.search/notes",
  heads: [1, 2, 4],
  words: false,
};

Deno.test("postings - conformance on a memory node", async () => {
  for (const seed of [1, 2, 3, 4]) {
    const { found } = await searchConformance(async (textOf) => {
      const s = subject(await memoryNode(), BY_ORG, textOf, nodeKeys);
      return { write: s.write, read: s.read };
    }, { seed, globs: true });
    assert(found > 0);
  }
});

Deno.test("postings - conformance on SQLite, read by seeking", async () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    for (const layout of [BY_ORG, BY_ACCOUNT]) {
      const { node, close } = await sqliteNode();
      try {
        const { found } = await searchConformance(async (textOf) => {
          const s = subject(node, layout, textOf, nodeKeys);
          return { write: s.write, read: s.read };
        }, { seed, globs: layout === BY_ORG });
        assert(found > 0);
      } finally {
        close();
      }
    }
  }
});

Deno.test("postings - conformance with no heads, one, and many", async () => {
  for (
    const [heads, words] of [
      [[], false],
      [[], true],
      [[1], false],
      [[1], true],
      [[3], true],
      [[1, 2, 3, 5, 8, 13], false],
    ] as [number[], boolean][]
  ) {
    const { node, close } = await sqliteNode();
    try {
      await searchConformance(async (textOf) => {
        const layout = { ...BY_ORG, heads: [...heads], words };
        const s = subject(node, layout, textOf, nodeKeys);
        return { write: s.write, read: s.read };
      }, { seed: 7, globs: true });
    } finally {
      close();
    }
  }
});

const NOTES = "mutable://app/orgs/acme/u7/notes/";
const SEARCH = `${NOTES}{id}?search=`;

async function small(layout: PostingLayout = BY_ACCOUNT, m?: Meter) {
  const { node, close, rows } = await sqliteNode();
  const inner = m ? metered(node, m) : node;
  const s = subject(inner, layout, jsonText, nodeKeys);
  const find = async (words: string, extra = "") => {
    const [[, answer]] = await s.read([
      SEARCH + encodeURIComponent(words) + extra,
    ]);
    return answer as unknown[];
  };
  return { ...s, find, close, rows, node };
}

Deno.test("postings - a term finds every word it starts, and only those", async () => {
  const t = await small();
  try {
    await t.write([
      [`${NOTES}1`, { title: "dentist" }],
      [`${NOTES}2`, { title: "dente" }],
      [`${NOTES}3`, { title: "dental" }],
      [`${NOTES}4`, { title: "den of thieves" }],
      [`${NOTES}5`, { title: "Denim" }],
      [`${NOTES}6`, { title: "a tooth" }],
    ]);
    assertEquals((await t.find("den")).length, 5);
    assertEquals(await t.find("dent"), [
      `${NOTES}1`,
      `${NOTES}2`,
      `${NOTES}3`,
    ]);
    // Longer than every head: read from the 4-letter list and checked.
    assertEquals(await t.find("dentis"), [`${NOTES}1`]);
    assertEquals(await t.find("dentistry"), []);
    assertEquals(await t.find("d"), await t.find("den"));
    assertEquals(await t.find("DÉN T"), [`${NOTES}4`]);
    assertEquals(await t.find("tist"), []);
  } finally {
    t.close();
  }
});

Deno.test("postings - a row the postings name and the node no longer holds is skipped, and the page still fills", async () => {
  const t = await small();
  const pages = async (first: string) => {
    const out: string[][] = [];
    for (let at: string | null = first; at !== null;) {
      const [[, answer]] = await t.read([at]);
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
    const uris = [1, 2, 3, 4, 5, 6].map((i) => `${NOTES}${i}`);
    await t.write(uris.map((uri) => [uri, { title: "Ana dentist" }]));
    // Deletes made past `indexing`: the postings still name 3 and 4.
    await t.node.receive([[uris[2], null], [uris[3], null]]);
    assertEquals(
      await pages(`${SEARCH}dent&format=records&limit=2`),
      [[uris[0], uris[1]], [uris[4], uris[5]]],
    );
    // URIs only: the postings alone answer, and still name them.
    assertEquals(await t.find("dent"), uris);
  } finally {
    t.close();
  }
});

Deno.test("postings - what a record no longer says stops finding it", async () => {
  const t = await small();
  try {
    await t.write([[`${NOTES}1`, { title: "Ana dentist Tuesday" }]]);
    assertEquals(await t.find("dent tue"), [`${NOTES}1`]);
    await t.write([[`${NOTES}1`, { title: "Bob receipt" }]]);
    assertEquals(await t.find("dent"), []);
    assertEquals(await t.find("tue"), []);
    assertEquals(await t.find("rec bo"), [`${NOTES}1`]);
    // Text that is empty, as most of an app's records are, finds nothing.
    await t.write([[`${NOTES}1`, { title: "" }]]);
    assertEquals(await t.find("bob"), []);
    await t.write([[`${NOTES}1`, { title: "bob again" }]]);
    assertEquals(await t.find("bob"), [`${NOTES}1`]);
    await t.write([[`${NOTES}1`, null]]);
    assertEquals(await t.find("bob"), []);
  } finally {
    t.close();
  }
});

Deno.test("indexRecord - postings, the leaf, and what compaction would remove", () => {
  const c = compileLayout(BY_ACCOUNT);
  const root = "mutable://app/orgs/acme/u7/.search/notes";
  const first = indexRecord(c, `${NOTES}7`, "Ana dentist");
  // "ana" is shorter than 4, so it has no 4-letter head.
  assertEquals(first.outputs.map(([uri]) => uri).sort(), [
    `${root}/_/7`,
    `${root}/a/7`,
    `${root}/an/7`,
    `${root}/d/7`,
    `${root}/de/7`,
    `${root}/dent/7`,
  ]);
  assertEquals(first.stale, []);
  // Knowing the words it had, only new heads are written.
  const again = indexRecord(c, `${NOTES}7`, "Ana dental", {
    words: ["ana", "dentist"],
  });
  assertEquals(again.outputs.map(([uri]) => uri), [`${root}/_/7`]);
  const third = indexRecord(c, `${NOTES}7`, "Bob", { words: ["ana"] });
  assertEquals(third.stale.sort(), [`${root}/a/7`, `${root}/an/7`]);
  // No words: no postings, the leaf taken away.
  assertEquals(indexRecord(c, `${NOTES}7`, "", { words: ["bob"] }).outputs, [
    [`${root}/_/7`, null],
  ]);
  assertEquals(indexRecord(c, `${NOTES}7`, null, null).outputs, []);
  assertThrows(
    () => indexRecord(c, "mutable://app/other/1", "x"),
    SearchError,
  );
});

// A keyed hash, for the test: an HMAC from a library would do the same.
function keyed(key: string) {
  return (token: string) => {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (const ch of key + "\u0000" + token) {
      const c = ch.codePointAt(0)!;
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
    }
    return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
  };
}

Deno.test("postings - blinded: found by the key holder, unreadable by the node", async () => {
  const blind = keyed("client secret");
  const layout = { ...BY_ACCOUNT, blind };
  const t = await small(layout);
  try {
    await t.write([
      [`${NOTES}1`, { title: "Ana dentist Tuesday" }],
      [`${NOTES}2`, { title: "dental receipt" }],
      [`${NOTES}3`, { title: "café" }],
    ]);
    assertEquals(await t.find("dent"), [`${NOTES}1`, `${NOTES}2`]);
    assertEquals(await t.find("dentis tue"), [`${NOTES}1`]);
    assertEquals(await t.find("CAFE"), [`${NOTES}3`]);
    await t.write([[`${NOTES}1`, { title: "Bob" }]]);
    assertEquals(await t.find("dent"), [`${NOTES}2`]);

    // What the node holds says no word.
    const [[, keys]] = await t.node.read<string[]>([
      "mutable://app/orgs/acme/u7/.search/**?fn=find&format=full",
    ]);
    const held = JSON.stringify(keys);
    for (const word of ["dent", "ana", "tue", "bob", "cafe", "receipt"]) {
      assert(!held.includes(`"${word}`), `${word} is readable`);
      assert(!held.includes(`/${word}/`), `${word} is readable`);
    }
    // Another key, or none, finds nothing.
    const other = postingSearch(t.node, {
      ...layout,
      blind: keyed("guess"),
      keys: nodeKeys,
      page: 256,
    });
    const [[, none]] = await other.read([SEARCH + "dent"]);
    assertEquals(none, []);
    const clear = postingSearch(t.node, {
      ...BY_ACCOUNT,
      keys: nodeKeys,
      page: 256,
    });
    const [[, nothing]] = await clear.read([SEARCH + "dent"]);
    assertEquals(nothing, []);
    // A leaf of the other kind is refused, not read as no words.
    const c = compileLayout(BY_ACCOUNT);
    assertThrows(
      () => indexRecord(c, `${NOTES}2`, "x", { heads: [], prefixes: [] }),
      SearchError,
      "blinded leaf",
    );
  } finally {
    t.close();
  }
});

Deno.test("postings - an index under the records it indexes is refused", () => {
  for (
    const root of [
      "mutable://app/orgs/{org}/{account}/notes/.search",
      "mutable://app/orgs/{org}/{account}/notes",
      "mutable://app/orgs/{org}/{account}",
      "mutable://app/{org}/{account}/x",
    ]
  ) {
    assertThrows(
      () => compileLayout({ ...BY_ACCOUNT, root }),
      SearchError,
      "outside",
    );
  }
  assertThrows(() => compileLayout({ ...BY_ACCOUNT, heads: [0, 3] }));
  assertThrows(() => compileLayout({ ...BY_ACCOUNT, heads: [1, 1] }));
  assertThrows(() =>
    compileLayout({ ...BY_ACCOUNT, scope: "mutable://{app}/notes/" })
  );
  assertThrows(() =>
    compileLayout({
      ...BY_ACCOUNT,
      scope: "{org}/{account}/notes/",
      root: "{org}/{account}/.search/notes",
    })
  );
  assertThrows(() =>
    compileLayout({ ...BY_ACCOUNT, scope: "mutable://app/orgs/x{org}/" })
  );
});

Deno.test("postings - a search it does not cover, and other locators, pass through", async () => {
  const t = await small();
  try {
    await t.write([[`${NOTES}1`, { title: "Ana" }]]);
    const [[, record]] = await t.read([`${NOTES}1`]);
    assert(record instanceof Uint8Array);
    // A glob over the account names records outside `notes/`: refused by
    // the store, not answered in part.
    await assertRejects(
      () => t.read(["mutable://app/orgs/acme/u7/**?fn=find&search=ana"]),
      Error,
      "Unknown read param: search",
    );
    await assertRejects(() => t.read([SEARCH]), SearchError);
  } finally {
    t.close();
  }
});

Deno.test("postings - a record written twice in one batch is its last write", async () => {
  const t = await small();
  try {
    const results = await t.writer.receive(asBytes([
      [`${NOTES}1`, { title: "Ana" }],
      [`${NOTES}2`, { title: "Ana" }],
      [`${NOTES}1`, null],
      [`${NOTES}3`, { title: "Ana" }],
      [`${NOTES}3`, { title: "Bob" }],
    ]));
    assertEquals(results.map((r) => r.accepted), [
      false,
      true,
      false,
      true,
      true,
    ]);
    assertEquals(await t.find("ana"), [`${NOTES}2`]);
    assertEquals(await t.find("bob"), [`${NOTES}3`]);
  } finally {
    t.close();
  }
});

Deno.test("postings - reads are bounded by what is found, inside the locator's walls", async () => {
  const m = meter();
  const t = await small(BY_ACCOUNT, m);
  try {
    const records: Output[] = [];
    for (let i = 0; i < 2000; i++) {
      const id = String(i).padStart(4, "0");
      const words = [`common`, `w${i % 10}`, i % 500 === 0 ? "rare" : "x"];
      records.push([`${NOTES}${id}`, { title: words.join(" ") }]);
    }
    // Other accounts, which no search below may read.
    for (let i = 0; i < 200; i++) {
      records.push([`mutable://app/orgs/acme/bob/notes/${i}`, {
        title: "common rare",
      }]);
    }
    await t.write(records);

    const cost = async (words: string, extra = "") => {
      Object.assign(m, meter());
      const answer = await t.find(words, extra);
      for (const listing of m.listings) {
        assert(
          listing.startsWith("mutable://app/orgs/acme/u7/"),
          `read outside the walls: ${listing}`,
        );
      }
      return { answer, keys: m.keys, points: m.points, calls: m.calls };
    };

    const dense = await cost("common", "&limit=20");
    assertEquals(dense.answer.length, 21);
    assert(dense.keys <= 2 * 21 + 8, `dense read ${dense.keys} keys`);
    assert(dense.points <= 21, `dense read ${dense.points} leaves`);

    const rare = await cost("rare");
    assertEquals(rare.answer.length, 4);
    assert(rare.keys <= 8 && rare.points === 4, JSON.stringify(rare));

    // Two dense terms, few in common: about one key per list per match.
    const both = await cost("common rare");
    assertEquals(both.answer.length, 4);
    assert(both.keys <= 20, `both read ${both.keys} keys`);

    const none = await cost("zebra");
    assertEquals(none.answer, []);
    assertEquals(none.keys + none.points, 0);

    // A longer term than every head reads its head's list, then leaves.
    const long = await cost("commons");
    assertEquals(long.answer, []);
    assert(long.points <= 2000);

    // With whole-word lists, a term that starts no word costs one key.
    const words = subject(
      metered(t.node, m),
      { ...BY_ACCOUNT, words: true },
      jsonText,
      nodeKeys,
    );
    await words.write([[`${NOTES}9999`, { title: "common" }]]);
    Object.assign(m, meter());
    const [[, typo]] = await words.read([SEARCH + "commonz"]);
    assertEquals(typo, []);
    assertEquals(m.keys + m.points, 0);
  } finally {
    t.close();
  }
});

Deno.test("postings - a scope with no scheme, routed by its first segment", async () => {
  const layout: PostingLayout = {
    scope: "orgs/{org}/{account}/notes/",
    root: "orgs/{org}/{account}/.search/notes",
    heads: [1, 2, 3],
    words: true,
  };
  for (const make of [memoryNode, async () => (await sqliteNode()).node]) {
    const s = subject(await make(), layout, jsonText, nodeKeys);
    await s.write([
      ["orgs/acme/u1/notes/1", { title: "Ana dentist" }],
      ["orgs/acme/u2/notes/1", { title: "dental" }],
      ["orgs/beta/u1/notes/1", { title: "dentist" }],
      ["orgs/acme/u1/other/1", { title: "dentist" }],
    ]);
    const [[, one], [, many], [, glob]] = await s.read([
      "orgs/acme/u1/notes/{id}?search=dent",
      "orgs/{org}/{account}/notes/{id}?search=dent&limit=2",
      "orgs/acme/u1/notes/**?fn=find&format=uris&search=ana",
    ]);
    assertEquals(one, ["orgs/acme/u1/notes/1"]);
    assertEquals(many, [
      "orgs/acme/u1/notes/1",
      "orgs/acme/u2/notes/1",
      [
        "orgs/{org}/{account}/notes/{id}?search=dent&limit=2&cursor=orgs%2Facme%2Fu2%2Fnotes%2F1",
        { next: "orgs/acme/u2/notes/1" },
      ],
    ]);
    assertEquals(glob, ["orgs/acme/u1/notes/1"]);
  }
});

Deno.test("postings - postingSearch takes page, with no default", async () => {
  const inner = await memoryNode();
  for (const page of [undefined, 0, -1, 1.5, NaN, Infinity, "256"]) {
    assertThrows(
      () =>
        postingSearch(
          inner,
          { ...BY_ACCOUNT, keys: nodeKeys, page } as unknown as Parameters<
            typeof postingSearch
          >[1],
        ),
      Error,
      "postingSearch: page is required",
      String(page),
    );
  }
  postingSearch(inner, { ...BY_ACCOUNT, keys: nodeKeys, page: 1 });
});

Deno.test("postings - backfillPostings indexes what was written past it, and takes out the deleted", async () => {
  const store = await memoryNode();
  const textOf = jsonText;
  const layout = BY_ACCOUNT;
  const writer = indexing(store, { ...layout, textOf });
  const reader = postingSearch(store, { ...layout, keys: nodeKeys, page: 256 });
  const notes = "mutable://app/orgs/acme/u1/notes/";
  const find = async (words: string) => {
    const [[, uris]] = await reader.read([
      `${notes}{id}?search=${encodeURIComponent(words)}`,
    ]);
    return uris;
  };
  // Indexed as written, then deleted past the index; and written past it.
  await writer.receive([[`${notes}1`, json({ t: "dentist friday" })]]);
  await store.receive([[`${notes}1`, null]]);
  await store.receive([
    [`${notes}2`, json({ t: "dentist monday" })],
    [`${notes}3`, json({ t: "cafe" })],
  ]);
  assertEquals(await find("dent"), [`${notes}1`]);

  let mark: string | null = null;
  let runs = 0;
  let removed = 0;
  do {
    const out = await backfillPostings(store, { ...layout, textOf }, {
      prefix: notes,
      from: mark ?? undefined,
      budget: 1,
    });
    mark = out.mark;
    removed += out.removed;
    runs++;
  } while (mark !== null);
  assert(runs >= 2, `ran ${runs} times`);
  assertEquals(removed, 1);
  assertEquals(await find("dent"), [`${notes}2`]);
  assertEquals(await find("caf"), [`${notes}3`]);

  // In step: a rerun writes nothing.
  let writes = 0;
  const counting: ProtocolInterfaceNode = {
    ...store,
    read: (l) => store.read(l),
    observe: (l, s) => store.observe(l, s),
    status: () => store.status(),
    receive: (outputs) => {
      writes += outputs.length;
      return store.receive(outputs);
    },
  };
  const again = await backfillPostings(counting, { ...layout, textOf }, {
    prefix: notes,
  });
  assertEquals([again.mark, again.records, again.removed, writes], [
    null,
    2,
    0,
    0,
  ]);
});

Deno.test("postings - backfillPostings refuses a prefix wider than one index", async () => {
  const store = await memoryNode();
  await assertRejects(
    () =>
      backfillPostings(store, { ...BY_ACCOUNT, textOf: jsonText }, {
        prefix: "mutable://app/orgs/acme/",
      }),
    Error,
    "does not lie inside one index",
  );
});

Deno.test("postings - the node behind failing the searches' read refuses each search in its slot; a plain read beside them answers", async () => {
  const t = await small();
  try {
    await t.write([[`${NOTES}1`, { title: "Ana dentist" }]]);
    // The node behind fails every read of the index. The searches of a
    // read go to it together, as one read, so they fail together.
    const read = t.node.read.bind(t.node);
    t.node.read = (locators) =>
      locators.some((l) => l.includes("/.search/"))
        ? Promise.reject(new Error("connection reset"))
        : read(locators);
    const answers = await t.read([
      `${SEARCH}dent`,
      `${SEARCH}ana&limit=1`,
      `${NOTES}1`,
    ]);
    for (const [, payload] of answers.slice(0, 2)) {
      assert(isSearchRefusal(payload), JSON.stringify(payload));
      assertEquals(payload.refused.code, "store");
      assert(payload.refused.message.includes("connection reset"));
    }
    assert(answers[2][1] instanceof Uint8Array);
  } finally {
    t.close();
  }
});
