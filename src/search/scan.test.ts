/// <reference lib="deno.ns" />
/**
 * `searchable(node, { textOf: jsonText, page: 256 })`: `?search=` answered by scanning, over the memory
 * store and the SQLite store, through the four operations and nothing else.
 */

import { isSearchRefusal } from "./refusal.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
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
import { searchConformance, type SearchSubject } from "./conformance.ts";
import { searchable, type SearchableOptions } from "./scan.ts";
import { jsonText, type TextOf } from "./text.ts";

const encoder = new TextEncoder();

/** What the wire carries: a payload as JSON bytes, or null to delete. */
const asBytes = (outputs: Output[]): Output[] =>
  outputs.map(([uri, payload]) => [
    uri,
    payload === null ? null : encoder.encode(JSON.stringify(payload)),
  ]);

/** Rows the database handed back, and statements it ran. */
interface Meter {
  rows: number;
  statements: number;
}

function sqliteNode(meter: Meter = { rows: 0, statements: 0 }) {
  const db = new Database(":memory:");
  const executor: SqliteExecutor = {
    query(sql, args) {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) {
        const rows = stmt.all(...((args ?? []) as BindValue[])) as Record<
          string,
          unknown
        >[];
        meter.rows += rows.length;
        meter.statements++;
        return { rows, rowCount: rows.length };
      }
      stmt.run(...((args ?? []) as BindValue[]));
      return { rows: [], rowCount: db.changes };
    },
    transaction: (fn) => fn(executor),
  };
  const store = new SqliteStore("t", executor);
  return {
    store,
    node: new SaveClient(mapToBytes, BYTES_ENTITY, store),
    close: () => db.close(),
  };
}

async function memoryNode() {
  const store = new MemoryStore();
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  return new SaveClient(mapToBytes, BYTES_ENTITY, store);
}

function subject(
  inner: ProtocolInterfaceNode,
  textOf: TextOf,
  options: Partial<Omit<SearchableOptions, "textOf">> = {},
): SearchSubject {
  const node = searchable(inner, { page: 256, ...options, textOf });
  return {
    write: async (outputs) => {
      const results = await node.receive(asBytes(outputs));
      if (!results.every((r) => r.accepted)) throw new Error("not accepted");
    },
    read: (locators) => node.read(locators),
  };
}

const SEEDS = [1, 2, 3, 4, 5];

Deno.test("searchable: the check passes over the memory store", async () => {
  for (const seed of SEEDS) {
    const { found } = await searchConformance(
      async (textOf, timeOf) => subject(await memoryNode(), textOf, { timeOf }),
      { seed, globs: true, orders: ["relevance", "recent"] },
    );
    assert(found > 0, `seed ${seed} found nothing`);
  }
});

Deno.test("searchable: the check passes over the SQLite store, in URI order", async () => {
  for (const seed of SEEDS) {
    const { store, node, close } = sqliteNode();
    try {
      await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
      // A small page, so that most searches turn several pages.
      const { found } = await searchConformance(
        (textOf, timeOf) =>
          Promise.resolve(
            subject(node, textOf, { ordered: true, page: 7, timeOf }),
          ),
        { seed, globs: true, orders: ["relevance", "recent"] },
      );
      assert(found > 0, `seed ${seed} found nothing`);
    } finally {
      close();
    }
  }
});

Deno.test("searchable: the check passes over the SQLite store, in any order", async () => {
  for (const seed of SEEDS.slice(0, 2)) {
    const { store, node, close } = sqliteNode();
    try {
      await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
      await searchConformance(
        (textOf, timeOf) =>
          Promise.resolve(subject(node, textOf, { page: 5, timeOf })),
        { seed, globs: true, orders: ["relevance", "recent"] },
      );
    } finally {
      close();
    }
  }
});

/** A node that answers every listing with its first two rows swapped. */
function swapping(inner: ProtocolInterfaceNode): ProtocolInterfaceNode {
  return {
    ...inner,
    receive: (outputs) => inner.receive(outputs),
    read: async <T = unknown>(locators: string[]) => {
      const answers = await inner.read<T>(locators);
      return answers.map(([locator, answer]): Output<T> => {
        if (!Array.isArray(answer) || answer.length < 3) {
          return [locator, answer];
        }
        const rows = [...answer];
        [rows[0], rows[1]] = [rows[1], rows[0]];
        return [locator, rows as T];
      });
    },
  };
}

Deno.test("searchable: a node that does not list in code-point order is refused, not trusted", async () => {
  const node = searchable(swapping(await memoryNode()), {
    ordered: true,
    textOf: jsonText,
    page: 256,
  });
  await node.receive(asBytes([
    ["mutable://m/u1/a", { t: "ana" }],
    ["mutable://m/u2/a", { t: "ana" }],
    ["mutable://m/u3/a", { t: "ana" }],
  ]));
  await assertRejects(
    () => node.read(["mutable://m/**?fn=find&search=ana"]),
    Error,
    "not code-point order",
  );
});

Deno.test("searchable: the memory store lists in code-point order, so it may be trusted", async () => {
  // "u_9" sorts after "u1" by code point and before it by locale.
  for (const seed of SEEDS) {
    await searchConformance(
      async (textOf) => subject(await memoryNode(), textOf, { ordered: true }),
      { seed, globs: true, orders: ["relevance"] },
    );
  }
});

/** A node that keeps what it was asked, round by round. */
function recording(inner: ProtocolInterfaceNode) {
  const rounds: string[][] = [];
  const node: ProtocolInterfaceNode = {
    receive: (outputs) => inner.receive(outputs),
    read: <T = unknown>(locators: string[]) => {
      rounds.push(locators);
      return inner.read<T>(locators);
    },
    observe: (locators, signal) => inner.observe(locators, signal),
    status: () => inner.status(),
  };
  return { node, rounds };
}

Deno.test("searchable: plain locators pass through, in a read of their own beside the searches' first round", async () => {
  const { node: inner, rounds } = recording(await memoryNode());
  const node = searchable(inner, { page: 2, textOf: jsonText });
  await node.receive(asBytes([
    ["mutable://m/notes/1", { t: "Ana dentist" }],
    ["mutable://m/notes/2", { t: "José" }],
    ["mutable://m/notes/3", { t: "ana again" }],
    ["mutable://m/notes/4", { t: "nothing" }],
    ["mutable://m/notes/5", { t: "anais" }],
  ]));
  const plain = [
    "mutable://m/notes/2",
    "mutable://m/notes/?fn=ls&format=uris",
    "mutable://m/notes/9",
  ];
  const asked = [
    plain[0],
    "mutable://m/notes/{id}?search=ana",
    plain[1],
    "mutable://m/**?fn=find&format=uris&search=ana&limit=2",
    plain[2],
  ];
  const answers = await node.read(asked);
  assertEquals(answers.map(([locator]) => locator), asked);
  assertEquals(
    new TextDecoder().decode(answers[0][1] as Uint8Array),
    JSON.stringify({ t: "José" }),
  );
  assertEquals(answers[1][1], [
    "mutable://m/notes/1",
    "mutable://m/notes/3",
    "mutable://m/notes/5",
  ]);
  assertEquals(
    (answers[2][1] as string[]).length,
    5,
  );
  assertEquals(answers[3][1], [
    "mutable://m/notes/1",
    "mutable://m/notes/3",
    [
      "mutable://m/**?fn=find&format=uris&search=ana&limit=2&cursor=mutable%3A%2F%2Fm%2Fnotes%2F3",
      { next: "mutable://m/notes/3" },
    ],
  ]);
  assertEquals(answers[4][1], undefined);
  // The plain locators went out untouched, in one read of their own, at
  // the same time as the first page of each search (so a failure of one
  // read is not the other's); later rounds carry searches only.
  assertEquals(rounds[0], plain);
  assertEquals(rounds[1].length, 2);
  for (const round of rounds.slice(1)) {
    assert(round.every((l) => !plain.includes(l)), JSON.stringify(round));
    assert(round.length <= 2);
  }
  assert(rounds.length > 1, "a page of 2 takes several rounds");
});

Deno.test("searchable: a template answers rows with format=records, a listing URIs with format=uris", async () => {
  const node = searchable(await memoryNode(), { textOf: jsonText, page: 256 });
  await node.receive(asBytes([
    ["mutable://m/a/1", { t: "dentist" }],
    ["mutable://m/a/2", { t: "café" }],
  ]));
  const [[, records], [, rows], [, uris], [, one]] = await node.read([
    "mutable://m/a/{id}?search=CAFE&format=records",
    "mutable://m/a/*?fn=ls&search=cafe",
    "mutable://m/a/*?fn=ls&search=dent&format=uris",
    "mutable://m/a/2{/none}?search=caf",
  ]);
  for (const answer of [records, rows]) {
    const list = answer as Output[];
    assertEquals(list.length, 1);
    assertEquals(list[0][0], "mutable://m/a/2");
    assert(list[0][1] instanceof Uint8Array);
  }
  assertEquals(uris, ["mutable://m/a/1"]);
  assertEquals(one, ["mutable://m/a/2"]);
});

Deno.test("searchable: sealed records are never found", async () => {
  const sealed: TextOf = (uri, payload) =>
    uri.includes("/sealed/") ? null : payload === undefined ? null : "open";
  const node = searchable(await memoryNode(), { textOf: sealed, page: 256 });
  await node.receive(asBytes([
    ["mutable://m/sealed/1", { t: "open" }],
    ["mutable://m/open/1", { t: "open" }],
  ]));
  const [[, found]] = await node.read([
    "mutable://m/**?fn=find&format=uris&search=open",
  ]);
  assertEquals(found, ["mutable://m/open/1"]);
});

Deno.test("searchable: a refused search rejects the read", async () => {
  const node = searchable(await memoryNode(), { textOf: jsonText, page: 256 });
  for (
    const locator of [
      "mutable://m/{id}?search=",
      "mutable://m/{id}?search=a%20b%20c%20d%20e%20f%20g%20h%20i",
      "mutable://m/a/*?fn=ls&search=x&page=2",
      "mutable://m/a?search=x",
      "mutable://m/*/{id}?search=x",
    ]
  ) {
    await assertRejects(() => node.read([locator]), Error, undefined, locator);
  }
});

Deno.test("searchable: page is required, with no default", async () => {
  const inner = await memoryNode();
  for (const page of [undefined, 0, -1, 1.5, NaN, Infinity, "256"]) {
    assertThrows(
      () =>
        searchable(
          inner,
          { textOf: jsonText, page } as unknown as SearchableOptions,
        ),
      Error,
      "searchable: page is required",
      String(page),
    );
  }
  searchable(inner, { textOf: jsonText, page: 1 });
});

Deno.test("searchable: status says it answers searches", async () => {
  const status = await searchable(await memoryNode(), {
    textOf: jsonText,
    page: 256,
  })
    .status();
  assert(typeof status.details?.search === "string");
});

Deno.test("searchable: a page of a dense search reads far less than its region", async () => {
  const meter = { rows: 0, statements: 0 };
  const { store, node: inner, close } = sqliteNode(meter);
  try {
    await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
    const records: Output[] = Array.from({ length: 5000 }, (_, i) => [
      `mutable://m/notes/${String(i).padStart(5, "0")}`,
      { t: i % 3 === 0 ? "nothing here" : "Ana dentist" },
    ]);
    const node = searchable(inner, {
      ordered: true,
      textOf: jsonText,
      page: 256,
    });
    await node.receive(asBytes(records));
    await node.read(["mutable://m/notes/x"]); // the store's own questions
    const page = async (locator: string) => {
      meter.rows = 0;
      const [[, answer]] = await node.read<unknown[]>([locator]);
      return { answer, rows: meter.rows };
    };

    const first = await page(
      "mutable://m/notes/{id}?search=dent&limit=5",
    );
    assertEquals(first.answer.length, 6);
    assert(first.rows < 50, `read ${first.rows} rows for a page of 5`);

    // The next page starts at the cursor; it does not read the first again.
    const [again] = first.answer.slice(-1) as [string, { next: string }][];
    assertEquals(again[1].next, "mutable://m/notes/00007");
    const second = await page(again[0]);
    assertEquals(
      second.answer.slice(0, 5),
      ["00008", "00010", "00011", "00013", "00014"].map((id) =>
        `mutable://m/notes/${id}`
      ),
    );
    assert(second.rows < 50, `read ${second.rows} rows for the second page`);

    // For scale: in any order, nothing can be ruled out unread.
    const anyOrder = searchable(inner, { textOf: jsonText, page: 256 });
    meter.rows = 0;
    await anyOrder.read(["mutable://m/notes/{id}?search=dent&limit=5"]);
    assert(meter.rows >= 5000, `read ${meter.rows}`);
  } finally {
    close();
  }
});

Deno.test("searchable: relevance puts whole words first, then fewer words", async () => {
  const node = searchable(await memoryNode(), { textOf: jsonText, page: 256 });
  await node.receive(asBytes([
    ["mutable://m/n/a", { t: "dentist on tuesday" }],
    ["mutable://m/n/b", { t: "dent" }],
    ["mutable://m/n/c", { t: "dent and many other words" }],
    ["mutable://m/n/d", { t: "dentist" }],
    ["mutable://m/n/e", { t: "nothing here" }],
  ]));
  const [[, page]] = await node.read([
    "mutable://m/n/{id}?search=dent&x-order=relevance&limit=3",
  ]);
  assertEquals(page, [
    "mutable://m/n/b",
    "mutable://m/n/c",
    "mutable://m/n/d",
    [
      "mutable://m/n/{id}?search=dent&x-order=relevance&limit=3&cursor=mutable%3A%2F%2Fm%2Fn%2Fd&x-after=4094",
      { next: "mutable://m/n/d" },
    ],
  ]);
  const [[, rest]] = await node.read([(page as [string, unknown][])[3][0]]);
  assertEquals((rest as unknown[]).slice(0, -1), ["mutable://m/n/a"]);
});

Deno.test("searchable: recent needs a timeOf, and puts records with no time last", async () => {
  const inner = await memoryNode();
  const plain = searchable(inner, { textOf: jsonText, page: 256 });
  await assertRejects(
    () => plain.read(["mutable://m/n/{id}?search=ana&x-order=recent"]),
    Error,
    "does not answer x-order=recent",
  );
  const node = searchable(inner, {
    textOf: jsonText,
    page: 256,
    timeOf: (_uri, payload) => {
      const value = JSON.parse(new TextDecoder().decode(payload as Uint8Array));
      return typeof value.updatedAt === "number" ? value.updatedAt : null;
    },
  });
  await node.receive(asBytes([
    ["mutable://m/n/a", { t: "ana", updatedAt: 5 }],
    ["mutable://m/n/b", { t: "ana" }],
    ["mutable://m/n/c", { t: "ana", updatedAt: 9 }],
    ["mutable://m/n/d", { t: "ana", updatedAt: 5 }],
  ]));
  const [[, all]] = await node.read([
    "mutable://m/n/{id}?search=ana&x-order=recent",
  ]);
  assertEquals(all, [
    "mutable://m/n/c",
    "mutable://m/n/a",
    "mutable://m/n/d",
    "mutable://m/n/b",
  ]);
});

Deno.test("searchable: the node behind failing the searches refuses them in their slots; a plain read's failure throws", async () => {
  const inner: ProtocolInterfaceNode = await memoryNode();
  await inner.receive(asBytes([["mutable://m/n/a", { t: "ana" }]]));
  let failSearches = true;
  const flaky: ProtocolInterfaceNode = {
    receive: (outputs) => inner.receive(outputs),
    read: <T = unknown>(locators: string[]) =>
      locators.some((l) => l.includes("fn=") || l.includes("sortBy="))
        ? (failSearches
          ? Promise.reject(new Error("timeout reading region"))
          : inner.read<T>(locators))
        : (failSearches
          ? inner.read<T>(locators)
          : Promise.reject(new Error("record read failed"))),
    observe: (locators, signal) => inner.observe(locators, signal),
    status: () => inner.status(),
  };
  const node = searchable(flaky, { textOf: jsonText, page: 256 });
  const answers = await node.read([
    "mutable://m/n/{id}?search=ana",
    "mutable://m/n/a",
  ]);
  const refused = answers[0][1];
  assert(isSearchRefusal(refused), JSON.stringify(refused));
  assertEquals(refused.refused.code, "store");
  assert(answers[1][1] instanceof Uint8Array);
  failSearches = false;
  await assertRejects(
    () => node.read(["mutable://m/n/{id}?search=ana", "mutable://m/n/a"]),
    Error,
    "record read failed",
  );
});
