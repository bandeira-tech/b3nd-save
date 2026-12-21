/**
 * @module
 * What one read of a search node cost, told to whoever must charge for it.
 *
 * A door in front of a node charges the key that asked. The executor's
 * own meter says what each statement cost, but not whose it was: a batch
 * of searches shares its statements (one per round for every locator, each
 * word looked up once), and two reads in flight take turns between their
 * awaits. So the node counts its own statements, read by read, and hands
 * the count to `cost` (`FtsSearchOptions.cost`, `durableSearchNode`'s
 * `cost`, `DeclaredSearchOptions.cost`):
 *
 *     const asked = new WeakMap<readonly string[], Key>();
 *     const node = ftsSearch(records, {
 *       …,
 *       cost: (cost, locators) => charge(asked.get(locators), cost),
 *     });
 *     // per read, at the door:
 *     asked.set(locators, key);
 *     const answers = await node.read(locators); // `cost` has been told
 *
 * ## When it is told
 *
 * Once per `read`, answered or thrown, after the answer is built and
 * before `read` settles: a door that awaits the read has the report when
 * the read returns. The second argument is the array `read` was given,
 * itself, so a door that kept the asker by that array finds whom to
 * charge, however many reads are in flight.
 *
 * It cannot change the read. It is called outside the read's deadline;
 * what it throws is dropped; a promise it returns is not awaited, and its
 * rejection is dropped. The time it takes before it returns is the one
 * thing it adds, so hand the report on and return.
 *
 * ## What is counted, and what is not
 *
 *   - **This node's statements.** `statements`, `rowsDrained`, `rowsRead`
 *     and `rowsWritten` are of the statements the index ran for the read:
 *     vocabulary lookups, candidates, walks. A statement the engine
 *     refused is counted as asked, with no rows. `rowsDrained` is the rows
 *     those statements handed back, which every executor shows, so it is
 *     always a number: an executor that charges each row it drains to the
 *     read that ran the statement sees exactly these rows for them.
 *     `rowsRead` and `rowsWritten` are what the driver's cursor counted
 *     (`SqliteExecutorResult.rowsRead`, `rowsWritten`: what a Durable
 *     Object is billed by), and `null` when any statement of the read came
 *     back without them. They are never worked out from anything else.
 *   - **The rows of the pages are the node behind's.** A search for rows
 *     reads them with one `read` of the node behind per round, and what
 *     that costs is the node behind's to say. `recordsRead` is how many
 *     records it answered for them. Over a `SqliteStore` each is one row
 *     read and one row drained, so there the rows an executor drains for
 *     the searches of a read are `rowsDrained + recordsRead`.
 *   - **Plain locators are not counted.** A locator that is not a search
 *     passes to the node behind untouched; only `elapsedMs` includes it.
 *
 * ## What cannot be split by locator
 *
 * `statements`, `rounds`, `rowsDrained`, `rowsRead`, `rowsWritten`,
 * `recordsRead` and `elapsedMs` belong to the read as a whole. One
 * statement asks about every locator still going, a search word is looked
 * up once for the batch, and the rows of every page are one read of the
 * node behind over the URIs they hold between them: a URI two pages share
 * is read once. A cursor counts rows per statement, not per part of one.
 * So `slots` gives, per search, only what is exactly its own: the rows it
 * was answered, and the code it was refused with.
 */

import type { SearchRefusalCode } from "./refusal.ts";

/** One search locator's own part of a read's cost. */
export interface SearchSlotCost {
  /** Its place among the read's locators. */
  at: number;
  /** Rows it was answered: URIs or records, its cursor slot not counted. */
  rowsAnswered: number;
  /** The code it was refused with; null: it was answered. */
  refused: SearchRefusalCode | null;
}

/** What one read cost. Every figure is counted, none is estimated. */
export interface SearchCost {
  /** Locators asked. */
  locators: number;
  /** Searches among them. */
  searches: number;
  /**
   * True when the read threw instead of answering (a search the node
   * could never answer, a plain locator that failed). What it spent
   * before is still counted; nothing was answered, and `slots` is empty.
   */
  threw: boolean;
  /** Statements this node asked for the read, those refused included. */
  statements: number;
  /** Rounds: times the batch, or a ranked search, asked the index for more. */
  rounds: number;
  /** Rows those statements handed back. */
  rowsDrained: number;
  /** Rows they read, by the driver's count; null: it did not say. */
  rowsRead: number | null;
  /** Rows they wrote, by the driver's count; null: it did not say. */
  rowsWritten: number | null;
  /** Records the node behind answered for the pages' rows. */
  recordsRead: number;
  /** Rows answered, over every search. */
  rowsAnswered: number;
  /** Milliseconds from the call to the answer, the node behind included. */
  elapsedMs: number;
  /** Searches refused in their slots, by code; a code not met is absent. */
  refusals: Partial<Record<SearchRefusalCode, number>>;
  /** One per search answered or refused, in the order asked. */
  slots: SearchSlotCost[];
}

/**
 * Told what each read cost, with the array `read` was given; null: nobody
 * is told. See the module comment for when, and what it may do.
 */
export type SearchCostSink =
  | ((cost: SearchCost, locators: readonly string[]) => unknown)
  | null;

/** Refuse a `cost` that is neither a function nor null. */
export function checkCost(value: unknown, who: string): SearchCostSink {
  if (value !== null && typeof value !== "function") {
    throw new Error(
      `${who}: cost is required: a function told what each read cost, or null to tell nobody; got ${
        String(value)
      }`,
    );
  }
  return value as SearchCostSink;
}

/** What a read's statements have cost so far. */
export interface Spent {
  statements: number;
  rounds: number;
  rowsDrained: number;
  rowsRead: number | null;
  rowsWritten: number | null;
  recordsRead: number;
}

/** Nothing spent yet. */
export function nothingSpent(): Spent {
  return {
    statements: 0,
    rounds: 0,
    rowsDrained: 0,
    rowsRead: 0,
    rowsWritten: 0,
    recordsRead: 0,
  };
}

/**
 * Run one statement of a read and count it: as asked, whether or not the
 * engine takes it, and with its rows once it has answered. A statement the
 * engine refuses handed back nothing, and its driver counted nothing.
 */
export function counted<R extends CountedResult>(
  spent: Spent,
  run: () => R,
): R {
  spent.statements++;
  const result = run();
  countRows(spent, result);
  return result;
}

/** What of a statement's result is counted. */
interface CountedResult {
  rows?: unknown[];
  rowsRead?: unknown;
  rowsWritten?: unknown;
}

function countRows(spent: Spent, result: CountedResult): void {
  spent.rowsDrained += result.rows?.length ?? 0;
  // A statement the driver did not count leaves the sum unknown.
  spent.rowsRead = spent.rowsRead === null ||
      typeof result.rowsRead !== "number"
    ? null
    : spent.rowsRead + result.rowsRead;
  spent.rowsWritten = spent.rowsWritten === null ||
      typeof result.rowsWritten !== "number"
    ? null
    : spent.rowsWritten + result.rowsWritten;
}

/** True when a locator asks for a page: its answer ends in a cursor slot. */
function paged(locator: string): boolean {
  const mark = locator.indexOf("?");
  return mark >= 0 && new URLSearchParams(locator.slice(mark + 1)).has("limit");
}

/** A refusal's code, read from a slot's payload; null: not a refusal. */
function refusedWith(payload: unknown): SearchRefusalCode | null {
  if (payload === null || typeof payload !== "object") return null;
  const refused = (payload as { refused?: { code?: unknown } }).refused;
  return typeof refused?.code === "string"
    ? refused.code as SearchRefusalCode
    : null;
}

/**
 * One search's own part: the rows its slot holds (its cursor slot, when it
 * asked for a page, is not a row), or the code it was refused with.
 */
export function slotCost(
  at: number,
  locator: string,
  payload: unknown,
): SearchSlotCost {
  if (!Array.isArray(payload)) {
    return { at, rowsAnswered: 0, refused: refusedWith(payload) };
  }
  const rows = payload.length - (paged(locator) && payload.length > 0 ? 1 : 0);
  return { at, rowsAnswered: rows, refused: null };
}

/** The report of a read, from what it spent and what its searches hold. */
export function costOf(
  locators: number,
  spent: Spent,
  slots: SearchSlotCost[] | null,
  searches: number,
  elapsedMs: number,
): SearchCost {
  const refusals: Partial<Record<SearchRefusalCode, number>> = {};
  let rowsAnswered = 0;
  for (const slot of slots ?? []) {
    rowsAnswered += slot.rowsAnswered;
    if (slot.refused !== null) {
      refusals[slot.refused] = (refusals[slot.refused] ?? 0) + 1;
    }
  }
  return {
    locators,
    searches,
    threw: slots === null,
    statements: spent.statements,
    rounds: spent.rounds,
    rowsDrained: spent.rowsDrained,
    rowsRead: spent.rowsRead,
    rowsWritten: spent.rowsWritten,
    recordsRead: spent.recordsRead,
    rowsAnswered,
    elapsedMs,
    refusals,
    slots: slots ?? [],
  };
}

/**
 * Tell `sink`, and keep whatever it does to itself: a throw is dropped,
 * and so is the rejection of a promise it returns, which is not awaited.
 */
export function tell(
  sink: SearchCostSink,
  cost: SearchCost,
  locators: readonly string[],
): void {
  if (sink === null) return;
  try {
    const told = sink(cost, locators);
    if (told !== null && typeof told === "object" && "then" in told) {
      Promise.resolve(told).catch(() => {});
    }
  } catch {
    // The read is answered whatever its cost's listener does.
  }
}
