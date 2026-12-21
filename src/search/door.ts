/**
 * @module
 * What a door reads off a locator before it lets a read through to a
 * search node: whether it is a search, the literal prefix it can answer
 * in, and the index it names.
 *
 *     if (!literalScope(locator).startsWith(root)) return [];   // a wall
 *     const key = indexAsked(locator);                          // "app-a.notes@1" or null
 *     if (key !== null) parseIndexKey(key);                     // { name, version }
 *
 * These are the small parts of `locator.ts`, `declared.ts` and
 * `declaration.ts` that read a locator as text. They live here so that a
 * door (a Worker in front of the node, say) holds them without the code
 * that answers a search: this module imports `text.ts` and nothing else,
 * so no store, nothing of Deno or Node. It is also
 * `@bandeira-tech/b3nd-save/search/door`; `light.test.ts` holds it to
 * that. The modules they came from export them still.
 */

import { SEARCH_PARAM, SearchError } from "./text.ts";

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

/** The value of `x-search.index` on a locator, or null. */
export function indexAsked(locator: string): string | null {
  const mark = locator.indexOf("?");
  if (mark < 0) return null;
  const params = new URLSearchParams(locator.slice(mark + 1));
  const all = params.getAll(INDEX_PARAM);
  if (all.length > 1) {
    throw new SearchError(`${locator} names ${INDEX_PARAM} twice`);
  }
  return all[0] ?? null;
}

/** A locator with `x-search.index` set to `key`, or taken out (null). */
export function withIndex(locator: string, key: string | null): string {
  const mark = locator.indexOf("?");
  const path = mark < 0 ? locator : locator.slice(0, mark);
  const params = new URLSearchParams(mark < 0 ? "" : locator.slice(mark + 1));
  if (key === null) params.delete(INDEX_PARAM);
  else params.set(INDEX_PARAM, key);
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

/** What an index declaration may be named. */
export const INDEX_NAME = /^[a-z0-9][a-z0-9._/-]{0,127}$/;

/**
 * Read `name@version` as a reader writes it. Throws `SearchError`, since a
 * malformed one is the reader's mistake.
 */
export function parseIndexKey(
  value: string,
): { name: string; version: number } {
  const at = value.lastIndexOf("@");
  const name = at < 0 ? "" : value.slice(0, at);
  const raw = at < 0 ? "" : value.slice(at + 1);
  const version = /^[1-9][0-9]{0,8}$/.test(raw) ? Number(raw) : NaN;
  if (!INDEX_NAME.test(name) || !Number.isSafeInteger(version)) {
    throw new SearchError(
      `An index is named name@version, like app-a.notes@1: ${value}`,
    );
  }
  return { name, version };
}
