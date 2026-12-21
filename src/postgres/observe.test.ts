/// <reference lib="deno.ns" />
/**
 * The Postgres suppliers of `observe`, held to `observeConformance`, and
 * `writeJournalled`'s promises across sessions. Run when a Postgres with
 * `wal_level = logical` and `C` collation is reachable:
 *
 *     B3ND_OBSERVE_PG_URL=postgresql://postgres:postgres@127.0.0.1:55433/observe \
 *       deno test -A src/postgres/observe.test.ts
 */

import { assert, assertEquals } from "@std/assert";
import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../clients/mod.ts";
import { BYTES_ENTITY } from "../entity.ts";
import { journalled, observeJournal, seqKey } from "../journal.ts";
import {
  observeConformance,
  type ObserveSubject,
} from "../observe/conformance.ts";
import { withObserve } from "../observe/mod.ts";
import { pgExecutor, pgSession } from "../../tests/helpers/pg.ts";
import {
  changeOf,
  JOURNAL_LAYOUT,
  journalEntry,
} from "../../tests/helpers/journal.ts";
import {
  observePgChanges,
  pgListenNudge,
  PostgresStore,
  provisionPgChanges,
} from "./mod.ts";

const URL = Deno.env.get("B3ND_OBSERVE_PG_URL");
const APP = JOURNAL_LAYOUT.scope;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const text = (payload: unknown) => decoder.decode(payload as Uint8Array);

async function put(
  node: ProtocolInterfaceNode,
  changes: [string, string | null][],
) {
  const results = await node.receive(
    changes.map((
      [uri, v],
    ): Output => [uri, v === null ? null : encoder.encode(v)]),
  );
  const refused = results.find((r) => !r.accepted);
  if (refused) throw new Error(`refused: ${refused.error}`);
}

let n = 0;
/** A fresh table prefix, its table dropped first. */
async function fresh(executor: ReturnType<typeof pgExecutor>["executor"]) {
  const prefix = `obs${Date.now().toString(36)}${n++}`;
  await executor.query(`DROP TABLE IF EXISTS ${prefix}_bytes_data`);
  return prefix;
}

const opts = { sanitizeResources: false, sanitizeOps: false, ignore: !URL };

Deno.test({
  name:
    "postgres observe - writeJournalled from many sessions: gap-free, one sequence",
  ...opts,
  async fn() {
    const side = pgExecutor(URL!, 8);
    try {
      const prefix = await fresh(side.executor);
      const store = new PostgresStore(prefix, side.executor);
      await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
      const kept = journalled(store, {
        journals: [JOURNAL_LAYOUT],
        entry: journalEntry,
        retain: 1_000_000,
      });
      const writers = Array.from(
        { length: 6 },
        () => new SaveClient(mapToBytes, BYTES_ENTITY, kept),
      );
      await Promise.all(writers.map(async (w, k) => {
        for (let i = 0; i < 20; i++) {
          await put(w, [[`${APP}w${k}/${i}`, `v${i}`], [
            `${APP}w${k}/x`,
            null,
          ]]);
        }
      }));
      const [[, page]] = await writers[0].read([
        `${JOURNAL_LAYOUT.prefix}?fn=ls&sortBy=uri&format=uris`,
      ]);
      const uris = page as unknown as string[];
      assertEquals(uris.length, 6 * 20 * 2);
      uris.forEach((uri, i) =>
        assertEquals(uri, seqKey(JOURNAL_LAYOUT.prefix, i + 1))
      );
      await side.executor.query(`DROP TABLE ${prefix}_bytes_data`);
    } finally {
      await side.close();
    }
  },
});

async function journalSubject(
  nudged: boolean,
  retain: number | undefined,
): Promise<ObserveSubject> {
  const side = pgExecutor(URL!, 6);
  const listener = await pgSession(URL!);
  const prefix = await fresh(side.executor);
  const store = new PostgresStore(prefix, side.executor, {
    notify: `${prefix}_j`,
  });
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  const kept = journalled(store, {
    journals: [JOURNAL_LAYOUT],
    entry: journalEntry,
    retain: retain ?? 1_000_000,
  });
  const writer = new SaveClient(mapToBytes, BYTES_ENTITY, kept);
  const reader = new SaveClient(mapToBytes, BYTES_ENTITY, kept);
  return {
    node: withObserve(
      reader,
      observeJournal({
        node: reader,
        journals: [JOURNAL_LAYOUT],
        changeOf,
        limit: 8,
        poll: nudged ? 50 : 5,
        nudge: nudged
          ? pgListenNudge(listener, `${prefix}_j`, JOURNAL_LAYOUT.prefix)
          : null,
      }),
    ),
    guarantee: "resumable",
    prefix: APP,
    write: (changes) => put(writer, changes),
    text,
    keeps: retain,
    stepMs: 15_000,
    async close() {
      await side.executor.query(`DROP TABLE ${prefix}_bytes_data`);
      await listener.end();
      await side.close();
    },
  };
}

Deno.test({
  name: "postgres observe conformance - a journal, polled and nudged by LISTEN",
  ...opts,
  async fn() {
    for (const seed of [1, 2]) {
      for (const nudged of [false, true]) {
        for (const retain of [undefined, 200]) {
          const report = await observeConformance(
            () => journalSubject(nudged, retain),
            { seed, rounds: 5, uris: 40 },
          );
          assertEquals(report.swept, retain === undefined ? 0 : 1);
        }
      }
    }
  },
});

Deno.test({
  name: "postgres observe conformance - a logical replication slot",
  ...opts,
  async fn() {
    for (const seed of [1, 2, 3]) {
      const report = await observeConformance(async () => {
        const side = pgExecutor(URL!, 6);
        const prefix = await fresh(side.executor);
        const store = new PostgresStore(prefix, side.executor);
        const meta = store.entitySupport(BYTES_ENTITY);
        await store.provisionEntity(meta);
        const slot = `${prefix}_slot`;
        const publication = `${prefix}_pub`;
        await provisionPgChanges(side.executor, {
          slot,
          publication,
          table: meta.tableName,
        });
        const writer = new SaveClient(mapToBytes, BYTES_ENTITY, store);
        const reader = new SaveClient(mapToBytes, BYTES_ENTITY, store);
        return {
          node: withObserve(
            reader,
            observePgChanges({
              executor: side.executor,
              slot,
              publication,
              table: meta.tableName,
              limit: 16,
              poll: 5,
              nudge: null,
            }),
          ),
          guarantee: "resumable",
          prefix: APP,
          write: (changes) => put(writer, changes),
          text,
          stepMs: 15_000,
          async close() {
            await side.executor.query("SELECT pg_drop_replication_slot($1)", [
              slot,
            ]);
            await side.executor.query(`DROP PUBLICATION ${publication}`);
            await side.executor.query(`DROP TABLE ${meta.tableName}`);
            await side.close();
          },
        };
      }, { seed, rounds: 5, uris: 40 });
      assertEquals(report.swept, 0);
      assert(report.replayed > 0);
    }
  },
});
