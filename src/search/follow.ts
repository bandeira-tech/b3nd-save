/**
 * @module
 * A follower keeps a search index in step with a store by following the
 * store's changes. Writers write to the store and return; the follower
 * reads what changed and hands it to the search node, seconds later.
 *
 * It learns what changed from one of two sources, named by `source`:
 *
 *   - `"observe"`: the `SaveClient` its writers write through, in this
 *     process. Every start sweeps the whole prefix.
 *   - `"journal"`: the store's journal (`../journal.ts`), read with ordinary
 *     reads from a saved cursor. It sees writes from every client and every
 *     process, and a restart resumes from the cursor (see "Following a
 *     journal" below).
 *
 *     const follower = followStore({
 *       source: "observe",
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
 * ## Following a journal
 *
 * With `source: "journal"` the pending set is filled by tailing the
 * journal (`tailJournal`: a listing of `journal.prefix` after the cursor,
 * `batch` entries at a time, every `journal.poll` ms once it has reached
 * the newest), each entry's changed URI read with `journal.changeOf`. The
 * drain is the same. What it saves is one `JournalPosition`: the cursor up
 * to which every change is handed on, and whether a sweep is owed and
 * where it stands. Where it starts:
 *
 *   - **no position**: at the journal's newest entry, with a sweep of the
 *     whole prefix. A change after that entry is in the journal; one
 *     before it is in the store, where the sweep reads it. The position is
 *     saved before the first backfill run.
 *   - **a position**: at its cursor, with no sweep, unless the journal no
 *     longer holds the entry after it (retention let it go: `compacted`)
 *     or holds nothing as far as it (a journal that was cleared: `reset`);
 *     either way it sweeps the whole prefix from the head, the journal read
 *     from the oldest entry it still holds.
 *   - **a position with a sweep owed**: the sweep goes on from its mark to
 *     the end, once. Not round to the head: whatever changed behind the
 *     mark since the sweep began is in the journal after the cursor.
 *
 * A gap met while running (the follower fell behind retention) starts a
 * sweep of everything the same way. A journal's numbers are gap-free (see
 * `../journal.ts`), so a gap only ever means entries let go, never a write
 * still in flight. The cursor moves only when nothing tailed is pending,
 * so a restart may hand a change on again; it never skips one.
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
 * whether a sweep is running, why, and how far it is. A change it never
 * observed is not in these numbers: until a sweep reaches it, it is
 * invisible. Under a journal it also reports its cursor; what has been
 * journalled past it is not counted until it is tailed.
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
import {
  journalHead,
  journalStart,
  seqKey,
  seqOf,
  tailJournal,
} from "../journal.ts";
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

interface FollowCommon {
  /**
   * What is followed: URIs under this prefix. Ends in "/", and holds no
   * wildcard.
   */
  prefix: string;
  /** Where changes are handed: the search node, or its writer. */
  target: Pick<ProtocolInterfaceNode, "receive">;
  /**
   * Brings the index in step over a stretch of the prefix, a budget at a
   * time: the strategy's `backfill*`, bound to its store and options.
   */
  backfill: (run: FollowRun) => Promise<FollowBackfillResult>;
  /** URIs read and handed on per round, and records per backfill run. */
  batch: number;
  /** Milliseconds to wait after a round fails before trying again. */
  retry: number;
}

/**
 * Follow what one `SaveClient` emits, in this process. Every start sweeps
 * the whole prefix (see the module comment).
 */
export interface FollowObserveOptions extends FollowCommon {
  source: "observe";
  /** The node whose changes are followed: read, and observe `<prefix>**`. */
  store: Pick<ProtocolInterfaceNode, "read" | "observe">;
  /** Where the last sweep stood, as `saveMark` kept it; null: the head. */
  mark: string | null;
  /** Keep the sweep's mark, so a restart starts its sweep there. */
  saveMark: (mark: string | null) => Promise<void>;
}

/** The journal a follower tails (see `../journal.ts`). */
export interface FollowJournal {
  /** The journal's prefix, as `store` reads it: ends in "/". */
  prefix: string;
  /**
   * The URI an entry says changed, read from the entry as `store` answers
   * it: the inverse of the journal's `entry`.
   */
  changeOf: (entry: Output) => string;
  /** Milliseconds between tails once one has reached the newest entry. */
  poll: number;
}

/** Where a journal follower stands, as it saves it, all in one piece. */
export interface JournalPosition {
  /**
   * The journal entry up to which every change is handed on, or
   * `journalStart(prefix)`.
   */
  cursor: string;
  /** True while a sweep is owed: one ran and has not reached the end. */
  sweeping: boolean;
  /** Where that sweep stands: the last URI done; null: at the head. */
  sweepMark: string | null;
}

/**
 * Follow the store's journal: writes from any client and any process,
 * resumed from a cursor. A start sweeps only the first time, when the
 * journal no longer holds the cursor (retention), or to finish a sweep
 * that was stopped.
 */
export interface FollowJournalOptions extends FollowCommon {
  source: "journal";
  /** The node the records and the journal are read from. */
  store: Pick<ProtocolInterfaceNode, "read">;
  journal: FollowJournal;
  /** Where it stood, as `savePosition` kept it; null: never followed. */
  position: JournalPosition | null;
  /** Keep the position, so a restart resumes from it. */
  savePosition: (position: JournalPosition) => Promise<void>;
}

export type FollowOptions = FollowObserveOptions | FollowJournalOptions;

/** What the follower knows about how far behind the index is. */
export interface FollowLag {
  /** What it follows: one client's observe, or the store's journal. */
  source: "observe" | "journal";
  /** True while its subscription to the store is open (observe only). */
  observing: boolean;
  /**
   * Journal only: the entry up to which every change is handed on, as
   * last saved; null under observe.
   */
  cursor: string | null;
  /** Sweeps begun since it started. */
  sweeps: number;
  /**
   * Why the running sweep runs: `start` (observe: every start; journal:
   * the first), `resumed` (one stopped before its end), `compacted` (the
   * journal no longer held the cursor), `reset` (the journal is behind the
   * cursor), `resubscribed` (observe: the subscription broke); null: none.
   */
  sweepCause: SweepCause | null;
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
   * Observe: observing, no sweep running, nothing pending: every change
   * it saw is indexed; says nothing of changes it could not observe.
   * Journal: no sweep running, nothing pending, and its last tail reached
   * the newest entry: every change journalled by then is indexed.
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

export type SweepCause =
  | "start"
  | "resumed"
  | "compacted"
  | "reset"
  | "resubscribed";

interface Sweep {
  /** Where the sweep started; null: the head. */
  start: string | null;
  /**
   * True: from `start` to the end, once (journal: what came before `start`
   * since the cursor is in the journal). False: the end and round to
   * `start` (observe).
   */
  once: boolean;
  cause: SweepCause;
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

function literalPrefix(who: string, what: string, prefix: unknown): string {
  if (typeof prefix !== "string" || !prefix.endsWith("/")) {
    throw new Error(`${who}: ${what} is required and ends in "/": ${prefix}`);
  }
  if (/[*?#{]/.test(prefix) || prefix.split("/").some((s) => s[0] === ":")) {
    throw new Error(
      `${who}: ${what} must be literal, with no wildcard and no segment starting ":": ${prefix}`,
    );
  }
  return prefix;
}

function settle(options: FollowOptions): FollowOptions {
  const who = "followStore";
  const o = options ?? ({} as FollowOptions);
  if (o.source !== "observe" && o.source !== "journal") {
    throw new Error(
      `${who}: source is required: "observe" or "journal": ${
        (o as { source?: unknown }).source
      }`,
    );
  }
  const store = o.store as Partial<ProtocolInterfaceNode> | undefined;
  if (!store || typeof store.read !== "function") {
    throw new Error(`${who}: store is required, with read`);
  }
  if (o.source === "observe" && typeof store.observe !== "function") {
    throw new Error(`${who}: store is required, with read and observe`);
  }
  if (!o.target || typeof o.target.receive !== "function") {
    throw new Error(`${who}: target is required, with receive`);
  }
  const prefix = literalPrefix(who, "prefix", o.prefix);
  if (typeof o.backfill !== "function") {
    throw new Error(`${who}: backfill is required`);
  }
  if (o.source === "observe") {
    if (o.mark === undefined) {
      throw new Error(`${who}: mark is required (null: sweep from the head)`);
    }
    if (o.mark !== null && typeof o.mark !== "string") {
      throw new Error(`${who}: mark must be a URI or null: ${o.mark}`);
    }
    if (typeof o.saveMark !== "function") {
      throw new Error(`${who}: saveMark is required`);
    }
  } else {
    const j = o.journal;
    if (!j || typeof j !== "object") {
      throw new Error(`${who}: journal is required`);
    }
    const at = literalPrefix(who, "journal.prefix", j.prefix);
    if (at.startsWith(prefix)) {
      throw new Error(
        `${who}: journal.prefix ${at} lies inside the prefix it follows`,
      );
    }
    if (typeof j.changeOf !== "function") {
      throw new Error(`${who}: journal.changeOf is required`);
    }
    if (typeof j.poll !== "number" || !(j.poll >= 0)) {
      throw new Error(
        `${who}: journal.poll must be milliseconds, 0 or more: ${j.poll}`,
      );
    }
    if (o.position === undefined) {
      throw new Error(`${who}: position is required (null: never followed)`);
    }
    if (o.position !== null) {
      const p = o.position;
      if (
        typeof p !== "object" || typeof p.sweeping !== "boolean" ||
        (p.sweepMark !== null && typeof p.sweepMark !== "string")
      ) {
        throw new Error(
          `${who}: position must be { cursor, sweeping, sweepMark } or null: ${
            JSON.stringify(p)
          }`,
        );
      }
      seqOf(at, p.cursor);
    }
    if (typeof o.savePosition !== "function") {
      throw new Error(`${who}: savePosition is required`);
    }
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
 * starts at once. Observe: subscribe, sweep from `mark` round to it, then
 * drain what was seen. Journal: resume from `position`, sweeping only when
 * it must, then tail and drain. See the module comment for the order and
 * the guarantees.
 */
export function followStore(options: FollowOptions): Follower {
  const o = settle(options);
  const { prefix, batch } = o;
  const journal = o.source === "journal" ? o : null;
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
  let sweeps = 0;
  let waiters: {
    resolve: () => void;
    reject: (e: Error) => void;
    /** Journal: the tail that must reach the end before this resolves. */
    tail: number;
  }[] = [];

  // Journal only. `tailed` is the furthest entry read into `pending`;
  // `safe` the furthest up to which every change is handed on.
  let tailed = "";
  let safe = "";
  let atEnd = false;
  /** Tails begun, and the last one of them that reached the newest entry. */
  let tails = 0;
  let endedTail = 0;
  let saved: string | null = null;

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

  /** `pause`, cut short by `poke` too. */
  const nap = (ms: number) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        if (wake === done) wake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
      wake = done;
    });

  function newSweep(
    start: string | null,
    once: boolean,
    cause: SweepCause,
  ): Sweep {
    sweeps++;
    return {
      start,
      once,
      cause,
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
  function subscribe(store: Pick<ProtocolInterfaceNode, "observe">): void {
    const iterator = store.observe([`${prefix}**`], signal)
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

  /** Journal: keep where it stands, when that has moved. */
  async function persist(): Promise<void> {
    if (journal === null) return;
    const position: JournalPosition = {
      cursor: safe,
      sweeping: sweep !== null,
      sweepMark: sweep?.at ?? null,
    };
    const key = JSON.stringify(position);
    if (key === saved) return;
    await journal.savePosition(position);
    saved = key;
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
      if (s.wrapped || s.once) done = true;
      else {
        s.wrapped = true;
        s.at = null;
      }
    } else if (
      !s.once && s.wrapped && s.start !== null &&
      compareUris(to, s.start) >= 0
    ) {
      done = true;
    } else s.at = to;
    if (sweep === s && done) sweep = null;
    if (journal !== null) await persist();
    else await (o as FollowObserveOptions).saveMark(done ? null : s.at);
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
    const quiet = sweep === null && pending.size === 0 && inFlight.size === 0;
    return journal === null ? quiet && observing && !broken : quiet && atEnd;
  }

  function release(): void {
    if (!inStep() || waiters.length === 0) return;
    const ready = waiters.filter((w) => endedTail >= w.tail);
    if (ready.length === 0) return;
    waiters = waiters.filter((w) => endedTail < w.tail);
    for (const w of ready) w.resolve();
  }

  async function observeLoop(o: FollowObserveOptions): Promise<void> {
    subscribe(o.store);
    sweep = newSweep(o.mark, false, "start");
    while (!signal.aborted) {
      if (broken) {
        await pause(o.retry);
        if (signal.aborted) break;
        subscribe(o.store);
        sweep = newSweep(sweep?.at ?? null, false, "resubscribed");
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

  /** Journal: sweep the whole prefix, the journal read from `cursor` on. */
  function sweepFrom(cursor: string, cause: SweepCause): void {
    tailed = safe = cursor;
    atEnd = false;
    sweep = newSweep(null, true, cause);
  }

  /**
   * Journal: where to start. The first time, at the journal's newest entry
   * with a sweep of everything (whatever changes after that entry is in
   * the journal). Then at the saved cursor, unless the journal no longer
   * holds the entry after it or is behind it, which takes a sweep too.
   */
  async function open(o: FollowJournalOptions): Promise<void> {
    const j = o.journal;
    const p = o.position;
    if (p === null) {
      const head = await journalHead(o.store, j.prefix);
      sweepFrom(head ?? journalStart(j.prefix), "start");
    } else {
      const page = await tailJournal(o.store, {
        prefix: j.prefix,
        after: p.cursor,
        limit: 1,
      });
      let reset = false;
      if (page.continuous && page.entries.length === 0) {
        const head = await journalHead(o.store, j.prefix);
        reset = (head === null ? 0 : seqOf(j.prefix, head)) <
          seqOf(j.prefix, p.cursor);
        if (reset) sweepFrom(head ?? journalStart(j.prefix), "reset");
      }
      if (!page.continuous) {
        const first = seqOf(j.prefix, page.entries[0][0]);
        sweepFrom(seqKey(j.prefix, first - 1), "compacted");
      } else if (!reset) {
        tailed = safe = p.cursor;
        sweep = p.sweeping ? newSweep(p.sweepMark, true, "resumed") : null;
      }
    }
    await persist();
  }

  /** Journal: read one page of entries into the pending set. */
  async function tailStep(o: FollowJournalOptions): Promise<void> {
    const j = o.journal;
    const tail = ++tails;
    const page = await tailJournal(o.store, {
      prefix: j.prefix,
      after: tailed,
      limit: batch,
    });
    if (!page.continuous) {
      // The journal let go of entries before this follower read them:
      // what changed then is known only to a sweep of everything.
      const first = seqOf(j.prefix, page.entries[0][0]);
      sweepFrom(seqKey(j.prefix, first - 1), "compacted");
    }
    for (const entry of page.entries) note(j.changeOf(entry));
    tailed = page.last;
    atEnd = page.end;
    if (page.end) endedTail = tail;
  }

  async function journalLoop(o: FollowJournalOptions): Promise<void> {
    while (!signal.aborted) {
      try {
        await open(o);
        lastError = null;
        break;
      } catch (e) {
        lastError = `journal: ${describe(e)}`;
        await pause(o.retry);
      }
    }
    while (!signal.aborted) {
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
      // Tail only while the pending set is short, so it stays bounded.
      if (pending.size < batch) {
        try {
          await tailStep(o);
        } catch (e) {
          lastError = `journal: ${describe(e)}`;
          failed = true;
        }
      }
      if (signal.aborted) break;
      if (pending.size > 0) {
        if (await drainStep()) {
          if (!failed) lastError = null;
        } else failed = true;
      }
      if (pending.size === 0 && inFlight.size === 0) safe = tailed;
      try {
        await persist();
      } catch (e) {
        lastError = `savePosition: ${describe(e)}`;
        failed = true;
      }
      if (failed) {
        await pause(o.retry);
        continue;
      }
      release();
      if (sweep === null && pending.size === 0 && atEnd) {
        await nap(o.journal.poll);
      }
    }
  }

  const running = journal !== null
    ? journalLoop(journal)
    : observeLoop(o as FollowObserveOptions);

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
        source: o.source,
        observing,
        cursor: journal === null || saved === null
          ? null
          : (JSON.parse(saved) as JournalPosition).cursor,
        sweeps,
        sweepCause: sweep?.cause ?? null,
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
        // Journal: in step after a tail that begins from now on.
        waiters.push({
          resolve,
          reject,
          tail: journal === null ? 0 : tails + 1,
        });
        release();
        poke();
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
