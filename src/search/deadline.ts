/**
 * @module
 * Answering a batch of search locators slot by slot, under a deadline.
 *
 * Each locator of a read is answered in its own slot, or refused there
 * (`refusal.ts`), and one locator's failure leaves the others' answers as
 * they are. Every engine takes a deadline, set by the caller with no
 * default: when it passes, every slot already answered keeps its answer,
 * every other slot is refused with `code: "deadline"`, naming what the
 * read was waiting on, and the engine's request in flight is handed an
 * aborted `AbortSignal`. An executor that passes the signal on (to
 * `fetch`) stops the request there; one that ignores it is not waited for,
 * and what it answers later is dropped.
 *
 * Work in the process that a timer cannot interrupt (a synchronous SQLite
 * statement: FTS5) asks `overdue()` before each step and, once it is,
 * `expire`s the read itself; it overruns the deadline by the step in
 * flight at most.
 */

import {
  describeError,
  type SearchRefusal,
  searchRefusal,
  type SearchRefusalCode,
} from "./refusal.ts";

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

/**
 * Await `work` for at most `deadlineMs`: `{ late: false, value }` when it
 * answers in time, `{ late: true }` when the deadline passes first. Then
 * the signal handed to `work` is aborted, and what it answers later is
 * dropped. A rejection of `work` in time rejects as it did.
 */
export async function within<T>(
  deadlineMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<{ late: false; value: T } | { late: true }> {
  const controller = new AbortController();
  let timer: number | undefined;
  const late = new Promise<{ late: true }>((resolve) => {
    timer = setTimeout(() => resolve({ late: true }), deadlineMs);
  });
  const running = work(controller.signal).then((value) => ({
    late: false as const,
    value,
  }));
  try {
    const first = await Promise.race([running, late]);
    if (first.late) {
      controller.abort(
        new Error(`did not answer within the deadline of ${deadlineMs} ms`),
      );
      // What it answers after the deadline is nobody's.
      running.catch(() => {});
    }
    return first;
  } finally {
    clearTimeout(timer);
  }
}

/** The slots of a read being answered. */
export interface Slots {
  /** Fires at the deadline: pass it to the engine's request. */
  signal: AbortSignal;
  /** True while slot `i` holds neither an answer nor a refusal. */
  open(i: number): boolean;
  /** Answer slot `i`. Once the deadline has passed, nothing changes. */
  answer(i: number, payload: unknown): void;
  /** Refuse slot `i`. Once the deadline has passed, nothing changes. */
  refuse(i: number, refusal: SearchRefusal): void;
  /**
   * Refuse every slot of `at` still open for a failure of `waitingOn`:
   * `${who}: ${waitingOn} failed: ${message}`.
   */
  fail(
    at: readonly number[],
    code: SearchRefusalCode,
    waitingOn: string,
    error: unknown,
  ): void;
  /**
   * Await `work`, recording that the read now waits on `what`. Rejects at
   * once when the deadline has passed, so a loop of rounds stops.
   */
  wait<T>(what: string, work: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /**
   * True once the deadline has passed, by the clock, whether or not its
   * timer has fired yet. Synchronous work, which no timer interrupts, asks
   * it before each step.
   */
  overdue(): boolean;
  /**
   * What the timer does at the deadline, done now: refuse every open slot
   * with `code: "deadline"`, waiting on `what`, abort `signal`, and change
   * nothing after. For work that found itself `overdue`.
   */
  expire(what: string): void;
}

const OPEN = Symbol("open");

/**
 * Answer `count` slots with `run`, under a deadline of `deadlineMs` (none:
 * `null`). Resolves with one payload per slot, when `run` is done or at the
 * deadline, whichever comes first. A throw from `run` is a throw of the
 * read: keep it for the caller's grammar and the operator's mistakes.
 */
export async function answerEach(
  who: string,
  count: number,
  deadlineMs: number | null,
  run: (slots: Slots) => Promise<void>,
): Promise<unknown[]> {
  const out: unknown[] = new Array(count).fill(OPEN);
  const controller = new AbortController();
  const due = deadlineMs === null ? Infinity : performance.now() + deadlineMs;
  let frozen = false;
  let waitingOn = "the search node";
  /** Refuse every open slot for the deadline, waiting on `what`; freeze. */
  const lapse = (what: string) => {
    if (frozen) return;
    const refusal = searchRefusal(
      "deadline",
      `${who}: ${what} did not answer within the deadline of ${deadlineMs} ms`,
      what,
    );
    for (let i = 0; i < count; i++) slots.refuse(i, refusal);
    frozen = true;
    controller.abort(new Error(refusal.refused.message));
  };
  const slots: Slots = {
    signal: controller.signal,
    open: (i) => out[i] === OPEN,
    answer(i, payload) {
      if (!frozen && out[i] === OPEN) out[i] = payload;
    },
    refuse(i, refusal) {
      if (!frozen && out[i] === OPEN) out[i] = refusal;
    },
    fail(at, code, what, error) {
      const refusal = searchRefusal(
        code,
        `${who}: ${what} failed: ${describeError(error)}`,
        what,
      );
      for (const i of at) slots.refuse(i, refusal);
    },
    wait(what, work) {
      if (frozen) {
        return Promise.reject(new Error(`${who}: past the deadline`));
      }
      waitingOn = what;
      return work(controller.signal);
    },
    overdue: () => frozen || performance.now() >= due,
    expire: (what) => lapse(what),
  };
  let timer: number | undefined;
  const late = deadlineMs === null ? null : new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), deadlineMs);
  });
  const running = run(slots);
  try {
    const first = late === null
      ? await running
      : await Promise.race([running, late]);
    if (first === "late") {
      lapse(waitingOn);
      // What the read does after the deadline is nobody's.
      running.catch(() => {});
      return out;
    }
  } finally {
    clearTimeout(timer);
  }
  frozen = true;
  const left = out.findIndex((payload) => payload === OPEN);
  if (left >= 0) throw new Error(`${who}: slot ${left} was left unanswered`);
  return out;
}
