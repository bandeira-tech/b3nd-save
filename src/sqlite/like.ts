/**
 * What SQLite's `LIKE` means, kept here for a pattern too long to send.
 *
 * `LIKE` caps the length of its pattern. SQLite's own cap is 50,000
 * bytes; on Cloudflare Durable Object SQLite it is 50, and a statement
 * whose pattern is longer is refused ("LIKE or GLOB pattern too complex").
 * A pattern that comes from an address is easily longer: a template with
 * a literal segment of 66 characters after a hole lists as
 * `*\/u-<64 hex>/notes/**`, a body of 75 bytes.
 *
 * So a body over `LIKE_PATTERN_BYTES` is never sent as a pattern. The
 * statement keeps the range and the exact prefix test, and asks for each
 * literal stretch of the body with `instr`, which takes text of any
 * length; the rows that come back are matched here, with the meaning
 * `LIKE` gives the body. The answer is the one the `LIKE` would have
 * given, on an engine that takes it.
 *
 * Pure functions, no SQL.
 */

/**
 * The longest `LIKE` body sent as a pattern, in UTF-8 bytes: the lowest
 * cap among the SQLite builds this store runs on (Durable Objects, D1).
 * Like the bind limit, it is cut to the lowest so one store runs on all.
 */
export const LIKE_PATTERN_BYTES = 50;

const encoder = new TextEncoder();

/** True when `body` is too long to send as a `LIKE` pattern. */
export function tooLongForLike(body: string): boolean {
  return encoder.encode(body).byteLength > LIKE_PATTERN_BYTES;
}

/** One piece of a `LIKE` body: literal text, or a wildcard. */
type Piece = { text: string } | { wild: "%" | "_" };

/**
 * A `LIKE` body taken apart; `\` is its escape character. Null when the
 * body ends in a lone escape, which matches nothing.
 */
function pieces(body: string): Piece[] | null {
  const out: Piece[] = [];
  let text = "";
  const points = Array.from(body);
  for (let i = 0; i < points.length; i++) {
    let ch = points[i];
    if (ch === "%" || ch === "_") {
      if (text !== "") out.push({ text });
      text = "";
      out.push({ wild: ch });
      continue;
    }
    if (ch === "\\") {
      if (++i >= points.length) return null;
      ch = points[i];
    }
    text += ch;
  }
  if (text !== "") out.push({ text });
  return out;
}

/**
 * The test `text LIKE body ESCAPE '\'` makes, as SQLite makes it without
 * the ICU extension: `%` is any run of characters, `_` any one character,
 * ASCII letters match in either case, and every other character matches
 * itself only.
 */
export function likeMatcher(body: string): (text: string) => boolean {
  const parts = pieces(body);
  if (parts === null) return () => false;
  let source = "^";
  for (const part of parts) {
    if ("wild" in part) {
      source += part.wild === "%" ? ".*" : ".";
      continue;
    }
    for (const ch of part.text) {
      source += /[A-Za-z]/.test(ch)
        ? `[${ch.toLowerCase()}${ch.toUpperCase()}]`
        : ch.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
    }
  }
  const pattern = new RegExp(`${source}$`, "su");
  return (text) => pattern.test(text);
}

/**
 * The literal stretches of a `LIKE` body that a statement can ask for
 * with `instr`: the text between its wildcards, in lower case, longest
 * first. Every text the body matches holds each of them, ASCII case
 * aside. Only stretches of ASCII are given: `lower()` is sure of those.
 */
export function likeStretches(body: string): string[] {
  const out: string[] = [];
  for (const part of pieces(body) ?? []) {
    if ("wild" in part) continue;
    // deno-lint-ignore no-control-regex
    if (!/^[\x01-\x7f]+$/.test(part.text)) continue;
    const lower = part.text.toLowerCase();
    if (!out.includes(lower)) out.push(lower);
  }
  return out.sort((a, b) => b.length - a.length);
}
