/// <reference lib="deno.ns" />
/**
 * `followStore`: the order it follows a store in, what it reports, and
 * every strategy that indexes on `receive` kept in step by it, held to
 * `searchConformance` while a writer writes and deletes, and across a
 * stop and a restart from its mark.
 *
 * The strategies in memory (FTS5 on an in-memory SQLite, postings on a
 * memory store) always run. Elasticsearch and Neo4j run when their URLs
 * are set:
 *
 *     B3ND_ES_URL=http://127.0.0.1:9200 \
 *     B3ND_NEO4J_URL=http://127.0.0.1:7474 \
 *       deno test -A src/search/follow.test.ts
 *
 * Each Elasticsearch test works in an index of its own, named `follow-…`
 * after `B3ND_ES_INDEX_PREFIX` when it is set, and deletes it. The Neo4j
 * tests clear the graph they are pointed at.
 *
 * No step of a strategy check waits more than `STEP_MS`: a stall fails,
 * naming the step and the followers' lag, instead of hanging.
 */

import { assert, assertEquals, assertThrows } from "@std/assert";
import { type BindValue, Database } from "@db/sqlite";
import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
} from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../clients/mod.ts";
import { BYTES_ENTITY } from "../entity.ts";
import { MemoryStore } from "../memory/mod.ts";
import { SqliteStore } from "../sqlite/store.ts";
import type { SqliteExecutor } from "../sqlite/mod.ts";
import { nodeKeys } from "../template/seek.ts";
import { fetchExecutor } from "../../tests/helpers/elasticsearch-search-executor.ts";
import { neo4jHttp } from "../../tests/helpers/neo4j-http.ts";
import { searchConformance, type SearchSubject } from "./conformance.ts";
import type { SearchOrder } from "./locator.ts";
import {
  backfillElasticsearchSearch,
  elasticsearchSearch,
  type ElasticsearchSearchOptions,
  provisionElasticsearchSearch,
} from "./elasticsearch.ts";
import {
  alreadyKept,
  type FollowBackfillResult,
  type Follower,
  type FollowOptions,
  type FollowPosition,
  type FollowRun,
  followStore,
} from "./follow.ts";
import { journalled, observeJournal } from "../journal.ts";
import { withObserve } from "../observe/mod.ts";
import { changeOf, journalEntry } from "../../tests/helpers/journal.ts";
import { backfillFts, ftsSearch, provisionFtsSearch } from "./fts5.ts";
import { compareUris, isSearch } from "./locator.ts";
import { backfillNeo4j, neo4jSearch, provisionNeo4jSearch } from "./neo4j.ts";
import { postingSearch } from "./posting-search.ts";
import { backfillPostings, indexing, type PostingLayout } from "./postings.ts";
import type { TextOf, TimeOf } from "./text.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const json = (value: unknown) => encoder.encode(JSON.stringify(value));

/** What the wire carries: a payload as JSON bytes, or null to delete. */
const asBytes = (outputs: Output[]): Output[] =>
  outputs.map((
    [uri, payload],
  ) => [uri, payload === null ? null : json(payload)]);

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A promise, or a failure naming what did not happen in time. `what` may be
 * a function, asked when the time is up, so the failure says how things
 * stood then.
 */
async function within<T>(
  p: Promise<T>,
  ms: number,
  what: string | (() => string),
): Promise<T> {
  let timer: number | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const said = typeof what === "function" ? what() : what;
          reject(new Error(`${said} did not happen in ${ms} ms`));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function memoryStore(): Promise<SaveClient> {
  const store = new MemoryStore();
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  return new SaveClient(mapToBytes, BYTES_ENTITY, store);
}

async function put(store: ProtocolInterfaceNode, outputs: Output[]) {
  const results = await store.receive(asBytes(outputs));
  const refused = results.find((r) => !r.accepted);
  if (refused) throw new Error(`the store refused: ${refused.error}`);
}

// ── the follower alone, against a target that records what it gets ──

const N = "mutable://app/n/";

/** A backfill that only lists: what it lists is logged, nothing indexed. */
function listingBackfill(store: ProtocolInterfaceNode, swept: string[]) {
  return async (run: FollowRun): Promise<FollowBackfillResult> => {
    const params = new URLSearchParams({
      fn: "find",
      limit: String(run.budget),
      format: "uris",
    });
    if (run.from !== undefined) params.set("cursor", run.from);
    const [[, page]] = await store.read([`${run.prefix}**?${params}`]);
    const answer = page as unknown[];
    const slot = answer[answer.length - 1] as [string, { next: unknown }];
    const uris = answer.slice(0, -1) as string[];
    swept.push(...uris);
    const done = uris.length === 0 || slot[1].next === null;
    return { mark: done ? null : uris[uris.length - 1], records: uris.length };
  };
}

interface Recorder {
  target: Pick<ProtocolInterfaceNode, "receive">;
  got: Output[];
  /** While set, receive waits for it. */
  gate: Promise<void> | null;
  /** Resolves when receive is next entered. */
  entered(): Promise<void>;
  /** Answer the next call for these URIs as refused. */
  refuse: Set<string>;
  onCall?: () => void;
}

function recorder(): Recorder {
  let enter: (() => void) | null = null;
  const r: Recorder = {
    got: [],
    gate: null,
    refuse: new Set(),
    entered: () => new Promise<void>((resolve) => (enter = resolve)),
    target: {
      async receive(outputs: Output[]): Promise<ReceiveResult[]> {
        r.onCall?.();
        const e = enter;
        enter = null;
        e?.();
        if (r.gate) await r.gate;
        return outputs.map(([uri, payload]) => {
          if (r.refuse.has(uri)) {
            r.refuse.delete(uri);
            return { accepted: false, error: "down for now" };
          }
          r.got.push([uri, payload]);
          return { accepted: true };
        });
      },
    },
  };
  return r;
}

function knobs(
  store: ProtocolInterfaceNode,
  target: Pick<ProtocolInterfaceNode, "receive">,
  extra: Partial<FollowOptions> = {},
): FollowOptions {
  return {
    store,
    prefix: N,
    target,
    backfill: listingBackfill(store, []),
    position: null,
    savePosition: () => Promise.resolve(),
    batch: 2,
    retry: 5,
    ...extra,
  };
}

const text = (payload: unknown) =>
  payload === null ? null : JSON.parse(decoder.decode(payload as Uint8Array));

Deno.test("follow - every knob is required; none has a default", async () => {
  const store = await memoryStore();
  const full = knobs(store, recorder().target);
  for (
    const key of [
      "store",
      "prefix",
      "target",
      "backfill",
      "position",
      "savePosition",
      "batch",
      "retry",
    ] as const
  ) {
    const partial: Partial<FollowOptions> = { ...full };
    delete partial[key];
    assertThrows(
      () => followStore(partial as FollowOptions),
      Error,
      key,
      `without ${key}`,
    );
  }
  for (const prefix of ["mutable://app/n", "mutable://app/*/", "a/:x/"]) {
    assertThrows(() => followStore({ ...full, prefix }), Error, "prefix");
  }
  assertThrows(() => followStore({ ...full, batch: 0 }), Error, "batch");
  // A resume point of another prefix, or a position of another shape.
  assertThrows(
    () =>
      followStore({
        ...full,
        position: {
          resume: "mutable://elsewhere/**?cursor=1",
          sweeping: false,
          sweepMark: null,
        },
      }),
    Error,
    "not a resume point",
  );
  assertThrows(
    () =>
      followStore({
        ...full,
        position: { cursor: "x" } as unknown as FollowPosition,
      }),
    Error,
    "position must be",
  );
});

Deno.test("follow - it subscribes before it sweeps: a write during the first run is not lost", async () => {
  const store = await memoryStore();
  await put(store, [[`${N}1`, "one"], [`${N}2`, "two"]]);
  const r = recorder();
  const swept: string[] = [];
  const list = listingBackfill(store, swept);
  let runs = 0;
  const f = followStore(knobs(store, r.target, {
    batch: 10,
    async backfill(run) {
      // Between the subscription and the sweep's own read of the store.
      if (runs++ === 0) {
        await put(store, [[`${N}9`, "nine"], [`${N}1`, null]]);
      }
      return await list(run);
    },
  }));
  await within(f.caughtUp(), 5000, "catching up");
  await f.stop();
  // The sweep read the store after both writes, and the drain hands on
  // what it saw: the new record, and the delete as [uri, null].
  assertEquals(swept, [`${N}2`, `${N}9`]);
  assertEquals(
    r.got.map(([uri, payload]) => [uri, text(payload)]),
    [[`${N}9`, "nine"], [`${N}1`, null]],
  );
});

Deno.test("follow - a change a later backfill run covers is not handed on again", async () => {
  const store = await memoryStore();
  await put(store, [1, 2, 3, 4, 5, 6].map((i) => [`${N}${i}`, `v${i}`]));
  const r = recorder();
  const swept: string[] = [];
  const list = listingBackfill(store, swept);
  let runs = 0;
  const f = followStore(knobs(store, r.target, {
    batch: 2,
    async backfill(run) {
      const out = await list(run);
      if (runs++ === 0) {
        // Seen during the first run, oldest first: 6, 5, 4, 3.
        for (const i of [6, 5, 4, 3]) await put(store, [[`${N}${i}`, `w${i}`]]);
      }
      return out;
    },
  }));
  await within(f.caughtUp(), 5000, "catching up");
  const lag = f.lag();
  await f.stop();
  // After the first run, the drain takes the two oldest (6, 5). The second
  // run began after 4 and 3 were seen and covers them, so they leave the
  // pending set without being handed on a second time.
  assertEquals(r.got.map(([uri]) => uri), [`${N}6`, `${N}5`]);
  assertEquals(swept, [1, 2, 3, 4, 5, 6].map((i) => `${N}${i}`));
  assertEquals(lag.indexed, 2);
  assertEquals(lag.pending, 0);
  assert(lag.inStep);
});

Deno.test("follow - from a mark, the sweep goes to the end and round to the mark", async () => {
  const store = await memoryStore();
  await put(store, [1, 2, 3, 4, 5, 6].map((i) => [`${N}${i}`, `v${i}`]));
  const swept: string[] = [];
  const list = listingBackfill(store, swept);
  const froms: (string | undefined)[] = [];
  const saved: FollowPosition[] = [];
  const f = followStore(knobs(store, recorder().target, {
    batch: 2,
    position: { resume: null, sweeping: true, sweepMark: `${N}3` },
    backfill: (run) => {
      froms.push(run.from);
      return list(run);
    },
    savePosition: (position) => {
      saved.push(position);
      return Promise.resolve();
    },
  }));
  await within(f.caughtUp(), 5000, "catching up");
  await f.stop();
  assertEquals(froms, [`${N}3`, `${N}5`, undefined, `${N}2`]);
  assertEquals(swept, [4, 5, 6, 1, 2, 3, 4].map((i) => `${N}${i}`));
  // Where the next circle would start; not sweeping once a circle is
  // complete. The emitter gives no resume point, so none is saved.
  assertEquals(
    saved.map((p) => [p.resume, p.sweeping, p.sweepMark]),
    [
      [null, true, `${N}3`],
      [null, true, `${N}5`],
      [null, true, null],
      [null, true, `${N}2`],
      [null, false, null],
    ],
  );
});

Deno.test("follow - lag counts what it has seen and not handed on, and how long it has waited", async () => {
  const store = await memoryStore();
  const r = recorder();
  const f = followStore(knobs(store, r.target, { batch: 10 }));
  await within(f.caughtUp(), 5000, "the first sweep");
  let lag = f.lag();
  assertEquals(
    [lag.observing, lag.inStep, lag.pending, lag.sweeping],
    [true, true, 0, false],
  );
  assertEquals(lag.oldestPendingMs, null);

  let open!: () => void;
  r.gate = new Promise((resolve) => (open = resolve));
  const entered = r.entered();
  await put(store, [[`${N}1`, "a"]]);
  await within(entered, 5000, "the first hand-on");
  await put(store, [[`${N}2`, "b"]]);
  await put(store, [[`${N}2`, "c"]]);
  await wait(30);
  lag = f.lag();
  // 1 is in the target's hands, 2 is pending once for its two writes.
  assertEquals(lag.pending, 2);
  assertEquals(lag.inStep, false);
  assert(lag.oldestPendingMs! >= 30, `oldest ${lag.oldestPendingMs}`);

  open();
  r.gate = null;
  await within(f.caughtUp(), 5000, "catching up");
  lag = f.lag();
  await f.stop();
  assertEquals([lag.pending, lag.inStep, lag.indexed], [0, true, 2]);
  assertEquals(
    r.got.map(([uri, payload]) => [uri, text(payload)]),
    [[`${N}1`, "a"], [`${N}2`, "c"]],
  );
  assertEquals(f.lag().observing, false);
});

Deno.test("follow - a change the target refuses stays pending and is tried again", async () => {
  const store = await memoryStore();
  const r = recorder();
  r.refuse.add(`${N}1`);
  const f = followStore(knobs(store, r.target));
  await within(f.caughtUp(), 5000, "the first sweep");
  const errors: (string | null)[] = [];
  r.onCall = () => errors.push(f.lag().lastError);
  await put(store, [[`${N}1`, "a"]]);
  await within(f.caughtUp(), 5000, "catching up");
  await f.stop();
  assertEquals(r.got.map(([uri]) => uri), [`${N}1`]);
  assertEquals(errors.length, 2);
  assertEquals(errors[0], null);
  assert(errors[1]?.includes("down for now"), String(errors[1]));
  assertEquals(f.lag().lastError, null);
});

Deno.test("follow - a subscription that ends is opened again, and the prefix swept again", async () => {
  const store = await memoryStore();
  await put(store, [[`${N}1`, "a"]]);
  let subscriptions = 0;
  const asked: string[] = [];
  const flaky: ProtocolInterfaceNode = {
    receive: (o) => store.receive(o),
    read: (l) => store.read(l),
    status: () => store.status(),
    observe(locators, signal) {
      asked.push(...locators);
      // The emitter refuses the cursor it is asked with first; then the
      // first bare stream ends at once, as a dropped connection would.
      if (locators[0].includes("?")) return store.observe(locators, signal);
      if (subscriptions++ === 0) {
        return {
          [Symbol.asyncIterator]: () => ({
            next: () =>
              Promise.resolve({ done: true as const, value: undefined }),
          }),
        };
      }
      return store.observe(locators, signal);
    },
  };
  const swept: string[] = [];
  const f = followStore(
    knobs(flaky, recorder().target, {
      backfill: listingBackfill(store, swept),
    }),
  );
  await within(f.caughtUp(), 5000, "catching up");
  const lag = f.lag();
  await f.stop();
  assertEquals(asked, [`${N}**?cursor=`, `${N}**`, `${N}**`]);
  assertEquals(subscriptions, 2);
  assertEquals([lag.resumable, lag.resume], [false, null]);
  assertEquals(swept.filter((uri) => uri === `${N}1`).length >= 2, true);
});

Deno.test("follow - alreadyKept writes nothing under its prefix and the rest to the store", async () => {
  const store = await memoryStore();
  await put(store, [[`${N}1`, "kept"]]);
  const node = alreadyKept(store, N);
  const results = await node.receive([
    [`${N}1`, json("stale copy")],
    ["mutable://app/index/1", json("posting")],
  ]);
  assertEquals(results.map((r) => r.accepted), [true, true]);
  const [[, one], [, posting]] = await store.read([
    `${N}1`,
    "mutable://app/index/1",
  ]);
  assertEquals(text(one), "kept");
  assertEquals(text(posting), "posting");
});

// ── each strategy kept in step by followers, held to the check ────────

/** One follower: what it follows, what it hands changes to, its backfill. */
interface Lane {
  prefix: string;
  target: Pick<ProtocolInterfaceNode, "receive">;
  backfill: (run: FollowRun) => Promise<FollowBackfillResult>;
}

/** A store, the node that answers searches, and the followers that feed it. */
interface Rig {
  store: ProtocolInterfaceNode;
  /** Answers `?search=` locators. */
  search: ProtocolInterfaceNode;
  lanes: Lane[];
  /**
   * Set: the store keeps a journal, and the followers observe `reader`, a
   * client nobody writes through, whose `observe` the journal supplies.
   * Writes go through `writers`, at once, each URI always through the
   * same one.
   */
  journal?: {
    reader: ProtocolInterfaceNode;
    writers: ProtocolInterfaceNode[];
  };
}

/** Searches to the search node, everything else to the store. */
async function route(rig: Rig, locators: string[]): Promise<Output[]> {
  const asks = locators.filter(isSearch);
  const plain = locators.filter((l) => !isSearch(l));
  const found = asks.length > 0 ? await rig.search.read(asks) : [];
  const kept = plain.length > 0 ? await rig.store.read(plain) : [];
  let s = 0;
  let p = 0;
  return locators.map((l) => isSearch(l) ? found[s++] : kept[p++]);
}

/**
 * How long a strategy check waits for one step: a catch-up, a stop, a
 * search, a teardown. Against a healthy backend each takes well under a
 * second. A step that takes this long has stalled, and the check fails
 * naming the step and the followers' lag; it does not hang.
 */
const STEP_MS = 30_000;

/** Followers over every lane, each keeping its mark in `marks`. */
class Fleet {
  followers: Follower[] = [];
  marks = new Map<string, string | null>();
  /** Each lane's position, as it saved it. */
  positions = new Map<string, FollowPosition>();
  /** Backfill runs per lane, since the fleet last started. */
  runs = new Map<string, number>();
  /** Calls to each lane's target, since the fleet last started. */
  handed = new Map<string, number>();
  /** Set: the fleet stops itself at its first hand-on, noting what is pending. */
  stopAtFirstHand = false;
  /** Set: the fleet stops itself after this many backfill runs of a lane. */
  stopAfterRuns = 0;
  stopped: Promise<void> | null = null;
  pendingAtStop = 0;
  private selfStopped: {
    resolve: () => void;
    reject: (e: unknown) => void;
  } | null = null;
  constructor(readonly rig: Rig, readonly batch: number) {}

  /** Resolves once the fleet stops itself; ask before `start`. */
  stopsItself(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.selfStopped = { resolve, reject };
    });
  }

  private stopItself(): void {
    const waiting = this.selfStopped;
    this.selfStopped = null;
    this.stopped = this.stop().then(
      () => waiting?.resolve(),
      (e) => waiting?.reject(e),
    );
  }

  /** Each follower's lag, for a failure to show how things stood. */
  lags(): string {
    return JSON.stringify(this.followers.map((f) => f.lag()));
  }

  start(): void {
    this.followers = this.rig.lanes.map((lane) => {
      this.runs.set(lane.prefix, 0);
      this.handed.set(lane.prefix, 0);
      return followStore({
        store: this.rig.journal?.reader ?? this.rig.store,
        position: this.positions.get(lane.prefix) ?? null,
        savePosition: (position: FollowPosition) => {
          this.positions.set(lane.prefix, position);
          this.marks.set(lane.prefix, position.sweepMark);
          return Promise.resolve();
        },
        prefix: lane.prefix,
        target: {
          receive: (outputs) => {
            this.handed.set(lane.prefix, this.handed.get(lane.prefix)! + 1);
            if (this.stopAtFirstHand && this.stopped === null) {
              this.pendingAtStop = this.pending();
              this.stopItself();
            }
            return lane.target.receive(outputs);
          },
        },
        backfill: async (run) => {
          const out = await lane.backfill(run);
          const runs = this.runs.get(lane.prefix)! + 1;
          this.runs.set(lane.prefix, runs);
          if (runs === this.stopAfterRuns && this.stopped === null) {
            this.stopItself();
          }
          return out;
        },
        batch: this.batch,
        retry: 20,
      });
    });
  }

  async stop(): Promise<void> {
    await within(
      Promise.all(this.followers.map((f) => f.stop())),
      STEP_MS,
      () => `the followers stopping (lag: ${this.lags()})`,
    );
    this.followers = [];
  }

  async caughtUp(): Promise<void> {
    await within(
      Promise.all(this.followers.map((f) => f.caughtUp())),
      STEP_MS,
      () => `the followers catching up (lag: ${this.lags()})`,
    );
  }

  pending(): number {
    return this.followers.reduce((n, f) => n + f.lag().pending, 0);
  }

  /** Sweeps begun, and backfill runs, by every follower since the start. */
  swept(): { sweeps: number; runs: number } {
    return {
      sweeps: this.followers.reduce((n, f) => n + f.lag().sweeps, 0),
      runs: [...this.runs.values()].reduce((n, r) => n + r, 0),
    };
  }
}

/** `route`, failing with the locators asked if it takes `STEP_MS`. */
function routeWithin(rig: Rig, locators: string[]): Promise<Output[]> {
  return within(
    route(rig, locators),
    STEP_MS,
    () => `reading ${locators.join(" ")}`,
  );
}

/** Write in small pieces, yielding between them, so followers interleave. */
async function trickle(store: ProtocolInterfaceNode, outputs: Output[]) {
  for (let i = 0; i < outputs.length; i += 7) {
    await put(store, outputs.slice(i, i + 7));
    await tick();
  }
}

/**
 * Write to the rig: to its store, or, when it keeps a journal, through all
 * its writers at once, each URI through the same writer every time, so
 * the writes to one URI keep their order.
 */
function writeTo(
  rig: Rig,
  outputs: Output[],
  how: (store: ProtocolInterfaceNode, outputs: Output[]) => Promise<void>,
): Promise<void> {
  const writers = rig.journal?.writers;
  if (writers === undefined) return how(rig.store, outputs);
  const share = (uri: string) => {
    let h = 0;
    for (let i = 0; i < uri.length; i++) h = (h * 31 + uri.charCodeAt(i)) >>> 0;
    return h % writers.length;
  };
  return Promise.all(
    writers.map((w, k) => how(w, outputs.filter(([uri]) => share(uri) === k))),
  ).then(() => {});
}

/**
 * The check, with writes going to the store only while followers run;
 * before a search is read, the followers catch up.
 */
function followed(rig: Rig, batch: number): {
  subject: SearchSubject;
  fleet: Fleet;
} {
  const fleet = new Fleet(rig, batch);
  fleet.start();
  return {
    fleet,
    subject: {
      write: (outputs) => writeTo(rig, outputs, trickle),
      async read(locators) {
        await fleet.caughtUp();
        return await routeWithin(rig, locators);
      },
    },
  };
}

/**
 * The check across a stop. `mode` says where the followers are stopped:
 *
 *   - `drain`: they follow the corpus as it is written, and are stopped
 *     with changes still pending;
 *   - `sweep`: the corpus is written with none running, they start and
 *     are stopped in the middle of their sweep, with a mark saved.
 *
 * Journal rigs only:
 *
 *   - `tail`: they follow the corpus as it is written, catch up and stop;
 *     the restart must resume from the journal with no sweep;
 *   - `compacted`: the same, over a journal that keeps fewer entries than
 *     the rewrites and deletes take, so the restart must sweep.
 *
 * Either way the rewrites and deletes are written with none running, and
 * a new fleet started from the saved marks must bring the index in step.
 */
type Mode = "drain" | "sweep" | "tail" | "compacted";

interface Seen {
  stoppedPending: number;
  marks: (string | null)[];
  touched: string[];
  /** Sweeps and backfill runs of the restarted fleet, once caught up. */
  restart: { sweeps: number; runs: number } | null;
}

function restarted(
  rig: Rig,
  batch: number,
  mode: Mode,
  seen: Seen,
): { subject: SearchSubject; fleet: Fleet } {
  const fleet = new Fleet(rig, batch);
  let writes = 0;
  let restarted = false;
  const subject: SearchSubject = {
    async write(outputs) {
      writes++;
      if (writes === 1 && mode === "drain") {
        fleet.stopAtFirstHand = true;
        const stopped = fleet.stopsItself();
        fleet.start();
        await writeTo(rig, outputs, put);
        await within(
          stopped,
          STEP_MS,
          () => `a first hand-on (lag: ${fleet.lags()})`,
        );
        fleet.stopAtFirstHand = false;
        fleet.stopped = null;
        seen.stoppedPending = fleet.pendingAtStop;
        return;
      }
      if (writes === 1 && (mode === "tail" || mode === "compacted")) {
        fleet.start();
        await writeTo(rig, outputs, trickle);
        await fleet.caughtUp();
        await fleet.stop();
        return;
      }
      if (writes === 1 && mode === "sweep") {
        await writeTo(rig, outputs, trickle);
        fleet.stopAfterRuns = 2;
        const stopped = fleet.stopsItself();
        fleet.start();
        await within(
          stopped,
          STEP_MS,
          () => `two backfill runs (lag: ${fleet.lags()})`,
        );
        fleet.stopAfterRuns = 0;
        fleet.stopped = null;
        seen.marks = [...fleet.marks.values()];
        return;
      }
      seen.touched.push(...outputs.map(([uri]) => uri));
      await writeTo(rig, outputs, trickle);
    },
    async read(locators) {
      const first = !restarted;
      if (first) {
        restarted = true;
        fleet.start();
      }
      await fleet.caughtUp();
      if (first) seen.restart = fleet.swept();
      return await routeWithin(rig, locators);
    },
  };
  return { subject, fleet };
}

/** The stretches a restart from these marks must not skip: both sides. */
function assertBothSides(marks: (string | null)[], touched: string[]) {
  const mark = marks.find((m) => m !== null);
  assert(mark !== undefined, "a mark was saved mid-sweep");
  assert(
    touched.some((uri) => compareUris(uri, mark) < 0) &&
      touched.some((uri) => compareUris(uri, mark) > 0),
    `writes after the stop land before and after ${mark}`,
  );
}

type MakeRig = (
  textOf: TextOf,
  timeOf: TimeOf,
) => Promise<Rig & { close?: () => Promise<void> | void }>;

/**
 * Run `check`, then stop the fleet and close the rig it made, each bounded.
 * When the check failed, its failure is the one reported: a teardown that
 * fails after it is logged, not thrown over it.
 */
async function thenTearDown<T>(
  check: () => Promise<T>,
  made: () => {
    rig: Awaited<ReturnType<MakeRig>> | undefined;
    fleet: Fleet | undefined;
  },
): Promise<T> {
  const tearDown = async () => {
    const { rig, fleet } = made();
    await fleet?.stop();
    await within(Promise.resolve(rig?.close?.()), STEP_MS, "closing the rig");
  };
  let result: T;
  try {
    result = await check();
  } catch (e) {
    await tearDown().catch((after) =>
      console.error(`and tearing down after it: ${(after as Error).message}`)
    );
    throw e;
  }
  await tearDown();
  return result;
}

/**
 * Run the checks of a strategy: live for each seed (none: skipped), then
 * across a stop in each of `modes`, on the first seed or `restartSeed`.
 */
async function checkStrategy(
  name: string,
  make: MakeRig,
  seeds: number[],
  batch: { live: number; sweep: number },
  orders: SearchOrder[],
  modes: Mode[] = ["drain", "sweep"],
  restartSeed = seeds[0],
) {
  for (const seed of seeds) {
    let rig: Awaited<ReturnType<MakeRig>> | undefined;
    let fleet: Fleet | undefined;
    const { found } = await thenTearDown(
      () =>
        searchConformance(async (textOf, timeOf) => {
          rig = await make(textOf, timeOf);
          const f = followed(rig, batch.live);
          fleet = f.fleet;
          return f.subject;
        }, { seed, globs: true, orders }),
      () => ({ rig, fleet }),
    );
    assert(found > 0, `${name} seed ${seed} found something`);
  }
  for (const mode of modes) {
    const seen: Seen = {
      stoppedPending: 0,
      marks: [],
      touched: [],
      restart: null,
    };
    let rig: Awaited<ReturnType<MakeRig>> | undefined;
    let fleet: Fleet | undefined;
    await thenTearDown(
      () =>
        searchConformance(async (textOf, timeOf) => {
          rig = await make(textOf, timeOf);
          const r = restarted(
            rig,
            mode === "sweep" ? batch.sweep : batch.live,
            mode,
            seen,
          );
          fleet = r.fleet;
          return r.subject;
        }, { seed: restartSeed, globs: true, orders }),
      () => ({ rig, fleet }),
    );
    if (mode === "drain") {
      assert(seen.stoppedPending > 0, `${name}: stopped with changes pending`);
    } else if (mode === "sweep") assertBothSides(seen.marks, seen.touched);
    else if (mode === "tail") {
      assertEquals(
        seen.restart,
        { sweeps: 0, runs: 0 },
        `${name}: the restart resumed from the journal without a sweep`,
      );
    } else {
      assert(
        seen.restart !== null && seen.restart.sweeps > 0 &&
          seen.restart.runs > 0,
        `${name}: the journal let go of the cursor, so the restart swept`,
      );
    }
  }
}

// FTS5 on an in-memory SQLite: one follower over the whole app.

function executorOf(db: Database): SqliteExecutor {
  let depth = 0;
  const executor: SqliteExecutor = {
    query(sql, args) {
      const rows = db.prepare(sql).all(...((args ?? []) as BindValue[]));
      return { rows: rows as Record<string, unknown>[] };
    },
    transaction(fn) {
      if (depth > 0) return fn(executor);
      depth++;
      db.exec("BEGIN");
      try {
        const out = fn(executor);
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      } finally {
        depth--;
      }
    },
  };
  return executor;
}

const APP = "mutable://app/";

const fts5Rig: MakeRig = async (textOf, timeOf) => {
  const db = new Database(":memory:");
  const executor = executorOf(db);
  const sqlite = new SqliteStore("t", executor);
  await sqlite.provisionEntity(sqlite.entitySupport(BYTES_ENTITY));
  provisionFtsSearch(executor, "t_search", { prefixes: [], times: true });
  const store = new SaveClient(mapToBytes, BYTES_ENTITY, sqlite);
  const options = {
    executor,
    textOf,
    timeOf,
    scope: [APP],
    table: "t_search",
    receive: "index" as const,
    deadlineMs: 30_000,
    batch: 40,
    cost: null,
  };
  return {
    store,
    search: ftsSearch(store, options),
    lanes: [{
      prefix: APP,
      target: ftsSearch(alreadyKept(store, APP), options),
      backfill: ({ from, budget }) =>
        backfillFts(store, options, { from, budget }),
    }],
    close: () => db.close(),
  };
};

// Postings on a memory store: one index per org, one follower per index.

const BY_ORG: PostingLayout = {
  scope: "mutable://app/orgs/{org}/",
  root: "mutable://app/search/{org}/notes",
  heads: [1, 2, 3],
  words: true,
};

const postingsRig: MakeRig = async (textOf) => {
  const store = await memoryStore();
  const options = { ...BY_ORG, textOf };
  return {
    store,
    search: postingSearch(store, { ...BY_ORG, keys: nodeKeys, page: 256 }),
    lanes: ["acme", "beta", "c"].map((org) => {
      const prefix = `mutable://app/orgs/${org}/`;
      return {
        prefix,
        target: indexing(alreadyKept(store, prefix), options),
        backfill: (run: FollowRun) => backfillPostings(store, options, run),
      };
    }),
  };
};

Deno.test("follow - FTS5 kept in step: while writing, and across a stop", async () => {
  await checkStrategy("fts5", fts5Rig, [1, 2, 3], { live: 16, sweep: 5 }, [
    "relevance",
    "recent",
  ]);
});

Deno.test("follow - postings kept in step: while writing, and across a stop", async () => {
  await checkStrategy("postings", postingsRig, [1, 2, 3], {
    live: 16,
    sweep: 3,
  }, []);
});

// ── The same, following the store's journal ───────────────────────────
//
// Two writer clients write at once, rewrites and deletes among their
// writes; the followers read the journal and the records through a third
// client that nobody writes through, so observe would show them nothing.

const JOURNAL_OF_APP = "mutable://ops/journal/app/";

function fts5JournalRig(retain: number): MakeRig {
  return async (textOf, timeOf) => {
    const db = new Database(":memory:");
    const executor = executorOf(db);
    const sqlite = new SqliteStore("t", executor);
    await sqlite.provisionEntity(sqlite.entitySupport(BYTES_ENTITY));
    provisionFtsSearch(executor, "t_search", { prefixes: [], times: true });
    const kept = journalled(sqlite, {
      journals: [{ scope: APP, prefix: JOURNAL_OF_APP }],
      entry: journalEntry,
      retain,
    });
    const writers = [0, 1].map(() =>
      new SaveClient(mapToBytes, BYTES_ENTITY, kept)
    );
    const plain = new SaveClient(mapToBytes, BYTES_ENTITY, kept);
    const reader = withObserve(
      plain,
      observeJournal({
        node: plain,
        journals: [{ scope: APP, prefix: JOURNAL_OF_APP }],
        changeOf,
        limit: 16,
        poll: 5,
        nudge: null,
      }),
    );
    const options = {
      executor,
      textOf,
      timeOf,
      scope: [APP],
      table: "t_search",
      receive: "index" as const,
      deadlineMs: 30_000,
      batch: 40,
      cost: null,
    };
    return {
      store: writers[0],
      search: ftsSearch(reader, options),
      lanes: [{
        prefix: APP,
        target: ftsSearch(alreadyKept(reader, APP), options),
        backfill: ({ from, budget }) =>
          backfillFts(reader, options, { from, budget }),
      }],
      journal: { reader, writers },
      close: () => db.close(),
    };
  };
}

function postingsJournalRig(retain: number): MakeRig {
  return async (textOf) => {
    const memory = new MemoryStore();
    await memory.provisionEntity(memory.entitySupport(BYTES_ENTITY));
    // One journal per org, beside the org's scope.
    const journals = [{
      scope: "mutable://app/orgs/{org}/",
      prefix: "mutable://ops/journal/{org}/",
    }];
    const kept = journalled(memory, { journals, entry: journalEntry, retain });
    const writers = [0, 1].map(() =>
      new SaveClient(mapToBytes, BYTES_ENTITY, kept)
    );
    const plain = new SaveClient(mapToBytes, BYTES_ENTITY, kept);
    const reader = withObserve(
      plain,
      observeJournal({
        node: plain,
        journals,
        changeOf,
        limit: 16,
        poll: 5,
        nudge: null,
      }),
    );
    const options = { ...BY_ORG, textOf };
    return {
      store: writers[0],
      search: postingSearch(reader, { ...BY_ORG, keys: nodeKeys, page: 256 }),
      lanes: ["acme", "beta", "c"].map((org) => {
        const prefix = `mutable://app/orgs/${org}/`;
        return {
          prefix,
          target: indexing(alreadyKept(reader, prefix), options),
          backfill: (run: FollowRun) => backfillPostings(reader, options, run),
        };
      }),
      journal: { reader, writers },
    };
  };
}

Deno.test("follow journal - FTS5 kept in step: two writers, a reader, across stops", async () => {
  await checkStrategy(
    "fts5 journal",
    fts5JournalRig(100_000),
    [1, 2, 3],
    { live: 16, sweep: 5 },
    ["relevance", "recent"],
    ["drain", "sweep", "tail"],
  );
  await checkStrategy(
    "fts5 journal, short",
    fts5JournalRig(3),
    [],
    { live: 16, sweep: 5 },
    ["relevance", "recent"],
    ["compacted"],
    1,
  );
});

Deno.test("follow journal - postings kept in step: two writers, a reader, across stops", async () => {
  await checkStrategy(
    "postings journal",
    postingsJournalRig(100_000),
    [1, 2, 3],
    { live: 16, sweep: 3 },
    [],
    ["drain", "sweep", "tail"],
  );
  await checkStrategy(
    "postings journal, short",
    postingsJournalRig(3),
    [],
    { live: 16, sweep: 3 },
    [],
    ["compacted"],
    1,
  );
});

// ── Elasticsearch and Neo4j, live ─────────────────────────────────────

const ES_URL = Deno.env.get("B3ND_ES_URL");
const NEO4J_URL = Deno.env.get("B3ND_NEO4J_URL");
/** Put before the test indexes' names, for a cluster shared with other runs. */
const ES_INDEX_PREFIX = Deno.env.get("B3ND_ES_INDEX_PREFIX") ?? "";

Deno.test({
  name: "follow - Elasticsearch kept in step: while writing, and across a stop",
  ignore: !ES_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const executor = fetchExecutor(ES_URL!);
    let n = 0;
    const made: string[] = [];
    const esRig: MakeRig = async (textOf) => {
      const index = `${ES_INDEX_PREFIX}follow-${
        Date.now().toString(36)
      }-${n++}`;
      made.push(index);
      await provisionElasticsearchSearch(executor, index);
      const store = await memoryStore();
      const options: ElasticsearchSearchOptions = {
        executor,
        index,
        textOf,
        covers: () => true,
        store,
        // A search right after a catch-up must see what was handed on, so
        // each `_bulk` refreshes before it answers. `"wait_for"` would also
        // see it, but it waits for the next scheduled refresh: about 1 s per
        // `_bulk`. The follower hands on in many small rounds (about 90 per
        // rig here, most of them for the writes a ranked paging makes
        // between its pages), so `"wait_for"` made this test take minutes,
        // which looked like a hang. `true` takes a few ms per `_bulk`.
        refresh: true,
        page: 256,
        deadlineMs: 30_000,
      };
      const search = elasticsearchSearch(options);
      return {
        store,
        search,
        lanes: [{
          prefix: APP,
          target: search,
          backfill: (run) => backfillElasticsearchSearch(store, options, run),
        }],
        close: () => executor.deleteIndex(index),
      };
    };
    try {
      await checkStrategy(
        "elasticsearch",
        esRig,
        [1],
        { live: 64, sweep: 20 },
        [
          "relevance",
        ],
      );
    } finally {
      for (const index of made) await executor.deleteIndex(index);
    }
  },
});

Deno.test({
  name: "follow - Neo4j kept in step: while writing, and across a stop",
  ignore: !NEO4J_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const executor = neo4jHttp(NEO4J_URL!);
    await provisionNeo4jSearch(executor);
    const neo4jRig: MakeRig = async (textOf) => {
      await executor.wipe();
      const store = await memoryStore();
      const search = neo4jSearch({
        executor,
        space: "follow",
        covers: () => true,
        textOf,
        store,
        page: 256,
        deadlineMs: 30_000,
      });
      return {
        store,
        search,
        lanes: [{
          prefix: APP,
          target: search,
          backfill: (run) => backfillNeo4j(store, search, run),
        }],
      };
    };
    await checkStrategy("neo4j", neo4jRig, [1, 2], { live: 32, sweep: 10 }, [
      "relevance",
    ]);
  },
});
