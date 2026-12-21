/// <reference lib="deno.ns" />
/**
 * The journal: what `journalled` writes beside each change, in memory and
 * in SQLite; that it is read back with ordinary reads (`tailJournal`,
 * `journalHead`); retention; that a change and its entries land together or
 * not at all; and that numbers stay gap-free under writers on separate
 * connections.
 */

import { assert, assertEquals, assertThrows } from "@std/assert";
import { Database } from "@db/sqlite";
import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "./clients/mod.ts";
import { BYTES_ENTITY, type EntityRecord } from "./entity.ts";
import type { EntityStore } from "./entity-store.ts";
import {
  type JournalChange,
  journalHead,
  journalled,
  type JournalOptions,
  journalStart,
  seqKey,
  seqOf,
  tailJournal,
  tailLocator,
} from "./journal.ts";
import { MemoryStore } from "./memory/mod.ts";
import { SqliteStore } from "./sqlite/store.ts";
import type { SqliteExecutor } from "./sqlite/mod.ts";
import { executorOver } from "../tests/helpers/journal.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const J = "mutable://ops/journal/app/";

function entry(change: JournalChange): EntityRecord {
  return { payload: encoder.encode(JSON.stringify(change)) };
}

function changeIn([, payload]: Output): JournalChange {
  return JSON.parse(decoder.decode(payload as Uint8Array));
}

function knobs(extra: Partial<JournalOptions> = {}): JournalOptions {
  return {
    journals: [{ scope: "mutable://app/", prefix: J }],
    entry,
    retain: 1000,
    ...extra,
  };
}

type Make = (
  options: JournalOptions,
) => Promise<{ client: SaveClient; store: EntityStore; close: () => void }>;

const memory: Make = async (options) => {
  const inner = new MemoryStore();
  await inner.provisionEntity(inner.entitySupport(BYTES_ENTITY));
  const store = journalled(inner, options);
  return {
    client: new SaveClient(mapToBytes, BYTES_ENTITY, store),
    store,
    close: () => {},
  };
};

const sqlite: Make = async (options) => {
  const db = new Database(":memory:");
  const { executor } = executorOver(db, "BEGIN");
  const inner = new SqliteStore("t", executor);
  await inner.provisionEntity(inner.entitySupport(BYTES_ENTITY));
  const store = journalled(inner, options);
  return {
    client: new SaveClient(mapToBytes, BYTES_ENTITY, store),
    store,
    close: () => db.close(),
  };
};

async function put(node: ProtocolInterfaceNode, outputs: Output[]) {
  const results = await node.receive(
    outputs.map((
      [uri, v],
    ) => [uri, v === null ? null : encoder.encode(v as string)]),
  );
  const refused = results.find((r) => !r.accepted);
  if (refused) throw new Error(`refused: ${refused.error}`);
}

/** Every entry of a journal, read a page at a time. */
async function all(node: ProtocolInterfaceNode, prefix: string) {
  const out: Output[] = [];
  let after = journalStart(prefix);
  for (;;) {
    const page = await tailJournal(node, { prefix, after, limit: 3 });
    assert(page.continuous, `continuous after ${after}`);
    out.push(...page.entries);
    after = page.last;
    if (page.end) return out;
  }
}

Deno.test("journal - every knob is required; none has a default", () => {
  const inner = new MemoryStore();
  for (const key of ["journals", "entry", "retain"] as const) {
    const partial: Partial<JournalOptions> = knobs();
    delete partial[key];
    assertThrows(
      () => journalled(inner, partial as JournalOptions),
      Error,
      key,
    );
  }
  assertThrows(() => journalled(inner, knobs({ retain: 0 })), Error, "retain");
  assertThrows(() => journalled(inner, knobs({ journals: [] })), Error);
  // A journal inside a scope would journal its own entries.
  assertThrows(
    () =>
      journalled(
        inner,
        knobs({
          journals: [{ scope: "mutable://app/", prefix: "mutable://app/j/" }],
        }),
      ),
    Error,
    "inside the scope",
  );
  assertThrows(
    () =>
      journalled(
        inner,
        knobs({
          journals: [{
            scope: "mutable://app/{a}/",
            prefix: "mutable://j/{b}/",
          }],
        }),
      ),
    Error,
    "{b}",
  );
  assertThrows(
    () =>
      journalled(
        inner,
        knobs({ journals: [{ scope: "mutable://app/x{a}/", prefix: J }] }),
      ),
    Error,
    "whole segment",
  );
});

Deno.test("journal - a store that cannot carry one is refused", () => {
  const plain = {
    entitySupport: () => ({}),
    write: () => Promise.resolve([]),
  } as unknown as EntityStore;
  assertThrows(() => journalled(plain, knobs()), Error, "cannot carry");
});

Deno.test("journal - keys sort in sequence order, and read back", () => {
  assertEquals(seqKey(J, 7), `${J}0000000000000007`);
  assertEquals(
    seqOf(J, seqKey(J, Number.MAX_SAFE_INTEGER)),
    Number.MAX_SAFE_INTEGER,
  );
  assert(seqKey(J, 9) < seqKey(J, 10));
  assertThrows(() => seqOf(J, `${J}12`), Error);
  assertThrows(() => seqOf(J, "mutable://elsewhere/0000000000000001"), Error);
  // A tail is a listing with a cursor, nothing more.
  assertEquals(
    tailLocator(J, journalStart(J), 5),
    `${J}?fn=ls&sortBy=uri&cursor=${
      encodeURIComponent(journalStart(J))
    }&limit=5`,
  );
});

for (const [name, make] of [["memory", memory], ["sqlite", sqlite]] as const) {
  Deno.test(`journal - ${name}: writes and deletes take consecutive entries, read as a listing`, async () => {
    const { client, close } = await make(knobs());
    try {
      assertEquals(await journalHead(client, J), null);
      await put(client, [
        ["mutable://app/a", "1"],
        ["mutable://app/b/c", "2"],
        ["mutable://outside/x", "3"],
      ]);
      await put(client, [["mutable://app/a", null], ["mutable://app/a", "4"]]);
      const entries = await all(client, J);
      assertEquals(entries.map(([uri]) => seqOf(J, uri)), [1, 2, 3, 4]);
      assertEquals(entries.map(changeIn), [
        { seq: 1, uri: "mutable://app/a", op: "write" },
        { seq: 2, uri: "mutable://app/b/c", op: "write" },
        // SaveClient hands a store its writes, then its deletes.
        { seq: 3, uri: "mutable://app/a", op: "write" },
        { seq: 4, uri: "mutable://app/a", op: "delete" },
      ]);
      assertEquals(await journalHead(client, J), seqKey(J, 4));
      // From a cursor: what came after it.
      const page = await tailJournal(client, {
        prefix: J,
        after: seqKey(J, 2),
        limit: 10,
      });
      assertEquals(page.entries.map(([uri]) => seqOf(J, uri)), [3, 4]);
      assert(page.continuous && page.end);
      assertEquals(page.last, seqKey(J, 4));
    } finally {
      close();
    }
  });

  Deno.test(`journal - ${name}: nothing outside the journal writes inside it`, async () => {
    const { client, close } = await make(knobs());
    try {
      const results = await client.receive([
        [seqKey(J, 1), encoder.encode("forged")],
        ["mutable://app/ok", encoder.encode("ok")],
      ]);
      assertEquals(results.map((r) => r.accepted), [false, true]);
      assert(results[0].error?.includes("only the journal writes"));
      const [del] = await client.receive([[seqKey(J, 1), null]]);
      assertEquals(del.accepted, false);
      assertEquals((await all(client, J)).length, 1);
    } finally {
      close();
    }
  });

  Deno.test(`journal - ${name}: one journal per hole, each numbered on its own`, async () => {
    const { client, close } = await make(knobs({
      journals: [{
        scope: "mutable://app/orgs/{org}/",
        prefix: "mutable://ops/journal/{org}/",
      }],
    }));
    try {
      await put(client, [
        ["mutable://app/orgs/acme/n/1", "a"],
        ["mutable://app/orgs/beta/n/1", "b"],
        ["mutable://app/orgs/acme/n/2", "c"],
        ["mutable://app/orgs/acme", "not under a hole"],
      ]);
      const acme = await all(client, "mutable://ops/journal/acme/");
      const beta = await all(client, "mutable://ops/journal/beta/");
      assertEquals(acme.map((e) => [changeIn(e).seq, changeIn(e).uri]), [
        [1, "mutable://app/orgs/acme/n/1"],
        [2, "mutable://app/orgs/acme/n/2"],
      ]);
      assertEquals(beta.map((e) => [changeIn(e).seq, changeIn(e).uri]), [
        [1, "mutable://app/orgs/beta/n/1"],
      ]);
    } finally {
      close();
    }
  });

  Deno.test(`journal - ${name}: a journal per owner sits beside the scope, inside the owner's walls`, async () => {
    const { client, close } = await make(knobs({
      journals: [{
        scope: "mutable://app/orgs/{org}/{account}/notes/",
        prefix: "mutable://app/orgs/{org}/{account}/.journal/notes/",
      }],
    }));
    try {
      await put(client, [
        ["mutable://app/orgs/o/u1/notes/1", "mine"],
        ["mutable://app/orgs/o/u2/notes/1", "theirs"],
      ]);
      const mine = await all(client, "mutable://app/orgs/o/u1/.journal/notes/");
      assertEquals(mine.map((e) => changeIn(e).uri), [
        "mutable://app/orgs/o/u1/notes/1",
      ]);
      // Under the owner's root, beside the notes, not among them.
      const [[, notes]] = await client.read([
        "mutable://app/orgs/o/u1/notes/?fn=ls&format=uris",
      ]);
      assertEquals(notes, ["mutable://app/orgs/o/u1/notes/1"]);
    } finally {
      close();
    }
  });

  Deno.test(`journal - ${name}: retention keeps the newest entries, and a cursor before them sees the gap`, async () => {
    const { client, close } = await make(knobs({ retain: 3 }));
    try {
      for (let i = 0; i < 8; i++) {
        await put(client, [[`mutable://app/r${i}`, String(i)]]);
      }
      const kept = await tailJournal(client, {
        prefix: J,
        after: journalStart(J),
        limit: 10,
      });
      assertEquals(kept.entries.map(([uri]) => seqOf(J, uri)), [6, 7, 8]);
      assertEquals(kept.continuous, false);
      // A cursor at the entry before the oldest kept is still whole.
      const whole = await tailJournal(client, {
        prefix: J,
        after: seqKey(J, 5),
        limit: 10,
      });
      assertEquals(whole.continuous, true);
      // The next number comes from the newest entry, which is never let go.
      await put(client, [["mutable://app/r8", "8"]]);
      assertEquals(await journalHead(client, J), seqKey(J, 9));
    } finally {
      close();
    }
  });

  Deno.test(`journal - ${name}: a batch whose entry cannot be made leaves nothing behind`, async () => {
    const { client, close } = await make(knobs({
      entry: (change) => {
        if (change.uri.endsWith("/bad")) throw new Error("no entry for this");
        return entry(change);
      },
    }));
    try {
      await put(client, [["mutable://app/before", "x"]]);
      const results = await client.receive([
        ["mutable://app/good", encoder.encode("g")],
        ["mutable://app/bad", encoder.encode("b")],
      ]);
      assertEquals(results.map((r) => r.accepted), [false, false]);
      const [[, good]] = await client.read(["mutable://app/good"]);
      assertEquals(good, undefined);
      assertEquals((await all(client, J)).map(([uri]) => seqOf(J, uri)), [1]);
    } finally {
      close();
    }
  });

  Deno.test(`journal - ${name}: writers on separate clients share one gap-free sequence`, async () => {
    const { store, close } = await make(knobs());
    try {
      const a = new SaveClient(mapToBytes, BYTES_ENTITY, store);
      const b = new SaveClient(mapToBytes, BYTES_ENTITY, store);
      const reader = new SaveClient(mapToBytes, BYTES_ENTITY, store);
      const write = async (client: SaveClient, tag: string) => {
        for (let i = 0; i < 30; i++) {
          await put(client, [[`mutable://app/${tag}/${i}`, tag], [
            `mutable://app/${tag}/${i}x`,
            tag,
          ]]);
          if (i % 3 === 0) {
            await put(client, [[`mutable://app/${tag}/${i}`, null]]);
          }
        }
      };
      await Promise.all([write(a, "a"), write(b, "b")]);
      const entries = await all(reader, J);
      assertEquals(
        entries.map(([uri]) => seqOf(J, uri)),
        entries.map((_, i) => i + 1),
      );
      assertEquals(entries.length, 2 * (60 + 10));
    } finally {
      close();
    }
  });
}

Deno.test("journal - sqlite: two connections to one file keep one gap-free sequence", async () => {
  // Left in the system's temporary directory, which the system clears.
  const dir = await Deno.makeTempDir({ prefix: "journal-" });
  const path = `${dir}/j.db`;
  const open = () => {
    const db = new Database(path);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA busy_timeout = 10000");
    const { executor } = executorOver(db, "BEGIN IMMEDIATE");
    return { db, store: journalled(new SqliteStore("t", executor), knobs()) };
  };
  const one = open();
  const two = open();
  try {
    await one.store.provisionEntity(one.store.entitySupport(BYTES_ENTITY));
    const a = new SaveClient(mapToBytes, BYTES_ENTITY, one.store);
    const b = new SaveClient(mapToBytes, BYTES_ENTITY, two.store);
    await Promise.all([
      (async () => {
        for (let i = 0; i < 40; i++) {
          await put(a, [[`mutable://app/a/${i}`, "a"]]);
        }
      })(),
      (async () => {
        for (let i = 0; i < 40; i++) {
          await put(b, [[`mutable://app/b/${i}`, "b"]]);
        }
      })(),
    ]);
    const entries = await all(b, J);
    assertEquals(
      entries.map(([uri]) => seqOf(J, uri)),
      entries.map((_, i) => i + 1),
    );
    assertEquals(entries.length, 80);
  } finally {
    one.db.close();
    two.db.close();
  }
});

Deno.test("journal - SQLite: a batch binds at most 100 values a statement, as Durable Objects allow", async () => {
  // Durable Object and D1 SQLite refuse a statement binding more than 100
  // values; the journal's batched entries and trims must stay under it.
  const db = new Database(":memory:");
  const { executor } = executorOver(db, "BEGIN");
  let widest = 0;
  const capped: SqliteExecutor = {
    query(sql, args) {
      widest = Math.max(widest, args?.length ?? 0);
      if ((args?.length ?? 0) > 100) throw new Error("too many SQL variables");
      return executor.query(sql, args);
    },
    transaction: (fn) => executor.transaction(() => fn(capped)),
  };
  try {
    const inner = new SqliteStore("t", capped);
    await inner.provisionEntity(inner.entitySupport(BYTES_ENTITY));
    const client = new SaveClient(
      mapToBytes,
      BYTES_ENTITY,
      journalled(inner, knobs({ retain: 150 })),
    );
    const batch = (k: number): Output[] =>
      Array.from({ length: 400 }, (_, i) => [`mutable://app/k/${i}`, `v${k}`]);
    await put(client, batch(1));
    await put(client, batch(2));
    const kept = executor.query(
      `SELECT uri FROM t_bytes_data WHERE substr(uri, 1, length(?)) = ? ORDER BY uri`,
      [J, J],
    ).rows.map((row) => String(row.uri));
    assertEquals(kept.length, 150);
    assertEquals(seqOf(J, kept[0]), 651);
    assertEquals(seqOf(J, kept[kept.length - 1]), 800);
    assert(widest <= 100, `widest statement bound ${widest}`);
  } finally {
    db.close();
  }
});
