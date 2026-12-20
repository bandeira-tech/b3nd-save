/**
 * @module
 * The deadline of a read answered by an engine outside the process
 * (Elasticsearch, Neo4j). The caller sets it; there is no default.
 *
 * A read past its deadline is refused with `SearchDeadlineError`, naming
 * the engine, or the store, it was waiting on. The engine's request in
 * flight is handed an `AbortSignal` that fires at the deadline, so an
 * executor that passes it on (to `fetch`, say) stops the request there.
 * An executor that ignores the signal is not waited for: the read is
 * refused at the deadline all the same, and what the request answers
 * later is dropped.
 *
 * The whole read is refused, every locator of it. b3nd-core's `read`
 * answers one `Output` per locator and has no per-locator failure: a
 * failure throws, and the rig fails the batch (see `ProtocolRead` and
 * `Rig.read` in b3nd-core). Until a grammar says what a failed locator's
 * answer is, a stalled engine fails the read it holds within the
 * deadline, rather than holding it until the caller gives up.
 */

/**
 * A read that passed its deadline. Not the caller's mistake, so it carries
 * no `code`: a transport answers it as a failure of the node (5xx), not as
 * a rejected locator (4xx).
 */
export class SearchDeadlineError extends Error {
  /** What the read was waiting on: the engine, or the store for rows. */
  readonly waitingOn: string;
  /** The deadline, in milliseconds. */
  readonly deadlineMs: number;
  /** Every locator of the read refused. */
  readonly locators: readonly string[];
  constructor(
    who: string,
    waitingOn: string,
    deadlineMs: number,
    locators: readonly string[],
  ) {
    super(
      `${who}: ${waitingOn} did not answer within the deadline of ${deadlineMs} ms; the read was refused (${locators.length} locator${
        locators.length === 1 ? "" : "s"
      }: ${locators.join(", ")})`,
    );
    this.name = "SearchDeadlineError";
    this.waitingOn = waitingOn;
    this.deadlineMs = deadlineMs;
    this.locators = locators;
  }
}

/** Refuse a missing or meaningless deadline. */
export function checkDeadline(value: unknown, who: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(
      `${who}: deadlineMs is required: the most milliseconds a read may take, a positive number; got ${
        String(value)
      }`,
    );
  }
  return value;
}

/** What a read under a deadline is handed. */
export interface Deadlined {
  /** Fires at the deadline: pass it to the engine's request. */
  signal: AbortSignal;
  /**
   * Await `work`, recording that the read now waits on `what`. Throws at
   * once when the deadline has already passed, so a loop of rounds stops
   * at its next round.
   */
  wait<T>(what: string, work: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

/**
 * Run `read` under a deadline of `ms`. Resolves as `read` does, or rejects
 * with `SearchDeadlineError` at the deadline, whichever comes first.
 */
export async function underDeadline<T>(
  who: string,
  ms: number,
  locators: readonly string[],
  read: (d: Deadlined) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let waitingOn = "the search node";
  let late: SearchDeadlineError | null = null;
  let timer: number | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      late = new SearchDeadlineError(who, waitingOn, ms, locators);
      controller.abort(late);
      reject(late);
    }, ms);
  });
  const d: Deadlined = {
    signal: controller.signal,
    wait(what, work) {
      if (late !== null) return Promise.reject(late);
      waitingOn = what;
      return work(controller.signal);
    },
  };
  const running = read(d);
  // Once the deadline has passed, what the read does next is nobody's.
  running.catch(() => {});
  try {
    return await Promise.race([running, expired]);
  } finally {
    clearTimeout(timer);
  }
}
