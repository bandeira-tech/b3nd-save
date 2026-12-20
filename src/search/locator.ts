/**
 * @module
 * A search locator: a listing locator that also carries `?search=`.
 *
 *     mutable://app/orgs/acme/{account}/notes/{id}?search=dent%20tue&limit=20
 *     mutable://app/orgs/acme/**?fn=find&format=uris&search=dent
 *
 * The part before the query names the records (a URI Template with holes
 * left in it, or a glob listing of `src/url.ts`); `search` keeps the ones
 * whose text matches (`./text.ts`); `limit` and `cursor` page through them
 * in ascending code-point order of URI, ending each page in the cursor
 * slot `dispatch.ts` defines: `[<this locator with cursor=…>, { next }]`.
 *
 * A search changes which rows come back, never their shape: a template
 * answers URIs (or `[uri, payload]` rows with `format=records`), a glob
 * listing answers rows (or URIs with `format=uris`).
 *
 * `search` is not one of the read params of `src/url.ts`, and that is on
 * purpose: a store that does not search refuses the locator ("Unknown
 * read param: search") instead of ignoring the param and listing
 * everything. Only a node that answers searches takes it.
 */

import type { Output } from "@bandeira-tech/b3nd-core/types";
import { matcher, plan, type TemplatePlan } from "../template/template.ts";
import { compileSaveGlob } from "../glob.ts";
import { parseUrl } from "../url.ts";
import { parseSearch, type Search, SEARCH_PARAM, SearchError } from "./text.ts";

/**
 * The literal text every URI a locator can answer starts with: the whole
 * URI for a plain locator, the text before the first wildcard segment for
 * a glob, the text before the first hole for a template. Query strings
 * (`?search=`, `limit`, `cursor`) never widen it.
 *
 * This is what a door should judge a read by. A door that parses a path
 * segment by segment (the owner is the third segment, say) sees `{owner}`
 * or `*` there and has to guess; a door that asks whether
 * `literalScope(locator)` starts with a root it admits cannot be widened
 * by a hole, because nothing outside that prefix is ever answered.
 */
export function literalScope(locator: string): string {
  const mark = locator.indexOf("?");
  const path = mark < 0 ? locator : locator.slice(0, mark);
  const hole = path.indexOf("{");
  const literal = hole < 0 ? path : path.slice(0, hole);
  // A glob segment opens at its "/"; keep the prefix up to that "/".
  const schemeEnd = literal.indexOf("://");
  const from = schemeEnd < 0 ? 0 : schemeEnd + 3;
  const star = literal.slice(from).search(/[*]/);
  if (star < 0) return literal;
  const at = from + star;
  return literal.slice(0, literal.lastIndexOf("/", at) + 1);
}

/**
 * The read param a reader names the index declaration it expects with:
 * `x-search.index=name@version` (see `./declared.ts`). It follows the
 * `x-<ns>.<key>` extension grammar of `src/url.ts`.
 */
export const INDEX_PARAM = "x-search.index";

/** True when a locator carries `?search=`. */
export function isSearch(locator: string): boolean {
  const mark = locator.indexOf("?");
  return mark >= 0 &&
    new URLSearchParams(locator.slice(mark + 1)).has(SEARCH_PARAM);
}

export interface SearchLocator {
  /** The locator as it was asked. */
  locator: string;
  search: Search;
  limit?: number;
  /** Rows after this URI only. */
  cursor?: string;
  /** What each row of the answer is. */
  rows: "uris" | "records";
  /** The locator without `search`, `limit`, `cursor` and `format`. */
  listing: string;
  /** The template, when the locator is one. */
  plan: TemplatePlan | null;
  /** True when a URI is one the locator names, text aside. */
  inScope(uri: string): boolean;
  /**
   * Every URI in scope is `>= lower` and, unless `upper` is null,
   * `< upper`, in code-point order.
   */
  lower: string;
  upper: string | null;
}

function successor(prefix: string): string | null {
  // The smallest string above everything that starts with `prefix`.
  const points = Array.from(prefix);
  while (points.length > 0) {
    const last = points.pop()!.codePointAt(0)!;
    if (last < 0x10ffff) {
      // Skip the surrogate range, which no string of code points holds.
      const next = last + 1 === 0xd800 ? 0xe000 : last + 1;
      return points.join("") + String.fromCodePoint(next);
    }
  }
  return null;
}

/** Read a search locator. Throws `SearchError` for one that cannot be. */
export function parseSearchLocator(locator: string): SearchLocator {
  const mark = locator.indexOf("?");
  if (mark < 0) throw new SearchError(`${locator} carries no ?search=`);
  const path = locator.slice(0, mark);
  const params = new URLSearchParams(locator.slice(mark + 1));
  const value = params.get(SEARCH_PARAM);
  if (value === null) throw new SearchError(`${locator} carries no ?search=`);
  if (params.getAll(SEARCH_PARAM).length > 1) {
    throw new SearchError(`${locator} carries ?search= twice`);
  }
  const index = params.get(INDEX_PARAM);
  if (index !== null) {
    // Every way of answering here reads text one way, its own `TextOf`.
    // A reader who names a contract must get that one or a refusal, never
    // this node's text under the other's name.
    throw new SearchError(
      `${locator} asks for the index ${index}; this node answers under its own text and serves no index declarations, so it refuses rather than answer under another contract`,
    );
  }
  const search = parseSearch(value);

  let limit: number | undefined;
  const rawLimit = params.get("limit");
  if (rawLimit !== null) {
    limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new SearchError(
        `limit must be a whole number above 0: ${rawLimit}`,
      );
    }
  }
  const cursor = params.get("cursor") ?? undefined;
  const format = params.get("format");
  for (const key of ["page", "sortBy", "sortOrder", "fields"]) {
    if (params.has(key)) {
      throw new SearchError(
        `A search answers in URI order, a page at a time by cursor; it takes no ${key}=`,
      );
    }
  }
  const rest = new URLSearchParams(params);
  for (const key of [SEARCH_PARAM, "limit", "cursor", "format"]) {
    rest.delete(key);
  }
  const restQuery = rest.toString();
  const listing = restQuery ? `${path}?${restQuery}` : path;

  if (path.includes("{")) {
    const fn = rest.get("fn");
    if ([...rest.keys()].some((key) => key !== "fn")) {
      throw new SearchError(
        `A template search takes fn, search, limit, cursor and format: ${locator}`,
      );
    }
    if (fn !== null && fn !== "ls" && fn !== "find") {
      throw new SearchError(`A template search cannot ask for fn=${fn}`);
    }
    if (format !== null && format !== "uris" && format !== "records") {
      throw new SearchError(
        `A template search answers format=uris or format=records`,
      );
    }
    const p = plan(path);
    const match = matcher(p);
    return {
      locator,
      search,
      limit,
      cursor,
      rows: format === "records" ? "records" : "uris",
      listing,
      plan: p,
      inScope: (uri) => match(uri) !== null,
      lower: p.prefix,
      upper: p.upper,
    };
  }

  const parsed = parseUrl(listing);
  if (parsed.fn !== "ls" && parsed.fn !== "find") {
    throw new SearchError(`A search lists; it cannot ask for fn=${parsed.fn}`);
  }
  if (format !== null && format !== "uris" && format !== "full") {
    throw new SearchError(
      `A listing search answers format=uris or format=full`,
    );
  }
  const prefix = parsed.uri;
  const glob = parsed.glob ? compileSaveGlob(parsed.glob) : null;
  const direct = parsed.fn === "ls";
  return {
    locator,
    search,
    limit,
    cursor,
    rows: format === "uris" ? "uris" : "records",
    listing,
    plan: null,
    inScope: (uri) => {
      if (!uri.startsWith(prefix) || uri === prefix) return false;
      const tail = uri.slice(prefix.length);
      if (glob !== null) return glob.test(tail);
      return !direct || !tail.includes("/");
    },
    lower: prefix,
    upper: successor(prefix),
  };
}

/** Code-point order of two strings, which is not JavaScript's `<`. */
export function compareUris(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(j)!;
    if (x !== y) return x - y;
    i += x > 0xffff ? 2 : 1;
    j += y > 0xffff ? 2 : 1;
  }
  return (a.length - i) - (b.length - j);
}

/**
 * The answer to a search, given the matching rows that come after the
 * cursor, ascending, and whether more matches follow them. Without
 * `limit` the rows are the answer. With it, at most `limit` rows, then
 * the cursor slot.
 */
export function answerPage(
  asked: SearchLocator,
  rows: (string | Output)[],
  more: boolean,
): unknown[] {
  if (asked.limit === undefined) return rows;
  const page = rows.slice(0, asked.limit);
  const tail = page.length > 0 ? page[page.length - 1] : null;
  const last = tail === null ? null : typeof tail === "string" ? tail : tail[0];
  const mark = asked.locator.indexOf("?");
  const params = new URLSearchParams(asked.locator.slice(mark + 1));
  if (last !== null) params.set("cursor", last);
  else params.delete("cursor");
  const again = `${asked.locator.slice(0, mark)}?${params}`;
  const next = last !== null && (more || rows.length > asked.limit)
    ? last
    : null;
  return [...page, [again, { next }]];
}
