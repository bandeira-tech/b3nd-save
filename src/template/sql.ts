/**
 * @module
 * A template plan as a SQL `WHERE` clause, for SQLite, Postgres and MySQL.
 *
 * Every dialect gets the same two parts:
 *
 *   1. a range on the literal prefix, `uri >= prefix AND uri < upper`,
 *      which an ordinary index on the URI column can seek;
 *   2. a test on the rest, in whatever the engine has: a regular
 *      expression in Postgres and MySQL, `GLOB` plus a count of `/` in
 *      SQLite, which has no regular expressions built in.
 *
 * `exact` says whether the clause selects exactly the URIs the plan
 * names. When it is false the clause selects a superset, and the caller
 * filters the rows with the plan's `regex` (`matcher` in `./template.ts`).
 *
 * The range is only right when the column compares by code point, which
 * is not every engine's default:
 *
 *   - SQLite: the default `BINARY` collation, in a database whose text
 *     encoding is UTF-8 (the default). In a UTF-16 database the order of
 *     stored text is not code point order and the range is wrong.
 *   - Postgres: the clause says `COLLATE "C"`. For the range to use an
 *     index, build the index the same way: `(uri COLLATE "C")`.
 *   - MySQL: the column needs `utf8mb4_0900_bin`. Not `utf8mb4_bin`,
 *     which pads with spaces, so `'a '` equals `'a'` there. And not the
 *     default (`utf8mb4_0900_ai_ci`), where a query that is a range alone
 *     also returns URIs that differ only in case: run on MySQL 8.4, one
 *     of the test queries went wrong there.
 *
 * One more limit holds for SQLite: its text functions stop at a U+0000,
 * so the clause is not right for stored URIs that contain one.
 */

import type { Hole, Literal, TemplatePlan } from "./template.ts";

export type SqlDialect = "sqlite" | "postgres" | "mysql";

export interface SqlQuery {
  /** A boolean expression over the URI column, with placeholders. */
  where: string;
  /** One value per placeholder, in order. */
  args: string[];
  /** false: a superset; filter the rows with the plan's regex. */
  exact: boolean;
}

export interface SqlOptions {
  /** Name of the URI column. Default `uri`. Written into the SQL as given. */
  column?: string;
  /**
   * SQLite only. The longest `GLOB` pattern the engine takes, in bytes.
   * Durable Object SQLite refuses patterns over 50. When the pattern for
   * the part after the prefix is longer than this, it is left out and the
   * clause is a superset.
   */
  maxPatternBytes?: number;
}

/** Turn a plan into a `WHERE` clause. */
export function toSql(
  plan: TemplatePlan,
  dialect: SqlDialect,
  options: SqlOptions = {},
): SqlQuery {
  const uri = options.column ?? "uri";
  const args: string[] = [];
  const postgres = dialect === "postgres";
  const bind = (value: string) => {
    args.push(value);
    return postgres ? "$" + args.length : "?";
  };
  // Compare by code point (see the module comment).
  const col = postgres ? uri + ' COLLATE "C"' : uri;

  // No hole: one URI.
  if (plan.tail.length === 0) {
    return { where: `${col} = ${bind(plan.prefix)}`, args, exact: true };
  }

  const clauses: string[] = [];
  // A lone {+rest} after the prefix is everything strictly above the
  // prefix and below its upper bound. The range alone is exact.
  const onlyRest = plan.tail.length === 1 && plan.tail[0].kind === "hole" &&
    plan.tail[0].many;
  if (plan.prefix !== "") {
    clauses.push(`${col} ${onlyRest ? ">" : ">="} ${bind(plan.prefix)}`);
    if (plan.upper !== null) clauses.push(`${col} < ${bind(plan.upper)}`);
  } else if (onlyRest) clauses.push(`${col} <> ${bind("")}`);
  if (onlyRest) return { where: clauses.join(" AND "), args, exact: true };

  if (dialect === "postgres") {
    clauses.push(`${uri} ~ ${bind(plan.regex)}`);
    return { where: clauses.join(" AND "), args, exact: true };
  }
  if (dialect === "mysql") {
    // c: case-sensitive. n: "." also matches line terminators. And "\z"
    // for the end: in ICU a "$" also matches before a final line break.
    const regex = plan.regex.replace(/\$$/, "\\z");
    clauses.push(`REGEXP_LIKE(${uri}, ${bind(regex)}, 'cn')`);
    return { where: clauses.join(" AND "), args, exact: true };
  }

  // SQLite. GLOB is case-sensitive, and its "*" also crosses "/". When
  // no hole may hold a "/", the part after the prefix must have exactly
  // as many "/" as the template's literal text there, and that makes the
  // test exact: the wildcards are left with none.
  const pattern = plan.tail.map(globPart).join("");
  const fits = options.maxPatternBytes === undefined ||
    new TextEncoder().encode(pattern).length <= options.maxPatternBytes;
  const rest = () => `substr(${uri}, length(${bind(plan.prefix)}) + 1)`;
  if (fits) clauses.push(`${rest()} GLOB ${bind(pattern)}`);
  const anyDepth = plan.tail.some((t) => t.kind === "hole" && t.many);
  if (!anyDepth) {
    const slashes = plan.tail.reduce(
      (n, t) => n + (t.kind === "literal" ? t.text.split("/").length - 1 : 0),
      0,
    );
    clauses.push(
      `length(${rest()}) - length(replace(${rest()}, '/', '')) = ${slashes}`,
    );
  }
  return {
    // With no prefix and no pattern there is nothing to say in SQL.
    where: clauses.length > 0 ? clauses.join(" AND ") : "1 = 1",
    args,
    exact: fits && !anyDepth,
  };
}

/** One part of the tail as SQLite GLOB text. A hole is one or more characters. */
function globPart(part: Literal | Hole): string {
  if (part.kind === "hole") return "?*";
  // In GLOB, a metacharacter is taken literally inside brackets.
  return part.text.replace(/[*?[]/g, (c) => "[" + c + "]");
}
