/// <reference lib="deno.ns" />
/**
 * Every supplier of `observe` in this package, held to
 * `observeConformance` under the guarantee it declares, and the locator
 * grammar they share.
 */

import { assert, assertEquals, assertThrows } from "@std/assert";
import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { Database } from "@db/sqlite";
import { mapToBytes, SaveClient } from "../clients/mod.ts";
import { BYTES_ENTITY } from "../entity.ts";
import type { EntityStore } from "../entity-store.ts";
import { journalled, observeJournal } from "../journal.ts";
import { MemoryStore } from "../memory/mod.ts";
import { SqliteStore } from "../sqlite/store.ts";
import {
  changeOf,
  executorOver,
  fileExecutor,
  JOURNAL_LAYOUT,
  journalEntry,
} from "../../tests/helpers/journal.ts";
import { observeConformance, type ObserveSubject } from "./conformance.ts";
import {
  bytesFingerprint,
  dataVersionNudge,
  elementOf,
  observeBySweep,
  observeNudge,
  parseObserveLocator,
  resumePoint,
  withObserve,
} from "./mod.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const APP = JOURNAL_LAYOUT.scope;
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

const client = (store: EntityStore) =>
  new SaveClient(mapToBytes, BYTES_ENTITY, store);

async function memory(): Promise<MemoryStore> {
  const m = new MemoryStore();
  await m.provisionEntity(m.entitySupport(BYTES_ENTITY));
  return m;
}

Deno.test("observe - the locator grammar: a cursor, extensions, nothing else", () => {
  assertEquals(parseObserveLocator(`${APP}**`), {
    pattern: `${APP}**`,
    prefix: APP,
    cursor: null,
  });
  assertEquals(parseObserveLocator(`${APP}**?cursor=`).cursor, "");
  const point = resumePoint(
    `${APP}**`,
    "mutable://ops/journal/app/0000000000000007",
  );
  assertEquals(
    parseObserveLocator(point).cursor,
    "mutable://ops/journal/app/0000000000000007",
  );
  assertEquals(
    parseObserveLocator(`${point}&x-ops.tag=1`).cursor !== null,
    true,
  );
  assertThrows(() => parseObserveLocator(`${APP}**?after=3`), Error, "after");
  assertThrows(() => parseObserveLocator(`${APP}*/x/**`), Error, "wildcard");
  assertThrows(() => parseObserveLocator(`${APP}x`), Error, "**");
  assertEquals(elementOf(`${APP}**`, `${APP}**`), "gap");
  assertEquals(elementOf(`${APP}**`, point), "resume");
  assertEquals(elementOf(`${APP}**`, `${APP}a/1`), "uri");
});

Deno.test("observe - SaveClient's emitter refuses a cursor", async () => {
  const node = client(await memory());
  const stop = new AbortController();
  const it = node.observe([`${APP}**?cursor=`], stop.signal)
    [Symbol.asyncIterator]();
  let refused = false;
  try {
    await it.next();
  } catch {
    refused = true;
  }
  assert(refused, "a cursor is refused, not ignored");
});

Deno.test("observe conformance - SaveClient's emitter: live", async () => {
  for (const seed of [1, 2, 3]) {
    const report = await observeConformance(async () => {
      const node = client(await memory());
      return {
        node,
        guarantee: "live",
        prefix: APP,
        write: (changes) => put(node, changes),
        text,
        stepMs: 5000,
      };
    }, { seed, rounds: 5, uris: 30 });
    assertEquals(report.swept, report.restarts);
  }
});

/** A journal over `store`, observed through a client nobody writes through. */
function journalSubject(
  store: EntityStore,
  writer: ProtocolInterfaceNode,
  retain: number | undefined,
  extra: Partial<Parameters<typeof observeJournal>[0]> = {},
): ObserveSubject {
  const reader = client(store);
  return {
    node: withObserve(
      reader,
      observeJournal({
        node: reader,
        journals: [JOURNAL_LAYOUT],
        changeOf,
        limit: 8,
        poll: 2,
        nudge: null,
        ...extra,
      }),
    ),
    guarantee: "resumable",
    prefix: APP,
    write: (changes) => put(writer, changes),
    text,
    keeps: retain,
    stepMs: 10_000,
  };
}

Deno.test("observe conformance - a journal in memory: resumable", async () => {
  for (const seed of [1, 2, 3, 4]) {
    for (const retain of [undefined, 200]) {
      const report = await observeConformance(async () => {
        const store = journalled(await memory(), {
          journals: [JOURNAL_LAYOUT],
          entry: journalEntry,
          retain: retain ?? 1_000_000,
        });
        return journalSubject(store, client(store), retain);
      }, { seed, rounds: 6, uris: 40 });
      assertEquals(report.swept, retain === undefined ? 0 : 1);
      assert(report.replayed > 0);
    }
  }
});

Deno.test("observe conformance - a journal on a SQLite file, written on another connection, nudged by data_version", async () => {
  const dir = await Deno.makeTempDir({ prefix: "observe-conf-" });
  for (const seed of [1, 2]) {
    const path = `${dir}/s${seed}.db`;
    const writerSide = fileExecutor(path);
    const readerSide = fileExecutor(path);
    const probe = new Database(path);
    try {
      const options = {
        journals: [JOURNAL_LAYOUT],
        entry: journalEntry,
        retain: 200,
      };
      const writes = new SqliteStore("t", writerSide.executor);
      await writes.provisionEntity(writes.entitySupport(BYTES_ENTITY));
      const writer = client(journalled(writes, options));
      const reads = journalled(
        new SqliteStore("t", readerSide.executor),
        options,
      );
      await observeConformance(
        () =>
          Promise.resolve(
            journalSubject(reads, writer, 200, {
              poll: 50,
              nudge: dataVersionNudge(executorOver(probe, "BEGIN").executor, 1),
            }),
          ),
        { seed, rounds: 5, uris: 40 },
      );
    } finally {
      writerSide.close();
      readerSide.close();
      probe.close();
    }
  }
});

Deno.test("observe conformance - a journal nudged by the writers' emitter", async () => {
  const report = await observeConformance(async () => {
    const store = journalled(await memory(), {
      journals: [JOURNAL_LAYOUT],
      entry: journalEntry,
      retain: 1_000_000,
    });
    const writer = client(store);
    // A poll long enough that only the nudge explains a prompt look; the
    // check's settling waits for two idle looks, so not a minute.
    return journalSubject(store, writer, undefined, {
      poll: 100,
      nudge: observeNudge(writer, `${APP}**`),
    });
  }, { seed: 7, rounds: 4, uris: 30 });
  assertEquals(report.swept, 0);
});

Deno.test("observe conformance - a polling sweep: heartbeat", async () => {
  for (const seed of [1, 2, 3]) {
    const report = await observeConformance(async () => {
      const store = await memory();
      const writer = client(store);
      const reader = client(store);
      return {
        node: withObserve(
          reader,
          observeBySweep({
            node: reader,
            interval: 2,
            limit: 7,
            fingerprint: bytesFingerprint,
          }),
        ),
        guarantee: "heartbeat",
        prefix: APP,
        write: (changes) => put(writer, changes),
        text,
        stepMs: 10_000,
      };
    }, { seed, rounds: 4, uris: 30 });
    // Every resume is a gap, a replay cut short one more.
    assert(report.swept >= report.restarts, JSON.stringify(report));
  }
});

Deno.test("observe conformance - catches a supplier that skips", async () => {
  // A journal supplier that drops every fifth URI it would yield.
  let n = 0;
  const failed = await observeConformance(async () => {
    const store = journalled(await memory(), {
      journals: [JOURNAL_LAYOUT],
      entry: journalEntry,
      retain: 1_000_000,
    });
    const subject = journalSubject(store, client(store), undefined);
    const inner = subject.node;
    subject.node = {
      read: (l) => inner.read(l),
      observe: async function* (locators, signal) {
        for await (const batch of inner.observe(locators, signal)) {
          yield batch.filter((v) =>
            elementOf(`${APP}**`, v) !== "uri" || ++n % 5 !== 0
          );
        }
      },
    };
    return subject;
  }, { seed: 1, rounds: 3, uris: 20 }).then(() => null, (e: Error) => e);
  assert(failed !== null && failed.message.includes("missed"), String(failed));
});

Deno.test("observe - a nudge only wakes; a lost one waits for the poll", async () => {
  const store = journalled(await memory(), {
    journals: [JOURNAL_LAYOUT],
    entry: journalEntry,
    retain: 100,
  });
  const writer = client(store);
  const reader = client(store);
  const stop = new AbortController();
  const it = observeJournal({
    node: reader,
    journals: [JOURNAL_LAYOUT],
    changeOf,
    limit: 8,
    poll: 60_000,
    nudge: observeNudge(writer, `${APP}**`),
  })([`${APP}**?cursor=`], stop.signal)[Symbol.asyncIterator]();
  await it.next(); // gap, point
  await it.next(); // idle at the head
  const began = performance.now();
  await put(writer, [[`${APP}a`, "1"]]);
  const { value } = await it.next();
  assertEquals(value![0], `${APP}a`);
  assert(performance.now() - began < 1000, "woken, not polled");
  stop.abort();
  await it.return?.();
});
