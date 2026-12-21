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
 *
 * ## For a client
 *
 * This module is also `@bandeira-tech/b3nd-save/search/text`, for a client
 * that marks what a search found, or matches on its own: `fold`, `words`,
 * `matches`, `relevance` and `matchRanges` are the functions every node
 * here calls. It imports nothing: no store, nothing of Deno or Node, only
 * what a browser's JavaScript has (`String.prototype.normalize`, Unicode
 * property escapes, `TextDecoder`). `light.test.ts` holds it to that.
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
 * that scores in floats computes it exactly. It is the key of
 * `x-order=relevance` (`rank.ts`): larger first, ties by URI.
 */
export function relevance(recordWords: string[], search: Search): number {
  let whole = 0;
  for (const term of search.terms) {
    if (recordWords.includes(term)) whole++;
  }
  return whole * RELEVANCE_WHOLE + RELEVANCE_WORDS -
    Math.min(recordWords.length, RELEVANCE_WORDS);
}

/**
 * A part of a text, `text.slice(start, end)`: indices as JavaScript counts
 * a string, in UTF-16 units.
 */
export interface TextRange {
  start: number;
  end: number;
}

const WORD_POINT = /^[\p{L}\p{N}]$/u;

/**
 * The most letters `fold` joins into one that `trace` follows. Conjoining
 * Hangul jamo join by twos and threes; nothing known joins more.
 */
const JOINED = 8;

/**
 * `fold(text)`, one code point at a time, each with the part of `text` it
 * came from. `fold` works on the whole text, and so does this: a letter is
 * lowered where it stands (a capital sigma reads its neighbours), and
 * letters are joined across characters (conjoining jamo into a syllable).
 *
 * Null when the folded text cannot be laid over the original. Each step is
 * checked against what `fold` itself computes, so a text is traced exactly
 * or not at all; `light.test.ts` goes through every code point and finds
 * none that is not.
 */
function trace(
  text: string,
): { points: string[]; start: number[]; end: number[] } | null {
  // Decompose and take the marks out, a character at a time. Decomposing
  // a text only ever moves marks past one another, and they all go. What
  // is left is kept by UTF-16 unit, each with the character it came from.
  const from: number[] = [];
  const to: number[] = [];
  let bare = "";
  let at = 0;
  // The first unit of the last character that left a letter.
  let last = 0;
  for (const char of text) {
    const next = at + char.length;
    const kept = char.charCodeAt(0) < 0x80
      ? char
      : char.normalize("NFKD").replace(MARKS, "");
    if (kept === "") {
      // Marks, and nothing else: they are written on the character before.
      if (to.length > 0 && to[to.length - 1] === at) {
        for (let k = last; k < to.length; k++) to[k] = next;
      }
    } else {
      last = from.length;
      for (let k = 0; k < kept.length; k++) {
        from.push(at);
        to.push(next);
      }
      bare += kept;
    }
    at = next;
  }
  if (bare !== text.normalize("NFKD").replace(MARKS, "")) return null;

  // By code point. One is one character's, but for the two halves of a
  // pair that only marks kept apart (a text that is not well-formed
  // UTF-16): with the marks gone they are one code point, of both.
  const start: number[] = [];
  const end: number[] = [];
  let unit = 0;
  for (const point of bare) {
    start.push(from[unit]);
    unit += point.length;
    end.push(to[unit - 1]);
  }

  // Lower case, over the whole text: one code point for one.
  const lowered = bare.toLowerCase();
  const low = Array.from(lowered);
  if (low.length !== start.length) return null;

  // Compose. Past the marks, only neighbours that are letters join.
  const folded = lowered.normalize("NFC");
  if (folded === lowered) return { points: low, start, end };
  const points: string[] = [];
  const first: number[] = [];
  const past: number[] = [];
  let pos = 0;
  for (let i = 0; i < low.length;) {
    let j = i;
    let joined = "";
    let piece = "";
    for (;;) {
      joined += low[j++];
      piece = joined.normalize("NFC");
      if (folded.startsWith(piece, pos)) break;
      if (j === low.length || j - i >= JOINED) return null;
    }
    for (const point of piece) {
      points.push(point);
      first.push(start[i]);
      past.push(end[j - 1]);
    }
    pos += piece.length;
    i = j;
  }
  return pos === folded.length ? { points, start: first, end: past } : null;
}

/**
 * Where a search's words are found in a text, as parts of the text as it
 * was written: what to mark in a title for the words typed.
 *
 *     matchRanges("Ana Souza, dentista", "dent so")
 *     // [{ start: 4, end: 6 }, { start: 11, end: 15 }]: "So", "dent"
 *
 * One range for each word of the text that a search word starts, from the
 * word's first character to the last character the search word reaches
 * (the longest, when several start it). Ranges come in order and never
 * overlap. This is the node's definition, not a likeness of it: the text
 * is folded and split as `fold` and `words` do it, and a range is the
 * written characters those letters came from. So `jose` marks "José",
 * `sao` marks "São", `file` marks "ﬁle".
 *
 * A range is exact to the written character, which is as far as marking a
 * text can go. Where that is wider than the letters matched:
 *
 *   - one character that folds to several letters (the ligature "ﬁ" is
 *     `fi`, "㎏" is `kg`, "ǆ" is `dz`) is taken whole, even when the
 *     search word ends inside it: `f` marks "ﬁ";
 *   - several characters that fold into one letter (conjoining Hangul
 *     jamo, into one syllable) are taken together;
 *   - a combining mark written after the last letter reached is taken
 *     with it (the accent of an "é" written as `e` and U+0301);
 *   - one character that folds to more than one word ("½" is `1` and `2`)
 *     gives one range for both.
 *
 * A letter is lowered where it stands, as `fold` lowers it: a capital
 * sigma is `ς` at the end of a word and `σ` inside one, so the range a
 * search word reaches is found in the whole text, never in a part of it.
 *
 * A word longer than `MAX_WORD` is its first `MAX_WORD` code points, as
 * everywhere; no range reaches past them.
 *
 * The ranges say where the words are, not that the record matches: a
 * search of two words marks the one a title holds, though the other is in
 * the body. `matches`, over the record's whole text, says whether it
 * matches. `search` is the value of `?search=`, or what `parseSearch`
 * read from it.
 *
 * Null when this text cannot be traced back to its characters (see
 * `trace`); no text is known for which that happens. Never a wrong range.
 */
export function matchRanges(
  text: string,
  search: Search | string,
): TextRange[] | null {
  const { terms } = typeof search === "string" ? parseSearch(search) : search;
  const traced = trace(text);
  if (traced === null) return null;
  const { points, start, end } = traced;
  const sizes = terms.map((term) => Array.from(term).length);
  const out: TextRange[] = [];
  for (let a = 0; a < points.length;) {
    if (!WORD_POINT.test(points[a])) {
      a++;
      continue;
    }
    let b = a + 1;
    while (b < points.length && WORD_POINT.test(points[b])) b++;
    const word = points.slice(a, Math.min(b, a + MAX_WORD)).join("");
    let reach = 0;
    terms.forEach((term, t) => {
      if (sizes[t] > reach && word.startsWith(term)) reach = sizes[t];
    });
    if (reach > 0) {
      const range = { start: start[a], end: end[a + reach - 1] };
      const before = out[out.length - 1];
      // Two words of one written character: one range.
      if (before !== undefined && range.start < before.end) {
        before.end = Math.max(before.end, range.end);
      } else out.push(range);
    }
    a = b;
  }
  return out;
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
