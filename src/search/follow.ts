/**
 * @module
 * A follower keeps a search index in step with a store by following the
 * store's changes. Writers write to the store and return; the follower
 * learns what changed from the store's `observe`, reads it, and hands it
 * to the search node, moments later.
 *
 * It knows only `observe`. What supplies it (an emitter in the writers'
 * process, the store's journal, a listing every few seconds, a Postgres
 * replication slot) is the store's business: see `../observe/mod.ts` and
 * `../../OBSERVE.md`. What the follower does with a supplier depends only
 * on what the stream says, and it says it in the locator grammar.
 *
 *     const follower = followStore({
 *       store: records,                  // read, and observe
 *       prefix: "mutable://app/",
 *       target: search,                  // indexes what it receives
 *       backfill: (run) => backfillElasticsearchSearch(records, options, run),
 *       position: await loadPosition(),  // null the first time
 *       savePosition: (p) => keepPosition(p),
 *       batch: 200,
 *       retry: 1000,
 *     });
 *     follower.lag();      // what it has seen and not yet indexed
 *     await follower.stop();
 *
 * ## How it starts
 *
 * It observes `<prefix>**?cursor=<token>`: the resume point it saved, or
 * an empty cursor the first time ("from now, and say where now is").
 *
 *   - **A supplier that resumes** replays every change after the cursor,
 *     then goes on live, ending each batch with a resume point. Nothing
 *     is swept, unless the position says a sweep was under way: then it
 *     goes on from its mark to the end, once (what changed behind the mark
 *     since is in the stream after the cursor).
 *   - **A gap** (the bare pattern, in place of a replay: the first time,
 *     or a cursor the supplier no longer holds) starts a sweep of the
 *     whole prefix from the head, every read of it made after the gap.
 *     A gap met while running does the same, and throws away a sweep in
 *     hand: what it read before the gap does not count.
 *   - **A supplier that refuses the cursor** (its iterator throws before
 *     it yields anything: `SaveClient`'s emitter does) is observed again
 *     with the bare pattern, and the whole prefix is swept from the mark
 *     to the end and round to it: every start, since nothing is replayed.
 *     The subscription is open before the sweep's first read, so a write
 *     made before it is in the store, where the sweep reads it, and one
 *     made after it is in the stream. Nothing falls between the two.
 *
 * ## Drain
 *
 * Changed URIs land in a pending set, keyed by URI. It takes them oldest
 * first, `batch` at a time, reads each from the store as it is now, and
 * hands the target `[uri, payload]`, or `[uri, null]` when the URI no
 * longer reads. While a sweep runs, one batch is drained after each
 * backfill run, so live writes do not wait for the sweep to end.
 *
 * Behind a supplier that resumes, it asks the stream for the next batch
 * only once nothing is pending and the last resume point heard is saved:
 * asking acknowledges the batch before, and a supplier may let go of what
 * came before that point (a replication slot moves on). The stream is
 * read at the pace the target takes. An emitter, which does not resume,
 * buffers what it is not asked for in memory either way, so it is read at
 * once and its repeats fold in the pending set.
 *
 * A pending change is handed on once. It leaves the pending set when it is
 * drained, or when a backfill run that began after it was seen covers its
 * URI (that run read the store after the change), whichever comes first.
 * Two changes to one URI before it is drained are one pending change.
 *
 * ## The position
 *
 * It saves one `FollowPosition`: the last resume point up to which every
 * change is handed on (none, behind a supplier that gives none), and
 * whether a sweep is owed and where it stands. It moves the resume point
 * only when nothing is pending, so a restart may hand a change on again;
 * it never skips one. The position is saved before the first run of a
 * sweep, so a follower stopped in it owes the sweep.
 *
 * A subscription that ends while it runs is opened again: from the last
 * resume point heard, with no sweep, when the supplier resumes; with the
 * bare pattern and a sweep, when it does not.
 *
 * ## Lag
 *
 * `lag()` reports what the follower can know: changes it has seen and not
 * yet handed on, and how long the oldest has waited since it was seen;
 * whether a sweep is running, why, and how far it is. A change the stream
 * has not yielded is not in these numbers.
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
import { elementOf } from "../observe/mod.ts";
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

/** Where a follower stands, as it saves it, all in one piece. */
export interface FollowPosition {
  /**
   * The resume point, as the store's `observe` yielded it, up to which
   * every change is handed on; null: none (the supplier gives none, or a
   * gap has not been followed by one yet).
   */
  resume: string | null;
  /** True while a sweep is owed: one ran and has not reached the end. */
  sweeping: boolean;
  /** Where that sweep stands: the last URI done; null: at the head. */
  sweepMark: string | null;
}

export interface FollowOptions {
  /** The node whose changes are followed: read, and observe `<prefix>**`. */
  store: Pick<ProtocolInterfaceNode, "read" | "observe">;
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
  /** Where it stood, as `savePosition` kept it; null: never followed. */
  position: FollowPosition | null;
  /** Keep the position, so a restart starts from it. */
  savePosition: (position: FollowPosition) => Promise<void>;
  /** URIs read and handed on per round, and records per backfill run. */
  batch: number;
  /** Milliseconds to wait after a round fails before trying again. */
  retry: number;
}

/** What the follower knows about how far behind the index is. */
export interface FollowLag {
  /** True while its subscription to the store is open. */
  observing: boolean;
  /**
   * True when the open subscription resumes: it took a cursor, or has
   * yielded a resume point.
   */
  resumable: boolean;
  /** The resume point last saved; null: none. */
  resume: string | null;
  /** Sweeps begun since it started. */
  sweeps: number;
  /**
   * Why the running sweep runs: `start` (a supplier that does not resume:
   * every start), `resumed` (one stopped before its end), `gap` (the
   * stream said it could not account for what came before: the first
   * time, a cursor let go), `resubscribed` (a subscription that does not
   * resume broke); null: none.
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
   * Observing, answered, no sweep running, nothing pending: every change
   * the stream has yielded is indexed. Says nothing of changes it has not
   * yielded yet.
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
   * every change its subscription has yielded by then. Behind a supplier
   * that yields resume points, it also waits for two idle batches after
   * the call: the second comes from a look that began after the call, so
   * every change made before the call has been yielded. Rejects if it is
   * stopped first.
   */
  caughtUp(): Promise<void>;
  /**
   * Stop after the step in hand. What is pending is dropped; the position
   * saved last is where the next follower starts.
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

export type SweepCause = "start" | "resumed" | "gap" | "resubscribed";

interface Sweep {
  /** Where the sweep started; null: the head. */
  start: string | null;
  /**
   * True: from `start` to the end, once (the stream holds what changed
   * behind `start`). False: the end and round to `start`.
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
  const store = o.store as Partial<ProtocolInterfaceNode> | undefined;
  if (
    !store || typeof store.read !== "function" ||
    typeof store.observe !== "function"
  ) {
    throw new Error(`${who}: store is required, with read and observe`);
  }
  if (!o.target || typeof o.target.receive !== "function") {
    throw new Error(`${who}: target is required, with receive`);
  }
  const prefix = literalPrefix(who, "prefix", o.prefix);
  if (typeof o.backfill !== "function") {
    throw new Error(`${who}: backfill is required`);
  }
  if (o.position === undefined) {
    throw new Error(`${who}: position is required (null: never followed)`);
  }
  if (o.position !== null) {
    const p = o.position;
    if (
      typeof p !== "object" || typeof p.sweeping !== "boolean" ||
      (p.sweepMark !== null && typeof p.sweepMark !== "string") ||
      (p.resume !== null && typeof p.resume !== "string")
    ) {
      throw new Error(
        `${who}: position must be { resume, sweeping, sweepMark } or null: ${
          JSON.stringify(p)
        }`,
      );
    }
    if (p.resume !== null && elementOf(`${prefix}**`, p.resume) !== "resume") {
      throw new Error(
        `${who}: position.resume ${p.resume} is not a resume point of ${prefix}**`,
      );
    }
  }
  if (typeof o.savePosition !== "function") {
    throw new Error(`${who}: savePosition is required`);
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
 * starts at once, from `position`. See the module comment for the order
 * and the guarantees.
 */
export function followStore(options: FollowOptions): Follower {
  const o = settle(options);
  const { prefix, batch } = o;
  const pattern = `${prefix}**`;
  const stopping = new AbortController();
  const { signal } = stopping;

  const pending = new Map<string, Seen>();
  /** Taken out of `pending` for the round in hand. */
  const inFlight = new Map<string, Seen>();
  let seq = 0;
  let indexed = 0;
  let lastError: string | null = null;
  let sweep: Sweep | null = null;
  let sweeps = 0;
  /** Where a sweep of a supplier that does not resume starts, once. */
  let startMark = o.position?.sweeping ? o.position.sweepMark : null;

  // The open subscription.
  let subscriptions = 0;
  let observing = false;
  /** It ended while the follower runs. */
  let broken = false;
  /** It was asked with the bare pattern. */
  let bare = false;
  /** It has yielded something. */
  let answered = false;
  /** The last one ended asked with a cursor and having yielded nothing. */
  let refused = false;
  /** It took a cursor, or has yielded a resume point. */
  let resumable = false;
  /** The last resume point yielded; null: none since the last gap. */
  let heard: string | null = o.position?.resume ?? null;
  /** The resume point up to which every change is handed on. */
  let safe: string | null = heard;
  /** Batches of only a resume point: the supplier reached its head. */
  let idles = 0;
  /** Gaps met: a backfill run begun before one does not count. */
  let gaps = 0;

  let waiters: {
    resolve: () => void;
    reject: (e: Error) => void;
    /** The idle batches that must have come before this resolves. */
    idles: number;
  }[] = [];
  let saved: string | null = null;

  let wake: (() => void) | null = null;
  const poke = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  /** The resume point last saved. */
  let kept: string | null = null;
  /**
   * Behind a supplier that resumes: nothing is pending and the last
   * resume point heard is saved. Only then is the next batch asked for,
   * so asking acknowledges the last one.
   */
  const handled = () =>
    !resumable ||
    (pending.size === 0 && inFlight.size === 0 &&
      (heard === null || kept === heard));
  /** Resolves the reader waiting for the last batch to be handled. */
  let roomy: (() => void) | null = null;
  const freeRoom = () => {
    if (!handled() && !signal.aborted) return;
    const r = roomy;
    roomy = null;
    r?.();
  };
  signal.addEventListener("abort", () => {
    poke();
    freeRoom();
  }, { once: true });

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

  /** A sweep of the whole prefix, from the mark saved or `at`, round to it. */
  function circle(at: string | null, cause: SweepCause): Sweep {
    const start = startMark ?? at;
    startMark = null;
    return newSweep(start, false, cause);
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
   * The stream cannot account for what came before: sweep everything from
   * the head, every read after this point.
   */
  function gap(): void {
    gaps++;
    heard = null;
    safe = null;
    startMark = null;
    sweep = newSweep(null, true, "gap");
    poke();
  }

  /** One yielded batch: changed URIs, resume points, gaps, in order. */
  function take(values: readonly string[]): void {
    let uris = 0;
    let gapped = false;
    let point: string | null = null;
    for (const value of values) {
      const kind = elementOf(pattern, value);
      if (kind === "gap") {
        gap();
        gapped = true;
      } else if (kind === "resume") point = value;
      else {
        uris++;
        note(value);
      }
    }
    if (point !== null) {
      resumable = true;
      heard = point;
      if (uris === 0 && !gapped) idles++;
      poke();
    }
  }

  /**
   * Behind a supplier that resumes, wait until the last batch is handled
   * (`handled`): the stream is read on demand, and a supplier may let go
   * of what came before the last resume point once the next batch is
   * asked for. One that does not resume buffers what it is not asked for
   * in memory either way: it is read at once, and repeats fold in the
   * pending set.
   */
  const room = () =>
    new Promise<void>((resolve) => {
      if (signal.aborted || handled()) return resolve();
      roomy = resolve;
    });

  /**
   * Open a subscription: with `cursor` (a resume point, or "" for now),
   * or the bare pattern for null. Its first `next()` is asked before this
   * returns: an async generator such as `SaveClient.observe` registers its
   * listener then, so writes from here on are seen.
   */
  function subscribe(cursor: string | null): void {
    const locator = cursor === null
      ? pattern
      : cursor === ""
      ? `${pattern}?cursor=`
      : cursor;
    subscriptions++;
    observing = true;
    broken = false;
    bare = cursor === null;
    answered = false;
    resumable = cursor !== null;
    let iterator!: AsyncIterator<readonly string[]>;
    let next: Promise<IteratorResult<readonly string[]>>;
    try {
      iterator = o.store.observe([locator], signal)[Symbol.asyncIterator]();
      next = iterator.next();
    } catch (e) {
      next = Promise.reject(e);
    }
    (async () => {
      let quit = false;
      try {
        for (;;) {
          const step = await next;
          if (step.done) break;
          answered = true;
          take(step.value);
          await room();
          if (signal.aborted) {
            quit = true;
            break;
          }
          next = iterator.next();
        }
      } catch (e) {
        if (!signal.aborted) lastError = `observe: ${describe(e)}`;
      } finally {
        observing = false;
        refused = !bare && !answered;
        if (quit) iterator!.return?.().catch(() => {});
        if (!signal.aborted) {
          broken = true;
          poke();
        }
      }
    })();
  }

  function open(): void {
    const p = o.position;
    if (p !== null && p.resume !== null) {
      subscribe(p.resume);
      if (p.sweeping) {
        sweep = newSweep(p.sweepMark, true, "resumed");
        startMark = null;
      }
    } else subscribe("");
  }

  /** Open the subscription again after it ended. */
  function reopen(): void {
    if (bare) {
      subscribe(null);
      sweep = circle(sweep?.at ?? null, "resubscribed");
    } else if (refused) {
      // No resume here: every start sweeps it all, round from the mark.
      heard = safe = null;
      subscribe(null);
      sweep = circle(
        sweep?.at ?? null,
        subscriptions === 1 ? "start" : "resubscribed",
      );
    } else subscribe(heard ?? "");
  }

  /** Keep where it stands, when that has moved. */
  async function persist(): Promise<void> {
    if (pending.size === 0 && inFlight.size === 0 && heard !== null) {
      safe = heard;
    }
    // A sweep owed and not yet begun (the stream has not answered) is
    // still owed.
    const position: FollowPosition = {
      resume: safe,
      sweeping: sweep !== null || startMark !== null,
      sweepMark: sweep !== null ? sweep.at : startMark,
    };
    const key = JSON.stringify(position);
    if (key === saved) return;
    try {
      await o.savePosition(position);
    } catch (e) {
      throw new Error(`savePosition: ${describe(e)}`);
    }
    saved = key;
    kept = position.resume;
  }

  /** One backfill run of the sweep. */
  async function sweepStep(s: Sweep): Promise<void> {
    const from = s.at;
    const before = seq;
    const began = gaps;
    const run: FollowRun = { prefix, budget: batch };
    if (from !== null) run.from = from;
    let result: FollowBackfillResult;
    try {
      result = await o.backfill(run);
    } catch (e) {
      throw new Error(`backfill: ${describe(e)}`);
    }
    if (
      result === null || typeof result !== "object" ||
      (result.mark !== null && typeof result.mark !== "string")
    ) {
      throw new Error(
        `backfill: it answered ${
          JSON.stringify(result)
        }, not { mark, records }`,
      );
    }
    s.records += Number(result.records) || 0;
    // A gap came while it ran: its reads may be older than the gap.
    if (began !== gaps || sweep !== s) return;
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
    if (done) sweep = null;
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
    return sweep === null && pending.size === 0 && inFlight.size === 0 &&
      observing && !broken && (bare || answered);
  }

  function release(): void {
    if (!inStep() || waiters.length === 0) return;
    const ok = (w: { idles: number }) => !resumable || idles >= w.idles;
    const ready = waiters.filter(ok);
    if (ready.length === 0) return;
    waiters = waiters.filter((w) => !ok(w));
    for (const w of ready) w.resolve();
  }

  async function run(): Promise<void> {
    open();
    while (!signal.aborted) {
      if (broken) {
        // A cursor refused is the answer of a supplier that does not
        // resume: fall back at once. Anything else may be passing.
        if (!refused) await pause(o.retry);
        if (signal.aborted) break;
        reopen();
      }
      let failed = false;
      try {
        await persist();
      } catch (e) {
        lastError = describe(e);
        failed = true;
      }
      const s = sweep;
      if (!failed && s !== null) {
        try {
          await sweepStep(s);
          lastError = null;
          // Kept as soon as the run is done, stopping or not.
          await persist();
        } catch (e) {
          lastError = `${describe(e)}`;
          failed = true;
        }
      }
      if (signal.aborted) break;
      if (pending.size > 0) {
        if (await drainStep()) {
          if (!failed) lastError = null;
        } else failed = true;
      }
      try {
        await persist();
      } catch (e) {
        lastError = describe(e);
        failed = true;
      }
      freeRoom();
      if (failed) {
        await pause(o.retry);
        continue;
      }
      release();
      if (sweep === null && pending.size === 0 && !broken) {
        await new Promise<void>((resolve) => {
          if (signal.aborted || pending.size > 0 || broken || sweep !== null) {
            resolve();
          } else wake = resolve;
        });
      }
    }
  }

  const running = run();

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
        resumable,
        resume: saved === null
          ? null
          : (JSON.parse(saved) as FollowPosition).resume,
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
        waiters.push({ resolve, reject, idles: idles + 2 });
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
