/**
 * @module
 * A follower keeps a search index in step with a store by following the
 * store's changes. Writers write to the store and return; the follower
 * reads what changed and hands it to the search node, seconds later.
 *
 *     const follower = followStore({
 *       store: records,                  // reads, and observes its writes
 *       prefix: "mutable://app/",
 *       target: search,                  // indexes what it receives
 *       backfill: (run) => backfillElasticsearchSearch(records, options, run),
 *       mark: await loadMark(),          // null the first time
 *       saveMark: (mark) => keepMark(mark),
 *       batch: 200,
 *       retry: 1000,
 *     });
 *     follower.lag();      // what it has seen and not yet indexed
 *     await follower.stop();
 *
 * ## Order: subscribe, sweep, drain
 *
 * 1. **Subscribe.** It observes `<prefix>**` first. From then on every
 *    write the store emits lands in a pending set, keyed by URI.
 * 2. **Sweep.** It runs the caller's `backfill` a `batch` at a time over
 *    the whole prefix, persisting the backfill's mark after each run. A
 *    write made before the subscription is in the store, so the sweep reads
 *    it; one made after is pending. Nothing falls between the two.
 * 3. **Drain.** It takes pending URIs, oldest first, reads each from the
 *    store as it is now, and hands the target `[uri, payload]`, or
 *    `[uri, null]` when the URI no longer reads. While a sweep runs, one
 *    batch is drained after each backfill run, so live writes do not wait
 *    for the sweep to end.
 *
 * A pending change is handed on once. It leaves the pending set when it is
 * drained, or when a backfill run that began after it was seen covers its
 * URI (that run read the store after the write), whichever comes first. Two
 * writes of one URI before it is drained are one pending change.
 *
 * ## The mark, and why a restart sweeps it all
 *
 * No store here keeps a log of its changes: a write made while no follower
 * was subscribed leaves nothing behind but the store's current state, and it
 * may lie anywhere under the prefix, before the mark as well as after it.
 * So the mark is where a sweep stands, not how far the changes were
 * followed. A follower started from a mark sweeps from the mark to the end
 * of the prefix, then from its head round to the mark: one full circle,
 * started where the last one stopped. A follower that keeps being stopped
 * mid-sweep still covers the whole prefix over its restarts, rather than
 * the head over and over. `saveMark(null)` means "start at the head"; it is
 * saved when a circle completes.
 *
 * ## What observe guarantees, store by store
 *
 * Every store in this package is observed through `SaveClient`, which emits
 * after the store's write or delete resolves, for writes made through that
 * same `SaveClient` object, in this process:
 *
 *   - not lossy within the process: each iterator buffers every event,
 *     without bound, until it is read;
 *   - not coalesced: one URI per yield, one yield per write or delete,
 *     repeats kept (the follower folds them by URI);
 *   - no replay: nothing written before the iterator's first `next()`;
 *   - blind to every other writer: another `SaveClient` over the same
 *     store, another process, or SQL run on the database emits nothing here.
 *
 * So the follower must share the `SaveClient` its writers write through.
 * Writes it cannot observe are found only by a sweep, which runs when it
 * starts or when its subscription breaks. The search nodes do not observe:
 * `elasticsearchSearch` yields nothing, `neo4jSearch` rejects; the
 * wrappers (`ftsSearch`, `indexing`, `searchable`, `postingSearch`) pass
 * `observe` to the node behind. A remote node's observe has the guarantees
 * of its transport, which this module does not check.
 *
 * ## Lag
 *
 * `lag()` reports what the follower can know: changes it has seen and not
 * yet handed on, and how long the oldest has waited since it was seen;
 * whether a sweep is running and how far it is. A change it never observed
 * is not in these numbers: until a sweep reaches it, it is invisible.
 *
 * ## Targets
 *
 * `target` is anything with `receive`. `elasticsearchSearch` and
 * `neo4jSearch` take it directly. `ftsSearch` and `indexing` write the
 * records to the node behind them before indexing them; behind a follower
 * that write must not happen (the store already holds the record, and a
 * stale copy would overwrite a newer one), so mount them over
 * `alreadyKept(store, prefix)`.
 */

import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
} from "@bandeira-tech/b3nd-core/types";
import { compareUris } from "./locator.ts";

/** One backfill run, as the follower asks for it. */
export interface FollowRun {
  /** The follower's prefix. */
  prefix: string;
  /** Go on after this URI; absent: from the head of the prefix. */
  from?: string;
  /** Records to list in this run: the follower's `batch`. */
  budget: number;
}

/** What a backfill run says it did: every `backfill*` answers this shape. */
export interface FollowBackfillResult {
  /** The last URI done; null once the prefix is done. */
  mark: string | null;
  /** Records listed from the store in this run. */
  records: number;
  /** Index entries taken out because the store no longer holds them. */
  removed?: number;
}

export interface FollowOptions {
  /** The node whose changes are followed: read, and observe. */
  store: Pick<ProtocolInterfaceNode, "read" | "observe">;
  /**
   * What is followed: URIs under this prefix, observed as `<prefix>**`.
   * Ends in "/", and holds no wildcard.
   */
  prefix: string;
  /** Where changes are handed: the search node, or its writer. */
  target: Pick<ProtocolInterfaceNode, "receive">;
  /**
   * Brings the index in step over a stretch of the prefix, a budget at a
   * time: the strategy's `backfill*`, bound to its store and options.
   */
  backfill: (run: FollowRun) => Promise<FollowBackfillResult>;
  /** Where the last sweep stood, as `saveMark` kept it; null: the head. */
  mark: string | null;
  /** Keep the sweep's mark, so a restart starts its sweep there. */
  saveMark: (mark: string | null) => Promise<void>;
  /** URIs read and handed on per round, and records per backfill run. */
  batch: number;
  /** Milliseconds to wait after a round fails before trying again. */
  retry: number;
}

/** What the follower knows about how far behind the index is. */
export interface FollowLag {
  /** True while its subscription to the store is open. */
  observing: boolean;
  /** Distinct URIs seen changing and not yet handed on. */
  pending: number;
  /** How long the oldest of them has waited since it was seen; null: none. */
  oldestPendingMs: number | null;
  /** True while a sweep is running: unobserved changes may be unindexed. */
  sweeping: boolean;
  /** Where the sweep stands: the last URI done; null: at the head. */
  sweepMark: string | null;
  /** Records the running sweep has listed so far. */
  sweepRecords: number;
  /** How long the running sweep has run; null: none is running. */
  sweepMs: number | null;
  /**
   * Observing, no sweep running, nothing pending: every change it saw is
   * indexed. Says nothing of changes it could not observe.
   */
  inStep: boolean;
  /** Changes handed on and accepted since it started. */
  indexed: number;
  /** The last failure, until a round succeeds; null: none. */
  lastError: string | null;
}

export interface Follower {
  /** A snapshot of what is behind. */
  lag(): FollowLag;
  /**
   * Resolves the next time the follower is in step (see `FollowLag`) with
   * every change its subscription has delivered by then; rejects if it is
   * stopped first.
   */
  caughtUp(): Promise<void>;
  /**
   * Stop after the step in hand. What is pending is dropped: the next
   * follower's sweep finds it. The mark saved last is where it starts.
   */
  stop(): Promise<void>;
}

/** A change seen and not yet handed on. */
interface Seen {
  /** The sequence number of the latest event for the URI. */
  seq: number;
  /** When the earliest event not yet handed on was seen. */
  at: number;
}

interface Sweep {
  /** Where the circle started; null: the head. */
  start: string | null;
  /** The last URI done; null: the head. */
  at: string | null;
  /** True once the run from `start` reached the end and went on from the head. */
  wrapped: boolean;
  records: number;
  began: number;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function settle(options: FollowOptions) {
  const who = "followStore";
  const o = options ?? ({} as FollowOptions);
  const store = o.store;
  if (
    !store || typeof store.read !== "function" ||
    typeof store.observe !== "function"
  ) {
    throw new Error(`${who}: store is required, with read and observe`);
  }
  if (!o.target || typeof o.target.receive !== "function") {
    throw new Error(`${who}: target is required, with receive`);
  }
  const { prefix } = o;
  if (typeof prefix !== "string" || !prefix.endsWith("/")) {
    throw new Error(`${who}: prefix is required and ends in "/": ${prefix}`);
  }
  if (/[*?#{]/.test(prefix) || prefix.split("/").some((s) => s[0] === ":")) {
    throw new Error(
      `${who}: prefix must be literal, with no wildcard and no segment starting ":": ${prefix}`,
    );
  }
  if (typeof o.backfill !== "function") {
    throw new Error(`${who}: backfill is required`);
  }
  if (o.mark === undefined) {
    throw new Error(`${who}: mark is required (null: sweep from the head)`);
  }
  if (o.mark !== null && typeof o.mark !== "string") {
    throw new Error(`${who}: mark must be a URI or null: ${o.mark}`);
  }
  if (typeof o.saveMark !== "function") {
    throw new Error(`${who}: saveMark is required`);
  }
  if (!Number.isInteger(o.batch) || o.batch < 1) {
    throw new Error(`${who}: batch must be a whole number above 0: ${o.batch}`);
  }
  if (typeof o.retry !== "number" || !(o.retry >= 0)) {
    throw new Error(
      `${who}: retry must be milliseconds, 0 or more: ${o.retry}`,
    );
  }
  return o;
}

/**
 * Follow `store` under `prefix` and hand what changes to `target`. It
 * starts at once: subscribe, sweep from `mark` round to it, then drain
 * what was seen. See the module comment for the order and the guarantees.
 */
export function followStore(options: FollowOptions): Follower {
  const o = settle(options);
  const { prefix, batch } = o;
  const stopping = new AbortController();
  const { signal } = stopping;

  const pending = new Map<string, Seen>();
  /** Taken out of `pending` for the round in hand. */
  const inFlight = new Map<string, Seen>();
  let seq = 0;
  let observing = false;
  let broken = false;
  let indexed = 0;
  let lastError: string | null = null;
  let sweep: Sweep | null = null;
  let waiters: { resolve: () => void; reject: (e: Error) => void }[] = [];

  let wake: (() => void) | null = null;
  const poke = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  signal.addEventListener("abort", poke, { once: true });

  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });

  function newSweep(start: string | null): Sweep {
    return {
      start,
      at: start,
      wrapped: start === null,
      records: 0,
      began: Date.now(),
    };
  }

  function note(uri: string): void {
    if (typeof uri !== "string" || !uri.startsWith(prefix)) return;
    seq++;
    const had = pending.get(uri);
    pending.set(uri, { seq, at: had?.at ?? Date.now() });
    poke();
  }

  /** Put back what a round did not hand on, keeping the earliest sighting. */
  function restore(uri: string, seen: Seen): void {
    const now = pending.get(uri);
    pending.set(
      uri,
      now === undefined ? seen : {
        seq: Math.max(now.seq, seen.seq),
        at: Math.min(now.at, seen.at),
      },
    );
  }

  /**
   * Open the subscription. Its first `next()` is asked before this
   * returns: an async generator such as `SaveClient.observe` registers
   * its listener then, so writes from here on are seen.
   */
  function subscribe(): void {
    const iterator = o.store.observe([`${prefix}**`], signal)
      [Symbol.asyncIterator]();
    observing = true;
    broken = false;
    let next = iterator.next();
    (async () => {
      try {
        for (;;) {
          const step = await next;
          if (step.done) break;
          for (const uri of step.value) note(uri);
          next = iterator.next();
        }
      } catch (e) {
        if (!signal.aborted) lastError = `observe: ${describe(e)}`;
      } finally {
        observing = false;
        // A stream that ends while the follower runs may have lost events:
        // subscribe again and sweep again.
        if (!signal.aborted) {
          broken = true;
          poke();
        }
      }
    })();
  }

  /** One backfill run of the sweep. */
  async function sweepStep(s: Sweep): Promise<void> {
    const from = s.at;
    const before = seq;
    const run: FollowRun = { prefix, budget: batch };
    if (from !== null) run.from = from;
    const result = await o.backfill(run);
    if (
      result === null || typeof result !== "object" ||
      (result.mark !== null && typeof result.mark !== "string")
    ) {
      throw new Error(
        `backfill answered ${JSON.stringify(result)}, not { mark, records }`,
      );
    }
    const to = result.mark;
    // Changes seen before this run began, inside what it covered: the run
    // read the store after them, so they are in step.
    for (const [uri, seen] of pending) {
      if (
        seen.seq <= before &&
        (from === null || compareUris(uri, from) > 0) &&
        (to === null || compareUris(uri, to) <= 0)
      ) pending.delete(uri);
    }
    s.records += Number(result.records) || 0;
    let done = false;
    if (to === null) {
      if (s.wrapped) done = true;
      else {
        s.wrapped = true;
        s.at = null;
      }
    } else if (s.wrapped && s.start !== null && compareUris(to, s.start) >= 0) {
      done = true;
    } else s.at = to;
    if (done) sweep = null;
    await o.saveMark(done ? null : s.at);
  }

  /** Read up to `batch` pending URIs and hand them on. False: it failed. */
  async function drainStep(): Promise<boolean> {
    const uris: string[] = [];
    for (const [uri, seen] of pending) {
      if (uris.length >= batch) break;
      uris.push(uri);
      inFlight.set(uri, seen);
    }
    for (const uri of uris) pending.delete(uri);
    const putBack = (which: string[]) => {
      for (const uri of which) restore(uri, inFlight.get(uri)!);
    };
    try {
      const now = new Map<string, unknown>();
      for (const [uri, payload] of await o.store.read(uris)) {
        now.set(uri, payload);
      }
      const outputs: Output[] = uris.map((uri) => {
        const payload = now.get(uri);
        return [
          uri,
          payload === undefined || payload === null ? null : payload,
        ];
      });
      let results: ReceiveResult[];
      try {
        results = await o.target.receive(outputs);
      } catch (e) {
        putBack(uris);
        lastError = `target: ${describe(e)}`;
        return false;
      }
      const refused: string[] = [];
      let error: string | undefined;
      uris.forEach((uri, i) => {
        if (results[i]?.accepted) indexed++;
        else {
          refused.push(uri);
          error ??= `target refused ${uri}: ${
            results[i]?.error ?? "no answer"
          }`;
        }
      });
      putBack(refused);
      if (error !== undefined) {
        lastError = error;
        return false;
      }
      return true;
    } catch (e) {
      putBack(uris);
      lastError = `store: ${describe(e)}`;
      return false;
    } finally {
      inFlight.clear();
    }
  }

  function inStep(): boolean {
    return observing && !broken && sweep === null && pending.size === 0 &&
      inFlight.size === 0;
  }

  function release(): void {
    if (!inStep() || waiters.length === 0) return;
    const ready = waiters;
    waiters = [];
    for (const w of ready) w.resolve();
  }

  async function loop(): Promise<void> {
    subscribe();
    sweep = newSweep(o.mark);
    while (!signal.aborted) {
      if (broken) {
        await pause(o.retry);
        if (signal.aborted) break;
        subscribe();
        sweep = newSweep(sweep?.at ?? null);
      }
      let failed = false;
      if (sweep !== null) {
        try {
          await sweepStep(sweep);
          lastError = null;
        } catch (e) {
          lastError = `backfill: ${describe(e)}`;
          failed = true;
        }
      }
      if (signal.aborted) break;
      if (pending.size > 0) {
        if (await drainStep()) {
          if (!failed) lastError = null;
        } else failed = true;
      }
      if (failed) {
        await pause(o.retry);
        continue;
      }
      release();
      if (sweep === null && pending.size === 0 && !broken) {
        await new Promise<void>((resolve) => {
          if (signal.aborted || pending.size > 0 || broken) resolve();
          else wake = resolve;
        });
      }
    }
  }

  const running = loop();

  return {
    lag(): FollowLag {
      const now = Date.now();
      let oldest: number | null = null;
      const uris = new Set<string>();
      for (const map of [pending, inFlight]) {
        for (const [uri, seen] of map) {
          uris.add(uri);
          if (oldest === null || seen.at < oldest) oldest = seen.at;
        }
      }
      return {
        observing,
        pending: uris.size,
        oldestPendingMs: oldest === null ? null : now - oldest,
        sweeping: sweep !== null,
        sweepMark: sweep?.at ?? null,
        sweepRecords: sweep?.records ?? 0,
        sweepMs: sweep === null ? null : now - sweep.began,
        inStep: inStep(),
        indexed,
        lastError,
      };
    },

    async caughtUp(): Promise<void> {
      // Let what the store has already emitted reach the pending set: an
      // observe stream hands its queue over in microtasks.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (signal.aborted) throw new Error("the follower is stopped");
      await new Promise<void>((resolve, reject) => {
        waiters.push({ resolve, reject });
        release();
      });
    },

    async stop(): Promise<void> {
      stopping.abort();
      await running;
      const left = waiters;
      waiters = [];
      for (const w of left) w.reject(new Error("the follower is stopped"));
    },
  };
}

/**
 * The node to mount `ftsSearch` or `indexing` over when a follower feeds
 * them. They write each record to the node behind before they index it;
 * a follower hands them records it has just read from the store, which
 * the store already holds, and a copy written back could overwrite a newer
 * write. So an output under `prefix` is answered accepted and not
 * written. Any other output (a posting, a leaf) is written to `store`.
 * Reads and observe go to `store`.
 *
 * Only for a follower's target: a writer that wrote through it would lose
 * every record under `prefix`.
 */
export function alreadyKept(
  store: ProtocolInterfaceNode,
  prefix: string,
): ProtocolInterfaceNode {
  if (!store || typeof store.receive !== "function") {
    throw new Error("alreadyKept: store is required");
  }
  if (typeof prefix !== "string" || prefix.length === 0) {
    throw new Error("alreadyKept: prefix is required");
  }
  return {
    async receive(outputs: Output[]): Promise<ReceiveResult[]> {
      const results: ReceiveResult[] = new Array(outputs.length);
      const through: Output[] = [];
      const at: number[] = [];
      outputs.forEach((output, i) => {
        const [uri] = output;
        if (typeof uri === "string" && uri.startsWith(prefix)) {
          results[i] = { accepted: true };
        } else {
          at.push(i);
          through.push(output);
        }
      });
      if (through.length > 0) {
        const got = await store.receive(through);
        at.forEach((i, k) => {
          results[i] = got[k] ?? { accepted: false, error: "no answer" };
        });
      }
      return results;
    },
    read: (locators) => store.read(locators),
    observe: (locators, signal) => store.observe(locators, signal),
    async status() {
      const status = await store.status();
      return {
        ...status,
        details: {
          ...(status.details ?? {}),
          alreadyKept:
            `receive takes outputs under ${prefix} as already kept and does not write them`,
        },
      };
    },
  };
}
