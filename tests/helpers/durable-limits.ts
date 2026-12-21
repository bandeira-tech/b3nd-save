/**
 * What Durable Object SQLite refuses that SQLite elsewhere takes, so a
 * stand-in over a local database can refuse it too and a test fails where
 * a Durable Object would:
 *
 *   - a `LIKE` or `GLOB` whose pattern is over 50 bytes ("LIKE or GLOB
 *     pattern too complex");
 *   - a statement that binds more than 100 values ("too many SQL
 *     variables");
 *   - a compound `SELECT` of more than 5 terms ("too many terms in
 *     compound SELECT").
 *
 * All were measured in local `workerd` (`src/durable/durable.test.ts`
 * asks the engine it runs on for the pattern and the compound caps).
 */

const encoder = new TextEncoder();

/**
 * The pattern each `LIKE` or `GLOB` of a statement is bound: the value of
 * the placeholder that follows the keyword.
 */
export function boundPatterns(
  sql: string,
  args: readonly unknown[],
): unknown[] {
  const out: unknown[] = [];
  const keyword = /\b(?:LIKE|GLOB)\s+\?/gi;
  for (let m = keyword.exec(sql); m !== null; m = keyword.exec(sql)) {
    const before = sql.slice(0, m.index + m[0].length - 1);
    out.push(args[(before.match(/\?/g) ?? []).length]);
  }
  return out;
}

/**
 * Why a Durable Object would refuse the statement, as its error says it;
 * null when it would take it. A `LIKE` or `GLOB` whose pattern is not a
 * bound value cannot be measured here, and is refused as well.
 */
export function durableRefuses(
  sql: string,
  args: readonly unknown[],
): string | null {
  if (args.length > 100) return "too many SQL variables: SQLITE_ERROR";
  if ((sql.match(/\bUNION\b/gi) ?? []).length + 1 > 5) {
    return "too many terms in compound SELECT: SQLITE_ERROR";
  }
  const keywords = sql.match(/\b(?:LIKE|GLOB)\b/gi) ?? [];
  const patterns = boundPatterns(sql, args);
  if (patterns.length !== keywords.length) {
    return `a LIKE or GLOB with no bound pattern: ${sql}`;
  }
  for (const pattern of patterns) {
    if (
      typeof pattern !== "string" || encoder.encode(pattern).byteLength > 50
    ) return "LIKE or GLOB pattern too complex: SQLITE_ERROR";
  }
  return null;
}
