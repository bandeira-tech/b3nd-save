/**
 * @module
 * A template plan as Redis arguments.
 *
 * Redis has two ways to find keys by shape, and neither can say "one
 * path segment": its glob `*` crosses `/`, and it has no repetition of a
 * character class. So both forms answer a superset, and the node filters
 * what comes back with the plan's `regex` (`matcher` in `./template.ts`).
 *
 *   - `match`: for `SCAN cursor MATCH <match>` over keys that are URIs.
 *     It walks the whole keyspace, so it suits small stores only.
 *   - `lex`: for `ZRANGEBYLEX <index> <min> <max>` over a sorted set that
 *     holds every URI with the same score. Redis orders such a set by
 *     bytes, so this is the prefix range, and it is the form to use at
 *     any size. A lone `{+rest}` after the prefix needs nothing more:
 *     the range is then exact.
 */

import type { TemplatePlan } from "./template.ts";

export interface RedisQuery {
  /** Glob for `SCAN … MATCH`. */
  match: string;
  /** Bounds for `ZRANGEBYLEX`, already carrying their `[` / `(` / `+` marks. */
  lex: { min: string; max: string };
  /** true: the `lex` range alone is the answer. false: filter with the plan's regex. */
  exact: boolean;
}

const escapeGlob = (text: string) =>
  text.replace(/[*?[\]\\]/g, (c) => "\\" + c);

/** Turn a plan into arguments for `SCAN … MATCH` and `ZRANGEBYLEX`. */
export function toRedis(plan: TemplatePlan): RedisQuery {
  const match = escapeGlob(plan.prefix) +
    plan.tail.map((t) => t.kind === "literal" ? escapeGlob(t.text) : "*")
      .join("");
  if (plan.tail.length === 0) {
    return {
      match,
      lex: { min: `[${plan.prefix}`, max: `[${plan.prefix}` },
      exact: true,
    };
  }
  const onlyRest = plan.tail.length === 1 && plan.tail[0].kind === "hole" &&
    plan.tail[0].many;
  return {
    match,
    lex: {
      // Strictly above the prefix, the empty one included: a hole always
      // holds something.
      min: `(${plan.prefix}`,
      max: plan.upper === null ? "+" : `(${plan.upper}`,
    },
    exact: onlyRest,
  };
}
