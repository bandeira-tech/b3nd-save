/**
 * @module
 * Ranked orders of a search: `x-order=relevance` and `x-order=recent`, an
 * extension a node declares, beside the floor of `locator.ts` (ascending
 * URI). A ranked answer holds the same rows as the floor would, in another
 * order, a page at a time by a cursor that stays put while writes land.
 *
 *     mutable://app/orgs/acme/u1/notes/{id}?search=dent&x-order=relevance&limit=20
 *
 * ## The key of a row
 *
 * Every row of a ranked answer has a key, a number or (for `recent`) none,
 * and rows come by key, largest first, a row with no key after every row
 * with one, ties by ascending code-point order of URI. A key is a function
 * of the row's own record and the search, and of nothing else: no count of
 * other records, no average length, no time of the read.
 *
 *   - `relevance`: `relevance(words, search)`, below. Every node that
 *     offers it computes this same number.
 *   - `recent`: the protocol's `TimeOf` of the record. A record it gives
 *     `null` has no key and comes after every record with a time.
 *
 * ## Pages under writes
 *
 * A page with a `limit` ends in the cursor slot, whose locator carries
 * `cursor=<uri>&x-after=<key>` (the key `none` for a row with no time): the
 * last row answered and its key. The next page holds the rows after that
 * place in the order, as the node finds them when it is asked. Nothing is
 * held between pages: a cursor is a place in an order, not a snapshot.
 *
 * Take a paging: pages read one after another, from the first to the one
 * whose slot says `next: null`. A row is steady in it when its record was
 * in the search's scope and matched before the first page was read, and
 * nothing wrote or deleted its URI until the last page was read. Then:
 *
 *   - every steady row is answered exactly once, in some page;
 *   - every other row answered was written, or deleted, during the paging;
 *     such a row may be missing, and may be answered once for each key it
 *     held while the paging ran (a rewrite that moves it past the cursor
 *     can answer it twice).
 *
 * This holds because a steady row's key does not move: it depends on its
 * own record only. A relevance that weighs a word by how many records hold
 * it (BM25's idf), or a record by the average length of the others, moves
 * every row's key on every write anywhere, and then a cursor by key would
 * skip or repeat rows nobody touched. That is why no engine's own scoring
 * is used here. A node that answers late (an index refreshed after the
 * write returns) counts a write as made when it can see it.
 *
 * ## Another order later
 *
 * `x-order` takes the names in `SEARCH_ORDERS` and refuses the rest, so a
 * name added later is refused by every node that does not know it, never
 * read as URI order. An order fits this scheme when each row's key is a
 * function of its record and of what the locator carries. "Nearest in time
 * to a moment, before or after it" fits: its key is the distance from that
 * moment, smallest first, so the moment travels in the locator (a param
 * beside `x-order`, fixed by the first page and carried by its cursor),
 * never the clock of the node that answers.
 */

import type { Output } from "@bandeira-tech/b3nd-core/types";
import {
  compareUris,
  type SearchLocator,
  type SearchOrder,
} from "./locator.ts";
import { type Search, SearchError, type TimeOf } from "./text.ts";

/** What one search word said whole by a record adds to its relevance. */
export const RELEVANCE_WHOLE = 4096;

/** Distinct words of a record past which more do not lower its relevance. */
export const RELEVANCE_WORDS = 4095;

/**
 * The relevance of a record to a search, from the record's own distinct
 * words (`words(text)`) only. The record must match the search.
 *
 *     relevance = 4096 × (search words the record says whole)
 *               + 4095 − min(distinct words of the record, 4095)
 *
 * First, a record that says a search word itself ranks above one whose
 * words only start with it (`dent` finds "dent" before "dentist"). Then,
 * of two that say as many whole, the one that says fewer things ranks
 * first, which is BM25's length weighting without its corpus statistics.
 * It is a whole number below 2^24, exact as a 32-bit float, so an engine
 * that scores in floats computes it exactly.
 */
export function relevance(recordWords: string[], search: Search): number {
  let whole = 0;
  for (const term of search.terms) {
    if (recordWords.includes(term)) whole++;
  }
  return whole * RELEVANCE_WHOLE + RELEVANCE_WORDS -
    Math.min(recordWords.length, RELEVANCE_WORDS);
}

/** The time `timeOf` gives a record, checked: a finite number or null. */
export function timeKey(
  timeOf: TimeOf,
  uri: string,
  payload: unknown,
): number | null {
  const time = timeOf(uri, payload);
  if (time === null) return null;
  if (typeof time !== "number" || !Number.isFinite(time)) {
    throw new Error(
      `timeOf gave ${JSON.stringify(uri)} ${
        String(time)
      }; a time is a finite number or null`,
    );
  }
  // One zero, so that -0 and 0 are one key and one spelling.
  return time === 0 ? 0 : time;
}

/** A key of a ranked order: a number, or none (a record with no time). */
export type RankKey = number | null;

/**
 * Negative when `(a, ua)` comes before `(b, ub)` in a ranked order: larger
 * key first, no key last, then ascending code-point order of URI.
 */
export function compareRanked(
  a: RankKey,
  ua: string,
  b: RankKey,
  ub: string,
): number {
  if (a !== b) {
    if (a === null) return 1;
    if (b === null) return -1;
    return b - a;
  }
  return compareUris(ua, ub);
}

/** True when `(key, uri)` comes after the cursor of a ranked search. */
export function rankedAfterCursor(
  asked: SearchLocator,
  key: RankKey,
  uri: string,
): boolean {
  if (asked.cursor === undefined) return true;
  return compareRanked(key, uri, asked.after ?? null, asked.cursor) > 0;
}

/** A row of a ranked answer, with its key. */
export interface RankedRow {
  key: RankKey;
  uri: string;
  row: string | Output;
}

/** Sort ranked rows into their order, in place. */
export function sortRanked(rows: RankedRow[]): RankedRow[] {
  return rows.sort((x, y) => compareRanked(x.key, x.uri, y.key, y.uri));
}

/**
 * Refuse a search whose `x-order` this node does not answer, so that it is
 * never answered in another order than the one asked.
 */
export function refuseOrder(
  asked: SearchLocator,
  offered: readonly SearchOrder[],
  who: string,
): void {
  if (asked.order === null || offered.includes(asked.order)) return;
  throw new SearchError(
    `${who} does not answer x-order=${asked.order}; ${
      offered.length === 0
        ? "it answers in URI order only"
        : `it answers in URI order or x-order=${offered.join(" or ")}`
    }${
      asked.order === "recent" && !offered.includes("recent")
        ? " (recent needs the protocol's timeOf)"
        : ""
    }`,
  );
}
