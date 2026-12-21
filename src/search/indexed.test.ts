/**
 * An FTS5 index written in the store's own transaction (`indexed`), and
 * mounted on a store and a node that are already there.
 *
 * The composition is an operator's, not this package's, and lives in
 * `tests/durable/mount.ts`: an executor of their own over
 * `transactionSync`, a client over a `SqliteStore`, and a wrapper of their
 * own in front that adds rows to every batch. The same checks run inside
 * a Durable Object in `workerd` (`src/durable/durable.test.ts`); here they
 * run over a stand-in that refuses what a Durable Object refuses, and a
 * transaction inside a transaction.
 */

/// <reference lib="deno.ns" />

import { assert, assertEquals, assertThrows } from "@std/assert";
import { Database } from "@db/sqlite";
import { BYTES_ENTITY } from "../entity.ts";
import { MemoryStore } from "../memory/mod.ts";
import { SqliteStore } from "../sqlite/store.ts";
import { provisionFtsSearch } from "./fts5.ts";
import { indexed } from "./indexed.ts";
import type { TextOf } from "./text.ts";
import {
  mountCheck,
  mountConformance,
  mountFill,
  operatorExecutor,
} from "../../tests/durable/mount.ts";
import { standIn } from "../../tests/helpers/durable-storage.ts";

Deno.test("indexed - an inline index mounts on an existing node over any executor", async () => {
  const db = new Database(":memory:");
  try {
    // One transaction a batch and none inside it; a write found by the
    // next search; the rows that are not the app's records stored and not
    // indexed; everything that is not a search passed down untouched; a
    // tombstone and a delete taken out of the index; a batch whose index
    // cannot be written taken back whole; and what a read reports having
    // drained being what the operator's executor drained for it.
    const report = await mountCheck(standIn(db));
    assert(report.drainedBySearch > 0);
  } finally {
    db.close();
  }
});

Deno.test("indexed - records written before the index was mounted are filled in by backfillFts", async () => {
  const db = new Database(":memory:");
  try {
    await mountFill(standIn(db));
  } finally {
    db.close();
  }
});

Deno.test("indexed - searchConformance passes over the mounted node, a write found by the next read", async () => {
  for (const prefixes of [[], [1, 2, 3]]) {
    for (const seed of [1, 2, 3]) {
      const db = new Database(":memory:");
      try {
        const { found } = await mountConformance(standIn(db), {
          seed,
          prefixes,
        });
        assert(found > 0);
      } finally {
        db.close();
      }
    }
  }
});

Deno.test("indexed - it refuses a store that cannot hold both in one transaction, and a mount that leaves a choice out", async () => {
  const db = new Database(":memory:");
  try {
    const executor = operatorExecutor(standIn(db), {
      transactions: 0,
      nested: false,
      drained: 0,
      written: 0,
      failing: "",
    });
    const textOf: TextOf = () => null;
    const options = {
      executor,
      textOf,
      timeOf: null,
      scope: ["mutable://app/"],
      table: "t_search",
      payload: (record: { payload?: unknown }) => record.payload,
    };
    const sqlite = new SqliteStore("t", executor);
    await sqlite.provisionEntity(sqlite.entitySupport(BYTES_ENTITY));
    // The index's tables are made first, by whoever owns the database.
    assertThrows(() => indexed(sqlite, options), Error, "layout");
    provisionFtsSearch(executor, "t_search", {
      prefixes: [],
      times: false,
    });
    const store = indexed(sqlite, options);
    assertEquals(
      (await store.status()).details?.indexed,
      `writes and deletes under mutable://app/ are indexed in "t_search", in the write's own transaction`,
    );

    assertThrows(
      () => indexed(new MemoryStore(), options),
      Error,
      "cannot write an index in its own transaction",
    );
    const { payload: _payload, ...without } = options;
    assertThrows(
      () => indexed(sqlite, without as typeof options),
      Error,
      "payload is required",
    );
    // A store already wrapped is not the store itself: a second index, or
    // a journal, cannot go around it.
    assertThrows(
      () => indexed(store, options),
      Error,
      "cannot write an index in its own transaction",
    );
  } finally {
    db.close();
  }
});
