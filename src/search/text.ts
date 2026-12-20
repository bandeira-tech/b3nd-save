/**
 * @module
 * What `?search=` means. One definition, so that every way of answering a
 * search (a scan, an index kept as outputs, an engine's own full-text
 * index) answers the same records for the same words.
 *
 * A search is words. A record's text is words. A record matches when every
 * word of the search starts some word of the record:
 *
 *     matches("Ana Souza, dentist on Tuesday", "dent tue")  // true
 *     matches("Ana Souza, dentist on Tuesday", "tist")      // false
 *
 * Words are compared folded: case, accents and compatibility forms do not
 * count, so "José" is found by "jose" and "ﬁle" by "file". A word is a run
 * of letters and digits; everything else separates words.
 *
 * Where a record's text comes from is the protocol's business, never the
 * store's: a store keeps payloads it does not read. A protocol says what a
 * record's text is with a `TextOf`. `jsonText` is the default for payloads
 * that are JSON: the strings and numbers in it.
 */

/** The read parameter that carries a search. */
export const SEARCH_PARAM = "search";

/**
 * Words longer than this are cut to this many code points, in a record and
 * in a search alike, so a word is never too long to be a key.
 */
export const MAX_WORD = 64;

/** A search may hold at most this many distinct words. */
export const MAX_TERMS = 8;

/**
 * A search that cannot be answered as asked. The caller's mistake, so it
 * carries the code b3nd uses for a locator a node rejects, which a
 * transport answers with a 4xx (as `LocatorError` and `TemplateError` do).
 */
export class SearchError extends Error {
  readonly code = "INVALID_URI";
  constructor(message: string) {
    super(message);
    this.name = "SearchError";
  }
}

const MARKS = /\p{M}+/gu;
const SEPARATORS = /[^\p{L}\p{N}]+/u;

/** Text with case, accents and compatibility forms taken out. */
export function fold(text: string): string {
  return text.normalize("NFKD").replace(MARKS, "").toLowerCase().normalize(
    "NFC",
  );
}

function cut(word: string): string {
  // Count code points, not UTF-16 units, so a cut never splits a pair.
  const points = Array.from(word);
  return points.length > MAX_WORD ? points.slice(0, MAX_WORD).join("") : word;
}

/**
 * The distinct words of a text, folded and cut, in the order they first
 * appear.
 */
export function words(text: string): string[] {
  const seen = new Set<string>();
  for (const raw of fold(text).split(SEPARATORS)) {
    if (raw.length === 0) continue;
    seen.add(cut(raw));
  }
  return [...seen];
}

/** A search, read: its distinct words, folded, in the order written. */
export interface Search {
  terms: string[];
}

/**
 * Read the value of `?search=`. A search with no words is refused, not
 * answered with everything: no words is not a request to list a region.
 * Neither is a search of more than `MAX_TERMS` words answered.
 */
export function parseSearch(value: string): Search {
  const terms = words(value);
  if (terms.length === 0) {
    throw new SearchError(
      "A search needs at least one word (a run of letters or digits)",
    );
  }
  if (terms.length > MAX_TERMS) {
    throw new SearchError(
      `A search takes at most ${MAX_TERMS} words; this one has ${terms.length}`,
    );
  }
  return { terms };
}

/**
 * True when every term starts one of `recordWords`. `recordWords` must
 * come from `words`; a term may start the same word as another term.
 */
export function matchesWords(recordWords: string[], search: Search): boolean {
  return search.terms.every((term) =>
    recordWords.some((word) => word.startsWith(term))
  );
}

/** True when the record whose text is `text` is found by `search`. */
export function matches(text: string, search: Search | string): boolean {
  const s = typeof search === "string" ? parseSearch(search) : search;
  return matchesWords(words(text), s);
}

/**
 * A record's text, as its protocol sees it. `null` means the record has no
 * text a search can reach (a sealed payload, say); such a record is never
 * found by a search, which is not the same as it not being there.
 */
export type TextOf = (uri: string, payload: unknown) => string | null;

/**
 * A record's time, as its protocol sees it: a finite number, larger is
 * later, in whatever unit the protocol keeps (a note's `updatedAt` in
 * milliseconds, say). `null` means the record has no time. A store keeps no
 * time of its own that this package would read, so no time is assumed: a
 * node orders by time (`x-order=recent`) only when it is given one of
 * these.
 */
export type TimeOf = (uri: string, payload: unknown) => number | null;

const decoder = new TextDecoder("utf-8", { fatal: true });

function collect(value: unknown, into: string[], depth: number): void {
  if (depth > 32) return;
  if (typeof value === "string") into.push(value);
  else if (typeof value === "number" && Number.isFinite(value)) {
    into.push(String(value));
  } else if (Array.isArray(value)) {
    for (const item of value) collect(item, into, depth + 1);
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) collect(item, into, depth + 1);
  }
}

/**
 * The default `TextOf`: the strings and numbers in a JSON payload, keys
 * left out. A payload of bytes is read as UTF-8 JSON, and failing that as
 * UTF-8 text; bytes that are neither have no text.
 */
export const jsonText: TextOf = (_uri, payload) => {
  let value = payload;
  if (value instanceof Uint8Array) {
    let text: string;
    try {
      text = decoder.decode(value);
    } catch {
      return null;
    }
    try {
      value = JSON.parse(text);
    } catch {
      return text;
    }
  }
  const parts: string[] = [];
  collect(value, parts, 0);
  return parts.length === 0 ? null : parts.join(" ");
};
