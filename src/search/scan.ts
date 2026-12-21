/**
 * @module
 * Answering `?search=` by scanning: walk what the locator names inside the
 * node that holds it, a page at a time, and keep what matches.
 *
 *     const node = searchable(new SaveClient(mapToBytes, BYTES_ENTITY, store), {
 *       textOf: jsonText,
 *       ordered: true,
 *       page: 256,
 *     });
 *     await node.read(["mutable://app/orgs/acme/{account}/notes/{id}?search=dent&limit=20"]);
 *
 * Nothing new is written and nothing behind changes. The node behind is
 * asked for the listings it already answers (`src/url.ts`), with records,
 * since the text is in the payload. The text of a record comes from the
 * protocol's `TextOf`, never from the store. Only matches cross the wire,
 * but every record in scope is still read where it is kept.
 *
 * Memory stays bounded by the page size and the `limit`, not by the
 * region. How much is read depends on what the node behind promises:
 *
 *   - `ordered: true`: the node lists a region in code-point order of URI
 *     when asked with `sortBy=uri`, and its cursor means "after" in that
 *     order (the SQLite store in a UTF-8 database does, and so does every
 *     store that orders a listing through `applyReadParams`, memory among
 *     them). Then the walk
 *     starts at the cursor and stops as soon as it holds `limit + 1`
 *     matches, so a dense search reads about as many records as it
 *     answers. A page that comes back out of that order is refused.
 *   - otherwise (the default): the node may list in any order it pages
 *     consistently (a node across the network, whose order is not known).
 *     Then no
 *     record can be ruled out before it is read, so every search reads its
 *     whole region and keeps the first `limit + 1` matches in code-point
 *     order. Exact, and as costly as the region.
 *
 * A ranked search (`x-order=relevance`, or `x-order=recent` when a
 * `timeOf` is given; see `rank.ts`) reads its whole region whatever the
 * node behind promises, since the rows it answers first can be anywhere in
 * it, and keeps the `limit + 1` that come first after the cursor. Its
 * relevance is the reference one, `relevance` of `rank.ts`.
 *
 * Every other locator, and every `receive` and `observe`, passes through.
 */

import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { toGlobLocator } from "../template/template.ts";
import { describeError, type SearchRefusal, searchRefusal } from "./refusal.ts";
import {
  answerPage,
  compareUris,
  isSearch,
  parseSearchLocator,
  type SearchLocator,
} from "./locator.ts";
import {
  compareRanked,
  rankedAfterCursor,
  type RankedRow,
  refuseOrder,
  relevance,
  timeKey,
} from "./rank.ts";
import { matchesWords, type TextOf, type TimeOf, words } from "./text.ts";

export interface SearchableOptions {
  /**
   * What a record's text is, as its protocol reads it. Required: no text
   * is right for every protocol (`jsonText` is one choice among others).
   */
  textOf: TextOf;
  /**
   * The most records asked of the node behind in one read. Required, a
   * whole number from 1: the measures here ran 256.
   */
  page: number;
  /**
   * True when the node behind lists in code-point order of URI under
   * `sortBy=uri`, its cursor meaning "after" in that order. Only then can
   * a walk stop before the end of its region. Default false.
   */
  ordered?: boolean;
  /**
   * A record's time, as its protocol reads it. Given, the node also answers
   * `x-order=recent`; without it, that order is refused. No time is
   * assumed: there is no default.
   */
  timeOf?: TimeOf;
}

/** The options of a scan, settled. */
interface Settled {
  textOf: TextOf;
  page: number;
  ordered: boolean;
  timeOf: TimeOf | undefined;
}

/** One locator of a batch: what it sends this round, and its answer. */
interface Job {
  /** The locator to send this round, or null when the job is done. */
  want(): string | null;
  take(answer: unknown): void;
  answer(): unknown;
}

/** A locator that is not a search: sent once, answered as it comes back. */
function passing(locator: string): Job {
  let sent = false;
  let got: unknown;
  return {
    want: () => sent ? null : locator,
    take: (answer) => {
      sent = true;
      got = answer;
    },
    answer: () => got,
  };
}

/**
 * The largest convenient string below `key`: what sorts between the two
 * starts with the result. It turns "at or after" into the "after" a
 * listing cursor means. Null when `key` is empty: start at the beginning.
 */
function justBelow(key: string): string | null {
  const points = Array.from(key);
  const last = points.pop();
  if (last === undefined) return null;
  const code = last.codePointAt(0)!;
  if (code === 0) return points.join("");
  const down = code === 0xe000 ? 0xd7ff : code - 1;
  return points.join("") + String.fromCodePoint(down) + "\u{10ffff}";
}

/** A listing locator with `params` set on it. */
function withParams(locator: string, params: Record<string, string>): string {
  const mark = locator.indexOf("?");
  const path = mark < 0 ? locator : locator.slice(0, mark);
  const query = new URLSearchParams(mark < 0 ? "" : locator.slice(mark + 1));
  for (const [key, value] of Object.entries(params)) query.set(key, value);
  return `${path}?${query}`;
}

/** The rows of a page and its cursor slot, if the answer has one. */
function pageOf(
  answer: unknown,
  locator: string,
): { rows: Output[]; next: string | null | undefined } {
  if (!Array.isArray(answer)) {
    throw new Error(`The inner node did not answer a list for ${locator}`);
  }
  let rows: unknown[] = answer;
  let next: string | null | undefined = undefined;
  const slot = answer[answer.length - 1];
  if (
    Array.isArray(slot) && typeof slot[0] === "string" &&
    slot[1] !== null && typeof slot[1] === "object" && "next" in slot[1]
  ) {
    const n = (slot[1] as { next: unknown }).next;
    next = typeof n === "string" ? n : null;
    rows = answer.slice(0, -1);
  }
  for (const row of rows) {
    if (!Array.isArray(row) || typeof row[0] !== "string") {
      throw new Error(
        `The inner node answered ${locator} with a row that is not a record`,
      );
    }
  }
  return { rows: rows as Output[], next };
}

/** A search answered by walking its region in the node behind. */
function scanning(
  locator: string,
  options: Settled,
): Job {
  const asked: SearchLocator = parseSearchLocator(locator);
  const { textOf, page, timeOf } = options;
  refuseOrder(
    asked,
    timeOf === undefined ? ["relevance"] : ["relevance", "recent"],
    "searchable",
  );
  const ranked = asked.order !== null;
  // A walk in URI order can stop early only when the answer is in URI order.
  const ordered = options.ordered && !ranked;
  const shape = (row: Output): string | Output =>
    asked.rows === "uris" ? row[0] : row;
  /** The row as answered, with its key, or null when it is not answered. */
  const found = (row: Output): RankedRow | null => {
    const [uri, payload] = row;
    if (payload === undefined || payload === null) return null;
    if (!asked.inScope(uri)) return null;
    if (
      !ranked && asked.cursor !== undefined &&
      compareUris(uri, asked.cursor) <= 0
    ) return null;
    const text = textOf(uri, payload);
    if (text === null) return null;
    const said = words(text);
    if (!matchesWords(said, asked.search)) return null;
    const key = asked.order === "relevance"
      ? relevance(said, asked.search)
      : asked.order === "recent"
      ? timeKey(timeOf!, uri, payload)
      : null;
    if (ranked && !rankedAfterCursor(asked, key, uri)) return null;
    return { key, uri, row: shape(row) };
  };

  // The region, as the node behind lists it: a template lowered as
  // `templates` lowers it, asked for records and not only URIs.
  let region: string;
  if (asked.plan !== null) {
    const lowered = toGlobLocator({ ...asked.plan, query: "" });
    // Every variable had a value: one URI, read once.
    if (asked.plan.tail.length === 0) {
      const uri = asked.plan.prefix;
      let rows: RankedRow[] = [];
      let sent = false;
      return {
        want: () => sent ? null : lowered,
        take: (answer) => {
          sent = true;
          const one = found([uri, answer]);
          if (one !== null) rows = [one];
        },
        answer: () =>
          answerPage(
            asked,
            rows.map((r) => r.row),
            false,
            rows.map((r) => r.key),
          ),
      };
    }
    const mark = lowered.indexOf("?");
    const query = new URLSearchParams(lowered.slice(mark + 1));
    query.delete("format");
    region = `${lowered.slice(0, mark)}?${query}`;
  } else {
    region = asked.listing;
  }

  const enough = asked.limit === undefined ? Infinity : asked.limit + 1;
  // What has matched so far. Ordered, it is ascending and never more than
  // `enough`. Unordered or ranked, it is cut back to the first `enough` in
  // the order asked now and then.
  let kept: RankedRow[] = [];
  const keptUris = new Set<string>();
  let done = false;

  // Where the next page starts in the node behind (its cursor), and the
  // last URI read there, which every row of the next page must follow.
  let after: string | null = null;
  let previous: string | null = null;
  let size = page;
  if (ordered) {
    // Start at the later of the cursor and the region's lower bound.
    const start = asked.cursor !== undefined &&
        compareUris(asked.cursor, asked.lower) >= 0
      ? asked.cursor
      : null;
    after = start ?? justBelow(asked.lower);
    previous = after;
    if (
      start !== null && asked.upper !== null &&
      compareUris(start, asked.upper) >= 0
    ) done = true;
    // A dense search fills a page with about as many records as it
    // answers, so ask for that first and grow while matches are rare.
    size = Math.min(page, enough);
  }

  const cut = () => {
    kept.sort((a, b) =>
      ranked
        ? compareRanked(a.key, a.uri, b.key, b.uri)
        : compareUris(a.uri, b.uri)
    );
    if (kept.length > enough) {
      for (const { uri } of kept.slice(enough)) keptUris.delete(uri);
      kept = kept.slice(0, enough);
    }
  };

  let sent = "";
  return {
    want() {
      if (done) return null;
      const params: Record<string, string> = {
        sortBy: "uri",
        limit: String(size),
      };
      if (after !== null) params.cursor = after;
      sent = withParams(region, params);
      return sent;
    },
    take(answer) {
      const { rows, next } = pageOf(answer, sent);
      for (const row of rows) {
        const uri = row[0];
        if (ordered) {
          if (previous !== null && compareUris(uri, previous) <= 0) {
            throw new Error(
              `${locator}: the inner node answered ${
                JSON.stringify(uri)
              } after ${
                JSON.stringify(previous)
              }, which is not code-point order; search it without ordered: true`,
            );
          }
          previous = uri;
          if (asked.upper !== null && compareUris(uri, asked.upper) >= 0) {
            done = true;
            return;
          }
        }
        if (keptUris.has(uri)) continue;
        const hit = found(row);
        if (hit === null) continue;
        kept.push(hit);
        keptUris.add(uri);
        if (ordered && kept.length >= enough) {
          done = true;
          return;
        }
        if (!ordered && kept.length >= 2 * enough) cut();
      }
      const last = rows.length > 0 ? rows[rows.length - 1][0] : null;
      // The slot says whether the node behind has more; without one, a
      // short page does.
      if (next === null || (next === undefined && rows.length < size)) {
        done = true;
        return;
      }
      const resume = typeof next === "string" ? next : last;
      if (resume === null || resume === after) {
        throw new Error(
          `${locator}: the inner node answered ${sent} with no way on`,
        );
      }
      after = resume;
      if (ordered) size = Math.min(page, size * 2);
    },
    answer() {
      cut();
      return answerPage(
        asked,
        kept.map((r) => r.row),
        false,
        kept.map((r) => r.key),
      );
    },
  };
}

/** Wrap a node so it also answers `?search=` locators, by scanning. */
export function searchable(
  inner: ProtocolInterfaceNode,
  options: SearchableOptions,
): ProtocolInterfaceNode {
  if (typeof options?.textOf !== "function") {
    throw new Error("searchable: textOf is required");
  }
  if (options.timeOf !== undefined && typeof options.timeOf !== "function") {
    throw new Error("searchable: timeOf, when given, must be a function");
  }
  const page = options.page;
  if (!Number.isInteger(page) || page < 1) {
    throw new Error(
      `searchable: page is required, the most records asked of the node behind in one read, a whole number from 1; got ${
        String(page)
      }`,
    );
  }
  const settled: Settled = {
    textOf: options.textOf,
    page,
    ordered: options.ordered ?? false,
    timeOf: options.timeOf,
  };
  const orders = settled.timeOf === undefined
    ? " x-order=relevance reads the whole region."
    : " x-order=relevance and x-order=recent read the whole region.";
  return {
    receive: (outputs) => inner.receive(outputs),

    async read<T = unknown>(locators: string[]): Promise<Output<T>[]> {
      // A refused search refuses the whole read, before anything is sent.
      const jobs = locators.map((locator) =>
        isSearch(locator) ? scanning(locator, settled) : passing(locator)
      );
      // A search the node behind failed: refused in its own slot.
      const refused = new Map<Job, SearchRefusal>();
      // One read of the node behind per round for the searches that still
      // have something to ask, together, beside one for the locators passed
      // through. A plain locator's failure throws, as any read's does; the
      // searches' read failing refuses the searches in it, and no others.
      for (;;) {
        const plain: { job: Job; locator: string }[] = [];
        const searching: { job: Job; locator: string }[] = [];
        jobs.forEach((job, i) => {
          if (refused.has(job)) return;
          const locator = job.want();
          if (locator === null) return;
          (isSearch(locators[i]) ? searching : plain).push({ job, locator });
        });
        if (plain.length === 0 && searching.length === 0) break;
        const ask = (round: { locator: string }[]) =>
          round.length === 0
            ? Promise.resolve([])
            : inner.read(round.map((r) => r.locator));
        const [passed, scanned] = await Promise.allSettled([
          ask(plain),
          ask(searching),
        ]);
        if (passed.status === "rejected") throw passed.reason;
        plain.forEach((r, i) => r.job.take(passed.value[i]?.[1]));
        if (scanned.status === "rejected") {
          const refusal = searchRefusal(
            "store",
            `searchable: the node behind failed: ${
              describeError(scanned.reason)
            }`,
            "the node behind",
          );
          for (const r of searching) refused.set(r.job, refusal);
        } else searching.forEach((r, i) => r.job.take(scanned.value[i]?.[1]));
      }
      return jobs.map((job, i): Output<T> => [
        locators[i],
        (refused.get(job) ?? job.answer()) as T,
      ]);
    },

    observe: (locators, signal) => inner.observe(locators, signal),

    async status() {
      const status = await inner.status();
      return {
        ...status,
        details: {
          ...(status.details ?? {}),
          search:
            (settled.ordered
              ? "read takes ?search= on a listing or a template, answered by scanning in URI order and stopping at the page asked for."
              : "read takes ?search= on a listing or a template, answered by scanning the whole region it names.") +
            orders,
        },
      };
    },
  };
}
