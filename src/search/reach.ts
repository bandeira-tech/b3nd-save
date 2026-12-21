/**
 * @module
 * What a fill reads: the listings that hold every record an index can
 * hold, and no more than its templates' literal text keeps out.
 *
 *     const reach = coversReach(declared.declaration.covers);
 *     // [{ prefix: "mutable://app/orgs/", glob: "*\/*\/notes/**" }]
 *     let mark: string | null = null;
 *     do {
 *       ({ mark } = await backfillReach(reach, { from: mark ?? undefined, budget: 500 },
 *         (r, run) => backfillElasticsearchSearch(store, options, { ...r, ...run })));
 *     } while (mark !== null);
 *
 * A declaration's `covers` are templates. Each is read from its literal
 * prefix (`literalScope`, cut back to a "/"), never from a root above it,
 * and below that prefix through a glob that keeps the template's literal
 * segments: `{var}` is `*`, `{+var}` is `**`, and the last segment is `**`
 * (a walk, `fn=find`, takes a glob that has one). A store that pushes a glob
 * down (the SQLite store makes it a `LIKE` on the part of the URI below the
 * prefix; a glob too long for the engine's `LIKE`, as one that keeps a
 * literal segment of 66 characters is in a Durable Object, it asks for
 * with exact tests and matches itself) hands back only the records the
 * template can name, so an index of one app among five reads about a
 * fifth of what lies under their common prefix.
 *
 * A glob is a superset of its template (a `*` may match an empty segment,
 * a `{var}` may not), never a subset; what is listed is still checked
 * against `covers` by whoever indexes it. Two templates under one prefix
 * with different globs, or one prefix under another, are read as the
 * outer prefix whole (`**`): a listing has no "or".
 */

import { plan, upperBound } from "../template/template.ts";
import type { FollowBackfillResult } from "./follow.ts";
import { compareUris, literalScope } from "./locator.ts";

/** One listing a fill reads, a page at a time: `${prefix}${glob}?fn=find`. */
export interface Reach {
  /** Literal: no wildcard. Ends in "/" unless the glob is `**`. */
  prefix: string;
  /** Below the prefix: `**` for everything, or a glob of `src/url.ts`. */
  glob: string;
}

/** Characters a glob reads as wildcards; a template's text holding one is listed whole. */
const WILD = /[*?[\]\\]/;

/** A template's reach; `deep` adds everything below what it names. */
function templateReach(template: string, deep: boolean): Reach {
  if (typeof template !== "string") {
    throw new Error(`a template must be a string: ${template}`);
  }
  if (deep && !template.includes("{")) {
    // A prefix: everything that starts with it, as it is listed.
    if (template === "" || /[*?#]/.test(template)) {
      throw new Error(`${template} cannot be listed as itself`);
    }
    return { prefix: template, glob: "**" };
  }
  const literal = literalScope(template);
  const prefix = literal.slice(0, literal.lastIndexOf("/") + 1);
  if (prefix === "" || /[*?#{]/.test(prefix)) {
    throw new Error(
      `${template} has no literal prefix ending in "/" to list from`,
    );
  }
  const p = plan(template);
  let glob = p.prefix.slice(prefix.length);
  if (WILD.test(glob)) return { prefix, glob: "**" };
  for (const piece of p.tail) {
    if (piece.kind === "hole") glob += piece.many ? "**" : "*";
    else if (WILD.test(piece.text)) return { prefix, glob: "**" };
    else glob += piece.text;
  }
  if (deep) {
    // A prefix names everything that starts with it, not only what lies
    // in the folder it ends in.
    if (glob !== "" && !glob.endsWith("/")) return { prefix, glob: "**" };
    glob += "**";
  }
  // `**` inside a segment (`a{+x}b`) is not a glob every store reads.
  const segments = glob.split("/");
  if (segments.some((s) => s.includes("**") && s !== "**")) {
    return { prefix, glob: "**" };
  }
  // A walk (`fn=find`) takes a glob with `**` in it: the last segment
  // becomes `**`, which also lists what lies below the records named
  // (`events/{id}/status`). Never fewer.
  if (!segments.includes("**")) {
    segments[segments.length - 1] = "**";
    glob = segments.join("/");
  }
  return { prefix, glob: glob === "" ? "**" : glob };
}

/** Merge reaches: one per prefix, none inside another, in code-point order. */
function merged(reaches: Reach[]): Reach[] {
  const byPrefix = new Map<string, Set<string>>();
  for (const r of reaches) {
    const globs = byPrefix.get(r.prefix) ?? new Set<string>();
    globs.add(r.glob);
    byPrefix.set(r.prefix, globs);
  }
  const prefixes = [...byPrefix.keys()];
  const outer = prefixes.filter((p) =>
    !prefixes.some((q) => q !== p && p.startsWith(q))
  );
  return outer.sort(compareUris).map((prefix) => {
    const inner = prefixes.some((q) => q !== prefix && q.startsWith(prefix));
    const globs = byPrefix.get(prefix)!;
    return {
      prefix,
      glob: inner || globs.size > 1 ? "**" : [...globs][0],
    };
  });
}

/**
 * The reach of a declaration's `covers`: each template matched whole, read
 * from its literal prefix through the glob of what follows it.
 */
export function coversReach(covers: string[]): Reach[] {
  if (!Array.isArray(covers) || covers.length === 0) {
    throw new Error("coversReach: covers is a list of at least one template");
  }
  return merged(covers.map((t) => templateReach(t, false)));
}

/**
 * The reach of an FTS5 `scope`: each entry a prefix, or a template whose
 * holes are whole segments, with everything below what it names.
 */
export function scopeReach(scope: string[]): Reach[] {
  return merged(scope.map((entry) => templateReach(entry, true)));
}

/** One backfill run, as `backfillReach` hands it to the strategy's. */
export interface ReachRun {
  /** Go on after this URI; absent: from the head of the reach. */
  from?: string;
  /** Records to list at most, past the first page boundary. */
  budget?: number;
}

/**
 * Run a strategy's backfill over each reach in turn, as one walk with one
 * mark. `run.from` is where the last run stopped; reaches before it are
 * done. A reach finished with budget left goes on to the next; the mark of
 * a reach finished with none left is the bound above its prefix, which no
 * URI it holds reaches. Null once the last reach is done.
 */
export async function backfillReach(
  reaches: Reach[],
  run: ReachRun,
  one: (reach: Reach, run: ReachRun) => Promise<FollowBackfillResult>,
): Promise<FollowBackfillResult> {
  if (!Array.isArray(reaches) || reaches.length === 0) {
    throw new Error("backfillReach: reaches is required");
  }
  for (const r of reaches) {
    if (
      typeof r?.prefix !== "string" || r.prefix === "" ||
      /[*?#{]/.test(r.prefix) || typeof r.glob !== "string" || r.glob === ""
    ) {
      throw new Error(
        `backfillReach: a reach is a literal prefix and a glob: ${
          JSON.stringify(r)
        }`,
      );
    }
  }
  const sorted = merged(reaches);
  if (sorted.length !== reaches.length) {
    throw new Error(
      "backfillReach: reaches must be one per prefix, none inside another",
    );
  }
  const budget = run.budget ?? Infinity;
  let records = 0;
  let removed = 0;
  for (const reach of sorted) {
    let from: string | undefined;
    if (run.from !== undefined) {
      if (run.from.startsWith(reach.prefix)) from = run.from;
      else if (compareUris(run.from, reach.prefix) > 0) continue;
    }
    const left = budget - records;
    const result = await one(
      reach,
      left === Infinity ? { from } : { from, budget: left },
    );
    records += result.records;
    removed += result.removed ?? 0;
    if (result.mark !== null) return { mark: result.mark, records, removed };
    if (records >= budget && reach !== sorted[sorted.length - 1]) {
      // Above every URI under this prefix, and not past the next one.
      const above = upperBound(reach.prefix);
      if (above !== null) return { mark: above, records, removed };
    }
  }
  return { mark: null, records, removed };
}
