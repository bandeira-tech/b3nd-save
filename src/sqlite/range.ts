/**
 * The part of the key order a listing has to visit.
 *
 * A listing asks for every URI that starts with a prefix. On a table keyed
 * by URI those rows are contiguous, so the walk can begin at the prefix and
 * stop at the first key past it, instead of running on to the end of the
 * table. Three things narrow it, and each selects exactly the rows the
 * wider walk would have kept:
 *
 *   - an upper bound: the prefix with its last code point incremented;
 *   - the literal a `?pattern=` begins with, which every match continues
 *     the prefix with;
 *   - a keyset cursor, which is one more bound on the same column and so
 *     replaces a bound instead of standing beside it.
 *
 * All of it assumes the table orders text by code point, which is what
 * SQLite's default collation does in a UTF-8 database and does not do in a
 * UTF-16 one. The store asks the database which it is before using any of
 * this (see `SqliteStore`), and keeps the unbounded walk when it is not.
 *
 * Pure functions, no SQL.
 */

/**
 * The smallest string that sorts after every string starting with
 * `prefix`, in code point order. `null` when there is none: an empty
 * prefix, or one made only of U+10FFFF.
 */
export function upperBound(prefix: string): string | null {
  const points = Array.from(prefix);
  while (points.length > 0) {
    const last = points.pop()!.codePointAt(0)!;
    if (last < 0x10ffff) {
      // The surrogate range is not text; step over it.
      const next = last === 0xd7ff ? 0xe000 : last + 1;
      return points.join("") + String.fromCodePoint(next);
    }
  }
  return null;
}

/**
 * Compare two strings by code point, the order UTF-8 bytes sort in. A
 * JavaScript `<` compares UTF-16 units, which puts U+10000 and above
 * before U+E000..U+FFFF.
 */
export function compareCodePoints(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  const shared = Math.min(x.length, y.length);
  for (let i = 0; i < shared; i++) {
    const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/**
 * The literal text a `LIKE` body begins with: everything before its first
 * wildcard or ASCII letter. `LIKE` folds ASCII case and a range does not,
 * so a letter ends the lead; digits and punctuation mean the same to both.
 * `body` uses `\` as its escape character.
 */
export function likeLead(body: string): string {
  let lead = "";
  for (let i = 0; i < body.length; i++) {
    let ch = body[i];
    if (ch === "%" || ch === "_") break;
    if (ch === "\\") {
      ch = body[++i] ?? "";
      if (ch === "") break;
    }
    if (/[A-Za-z]/.test(ch)) break;
    lead += ch;
  }
  return lead;
}

/** One end of a range on the URI column. */
export interface Bound {
  value: string;
  /** `>=` when true, `>` when false. An upper bound is never inclusive. */
  inclusive: boolean;
}

export interface WalkRange {
  lower: Bound;
  /** `null` when nothing sorts after everything under the prefix. */
  upper: Bound | null;
}

export interface WalkOptions {
  /** Literal text every match continues the prefix with; see {@link likeLead}. */
  lead?: string;
  /** A keyset cursor: the last URI of the page before. */
  cursor?: string;
  /** True when the cursor pages downwards (`sortOrder=desc`). */
  desc?: boolean;
}

/**
 * The range to walk for `prefix`. A cursor that lies inside the range
 * becomes one of its ends; a cursor outside it changes nothing, because the
 * range already excludes what the cursor would.
 */
export function walkRange(
  prefix: string,
  options: WalkOptions = {},
): WalkRange {
  const reach = prefix + (options.lead ?? "");
  let lower: Bound = { value: reach, inclusive: true };
  const top = upperBound(reach);
  let upper: Bound | null = top === null
    ? null
    : { value: top, inclusive: false };
  const { cursor } = options;
  if (cursor !== undefined) {
    if (options.desc) {
      if (upper === null || compareCodePoints(cursor, upper.value) < 0) {
        upper = { value: cursor, inclusive: false };
      }
    } else if (compareCodePoints(cursor, lower.value) >= 0) {
      lower = { value: cursor, inclusive: false };
    }
  }
  return { lower, upper };
}
