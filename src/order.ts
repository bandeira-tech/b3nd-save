/**
 * @module
 * The one order listings come back in: URIs by code point, ascending.
 *
 * It is the byte order of UTF-8, so it is what an engine that compares
 * text as bytes already gives (SQLite in a UTF-8 database, Postgres with
 * `COLLATE "C"`, a sorted key-value store). It does not depend on a
 * locale, as `localeCompare` does, and it is not JavaScript's `<`, which
 * compares UTF-16 units and puts U+FFFF after U+10000.
 *
 * A cursor is "the URI of the last row returned", so paging is only
 * exact when the rows are in the order the cursor is compared in. Both
 * use this.
 */

/** Negative, zero or positive as `a` sorts before, with or after `b`. */
export function compareCodePoints(a: string, b: string): number {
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
