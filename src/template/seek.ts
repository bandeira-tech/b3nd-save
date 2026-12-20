/**
 * Answering a template by seeking.
 *
 * `toSql` turns a plan into one clause: a range under the literal prefix
 * and a pattern for the rest. That reads every row under the prefix. For
 * `mutable://app/users/alice/notes/{id}` the prefix is the whole
 * collection and nothing is wasted. For
 * `mutable://app/users/{user}/notes/{id}` the prefix is `…/users/`, and
 * the clause reads every user's everything to find the notes.
 *
 * A store that keeps its keys in order can do better without knowing what
 * a template is. All it has to answer is "the next keys at or after here,
 * below there". The walk below asks that question once per directory it
 * steps over: at a `{var}` it takes the first key, reads off the directory
 * that key sits in, goes into it if the template continues there, and then
 * asks for the first key past the whole directory. So what it reads is one
 * key per directory stepped over, plus the keys under the last one.
 *
 * Nothing here is specific to a database. `OrderedKeys` is one function;
 * a SQL table, a Redis sorted set, a sorted array and any b3nd node whose
 * listings can start after a cursor all supply it (see the adapters at the
 * end). The walk is exact: it yields the URIs `matcher(plan)` accepts, in
 * ascending order, and no others.
 */

import type { ProtocolInterfaceNode } from "@bandeira-tech/b3nd-core/types";
import {
  matcher,
  TemplateError,
  type TemplatePlan,
  upperBound,
} from "./template.ts";

/** One question to a store: the next keys in a stretch of its key order. */
export interface KeyRange {
  /** Where the stretch starts. */
  from: string;
  /** false: `from` itself counts. true: only keys after it. */
  open: boolean;
  /** Keys sort below this. `null`: the stretch has no upper end. */
  below: string | null;
  /** Answer at most this many. */
  limit: number;
  /**
   * Text every key in the stretch starts with. An adapter that can only
   * list under a prefix uses it; one that compares keys can ignore it.
   */
  under: string;
}

/**
 * A store's keys in code point order (the order UTF-8 bytes sort in):
 * up to `limit` of them from the stretch asked for, ascending.
 */
export type OrderedKeys = (range: KeyRange) => Promise<string[]> | string[];

/**
 * A place in the walk: every URI the plan names that sorts before it has
 * been yielded, and none at or after it has. (`open`: `from` itself is
 * before the mark.)
 */
export interface SeekMark {
  from: string;
  open: boolean;
}

export interface SeekOptions {
  /**
   * The most keys asked for in one question where every key might be an
   * answer. Default 256. Questions that step over directories ask for far
   * fewer.
   */
  page?: number;
  /** Yield only URIs after this one: a cursor over the answer. */
  after?: string;
  /**
   * Take the walk up again from a mark it reported. Use this, not
   * `after`, when the walk was stopped by what it read and not by what
   * it answered: between two answers a walk can read many keys, and only
   * the walk knows how far it got.
   */
  resume?: SeekMark;
  /**
   * Told before each question where the walk has got to. Keep the last
   * one. If the walk then stops because `keys` refused (a budget ran
   * out), `resume` from it loses nothing and repeats nothing. A consumer
   * that stops by itself part-way should resume from the later of the
   * last mark and the last URI it was handed.
   */
  onMark?: (mark: SeekMark) => void;
}

/** Compare by code point. A JavaScript `<` compares UTF-16 units. */
function byCodePoint(a: string, b: string): number {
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
 * The URIs a plan names, in ascending order, read from `keys` by seeking.
 */
export async function* seekWalk(
  p: TemplatePlan,
  keys: OrderedKeys,
  options: SeekOptions = {},
): AsyncGenerator<string> {
  const page = Math.max(2, options.page ?? 256);
  const accepts = matcher(p);
  // Where the walk may start: after a URI, or at a mark, whichever is
  // further on.
  let start: SeekMark | null = options.resume ?? null;
  if (options.after !== undefined) {
    const d = start === null ? 1 : byCodePoint(options.after, start.from);
    if (d >= 0) start = { from: options.after, open: true };
  }

  // The last thing learnt: "the first key at or after `from` is `first`".
  // Stepping into a directory starts by asking for the first key in it,
  // which is the key that led there, so that question is answered from
  // here and not asked again.
  let known: { from: string; open: boolean; first: string } | null = null;

  // What comes back is checked against what was asked: inside the stretch
  // and ascending. A source that answers anything else would make the walk
  // wrong or endless, so it is refused loudly instead.
  const inStretch = (
    got: string[],
    from: string,
    open: boolean,
    below: string | null,
  ): string[] => {
    let previous: string | null = null;
    for (const key of got) {
      const start = byCodePoint(key, from);
      if (
        start < 0 || (start === 0 && open) ||
        (below !== null && byCodePoint(key, below) >= 0) ||
        (previous !== null && byCodePoint(key, previous) <= 0)
      ) {
        throw new Error(
          `Asked for keys ${open ? "after" : "from"} ${JSON.stringify(from)}${
            below === null ? "" : ` below ${JSON.stringify(below)}`
          }, in order, and was answered ${JSON.stringify(key)}`,
        );
      }
      previous = key;
    }
    return got;
  };

  // Where a question really starts, once the place the walk was told to
  // start from is taken into account.
  const placed = (from: string, open: boolean): SeekMark => {
    if (start !== null) {
      const d = byCodePoint(start.from, from);
      if (d > 0 || (d === 0 && start.open)) return start;
    }
    return { from, open };
  };

  // True when the key already held is the first key of this question.
  const held = (from: string, open: boolean): boolean => {
    if (known === null) return false;
    const at = placed(from, open);
    const begin = byCodePoint(at.from, known.from);
    const end = byCodePoint(at.from, known.first);
    return (begin > 0 || (begin === 0 && (at.open || !known.open))) &&
      (end < 0 || (end === 0 && !at.open));
  };

  // Every question goes through here.
  const ask = async (
    under: string,
    asked: string,
    askedOpen: boolean,
    limit: number,
  ): Promise<string[]> => {
    const { from, open } = placed(asked, askedOpen);
    options.onMark?.({ from, open });
    const below = upperBound(under);
    if (limit === 1 && known !== null && held(asked, askedOpen)) {
      return below === null || byCodePoint(known.first, below) < 0
        ? inStretch([known.first], from, open, below)
        : [];
    }
    const got = inStretch(
      await keys({ from, open, below, limit, under }),
      from,
      open,
      below,
    );
    if (got.length > limit) {
      throw new Error(`Asked for ${limit} keys and was answered ${got.length}`);
    }
    if (got.length > 0) known = { from, open, first: got[0] };
    return got;
  };

  async function* walk(base: string, at: number): AsyncGenerator<string> {
    // Nothing left to fill in: `base` is one URI, there or not.
    if (at === p.tail.length) {
      const [first] = await ask(base, base, false, 1);
      if (first === base) yield base;
      return;
    }
    const part = p.tail[at];
    if (part.kind === "literal") {
      yield* walk(base + part.text, at + 1);
      return;
    }

    // `{+var}`: anything under `base` may match, so read it all, in pages.
    if (part.many) {
      let from = base;
      let open = false;
      // If the key that led here is the first one, take it as held and
      // read on from it; a walk taken up again then spends what it reads
      // on new ground.
      let limit = held(base, false) ? 1 : page;
      for (;;) {
        const got = await ask(base, from, open, limit);
        for (const key of got) if (accepts(key) !== null) yield key;
        if (got.length < limit) return;
        from = got[got.length - 1];
        open = true;
        limit = page;
      }
    }

    // `{var}`: one path segment. What follows it in the template is either
    // nothing, or literal text. Text up to the first "/" still belongs to
    // this segment (`{id}.md`); a "/" means the template goes deeper.
    const next = p.tail[at + 1];
    const text = next?.kind === "literal" ? next.text : "";
    const slash = text.indexOf("/");
    const ending = slash < 0 ? text : text.slice(0, slash);
    const deeper = slash >= 0;
    const fits = (segment: string) =>
      segment.length > ending.length && segment.endsWith(ending);

    let from = base;
    let open = false;
    // Start small: where directories are stepped over, one key says which
    // directory comes next and the rest of a page would be read for
    // nothing. Grow while keys are being used one after another. Where
    // the key that led here is the first one, it is taken as held and not
    // read again, so a walk taken up again spends what it reads on new
    // ground and always moves forward.
    const least = deeper ? 1 : 2;
    let limit = held(base, false) ? 1 : least;
    for (;;) {
      const got = await ask(base, from, open, limit);
      let stepped = false;
      for (const key of got) {
        const rest = key.slice(base.length);
        const cut = rest.indexOf("/");
        if (cut < 0) {
          // A key at this level. It is an answer only if the template
          // ends here too.
          if (!deeper && fits(rest)) yield key;
          from = key;
          open = true;
          continue;
        }
        // A key inside a directory at this level. Go in if the template
        // continues there, then step past the whole directory.
        const segment = rest.slice(0, cut);
        const directory = base + segment + "/";
        if (deeper && fits(segment)) {
          yield* walk(base + segment + text.slice(ending.length), at + 2);
        }
        const past = upperBound(directory);
        if (past === null) return;
        from = past;
        open = false;
        stepped = true;
        break;
      }
      if (stepped) limit = least;
      else if (got.length < limit) return;
      else limit = Math.min(page, Math.max(least, limit * 2));
    }
  }

  yield* walk(p.prefix, 0);
}

/** Every URI a plan names, by seeking. `limit` stops the walk early. */
export async function seekAll(
  p: TemplatePlan,
  keys: OrderedKeys,
  options: SeekOptions & { limit?: number } = {},
): Promise<string[]> {
  const found: string[] = [];
  if (options.limit !== undefined && options.limit <= 0) return found;
  for await (const uri of seekWalk(p, keys, options)) {
    found.push(uri);
    if (options.limit !== undefined && found.length >= options.limit) break;
  }
  return found;
}

// ── what a store supplies ───────────────────────────────────────────

/** Keys kept in memory. `sorted` must be in code point order. */
export function arrayKeys(sorted: readonly string[]): OrderedKeys {
  return ({ from, open, below, limit }) => {
    // The first index whose key is at or after `from` (after it, if open).
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const d = byCodePoint(sorted[mid], from);
      if (d < 0 || (open && d === 0)) low = mid + 1;
      else high = mid;
    }
    const out: string[] = [];
    for (let i = low; i < sorted.length && out.length < limit; i++) {
      if (below !== null && byCodePoint(sorted[i], below) >= 0) break;
      out.push(sorted[i]);
    }
    return out;
  };
}

/** Sort keys the way `arrayKeys` and the stores order them. */
export const sortKeys = (keys: Iterable<string>): string[] =>
  [...keys].sort(byCodePoint);

export interface SeekSql {
  /** A whole `WHERE … ORDER BY … LIMIT …` tail, with placeholders. */
  tail: string;
  /** One value per placeholder, in order. The last is the limit. */
  args: (string | number)[];
}

/**
 * The same question as SQL, for a table with a column of URIs that is
 * indexed and compared by code point: SQLite in a UTF-8 database,
 * Postgres (the clause says `COLLATE "C"`), MySQL with a `_bin` collation
 * that does not pad. One row read per row answered.
 */
export function toSeekSql(
  range: KeyRange,
  dialect: "sqlite" | "postgres" | "mysql",
  column = "uri",
): SeekSql {
  const args: (string | number)[] = [];
  const postgres = dialect === "postgres";
  const bind = (value: string | number) => {
    args.push(value);
    return postgres ? "$" + args.length : "?";
  };
  const col = postgres ? `${column} COLLATE "C"` : column;
  let tail = `WHERE ${col} ${range.open ? ">" : ">="} ${bind(range.from)}`;
  if (range.below !== null) tail += ` AND ${col} < ${bind(range.below)}`;
  tail += ` ORDER BY ${col} LIMIT ${bind(range.limit)}`;
  return { tail, args };
}

/** The same question for `ZRANGEBYLEX key min max LIMIT 0 count`. */
export function toSeekRedis(
  range: KeyRange,
): { min: string; max: string; count: number } {
  return {
    min: (range.open ? "(" : "[") + range.from,
    max: range.below === null ? "+" : "(" + range.below,
    count: range.limit,
  };
}

/**
 * The largest convenient string below `key`: nothing sorts between the
 * two except strings that start with the result. Used to turn "at or
 * after" into the "after" a listing cursor means.
 */
function justBelow(key: string): string {
  const points = Array.from(key);
  const last = points.pop();
  if (last === undefined) return "";
  const code = last.codePointAt(0)!;
  // `x\0` has exactly one string between it and nothing: `x`.
  if (code === 0) return points.join("");
  const down = code === 0xe000 ? 0xd7ff : code - 1;
  return points.join("") + String.fromCodePoint(down) + "\u{10ffff}";
}

/**
 * The same question asked of any b3nd node, through `read` and the
 * listing grammar it already serves: a deep listing under `under`, by
 * URI, from a cursor, with a limit. No new operation and nothing added to
 * the store; how cheaply the node answers is the node's business. A node
 * whose store seeks to a cursor (the SQLite store does) reads about one
 * row per key answered. One that sorts in memory reads the listing whole
 * each time, and is better asked with `toGlobLocator`.
 */
export function nodeKeys(node: ProtocolInterfaceNode): OrderedKeys {
  return async ({ from, open, below, limit, under }) => {
    if (/[*?#]/.test(under)) {
      throw new TemplateError(
        `A listing locator reads "*", "?" and "#" as its own marks, so keys under ${under} cannot be asked for through a node's read`,
      );
    }
    const out: string[] = [];
    // A listing cursor means "after". "At or after `from`" is asked as
    // "after the string just below `from`"; the rare key that sorts
    // between the two is skipped, and the listing asked again past it.
    let cursor = open ? from : from === under ? null : justBelow(from);
    // A listing never answers its own prefix as a key (the memory store
    // leaves it out), yet `under` itself may be one. When the stretch
    // starts at `under`, ask for it as a point read in the same round.
    let self = !open && from === under;
    for (;;) {
      const want = limit - out.length;
      const locator = `${under}?fn=find&format=uris&sortBy=uri&limit=${want}` +
        (cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`);
      const asked = self ? [locator, `${under}?fn=read`] : [locator];
      const answers = await node.read<unknown>(asked);
      const answer = answers[0][1];
      // A listing with a limit ends in a marker for the next page; the
      // keys are the strings.
      const raw = (Array.isArray(answer) ? answer : []).filter((
        entry,
      ): entry is string => typeof entry === "string");
      if (self) {
        self = false;
        const found = answers[1][1];
        if (found !== null && found !== undefined) {
          if (below !== null && byCodePoint(under, below) >= 0) return out;
          out.push(under);
          if (out.length >= limit) return out;
        }
      }
      for (const key of raw) {
        if (key === under) continue;
        if (out.length >= limit) return out;
        if (below !== null && byCodePoint(key, below) >= 0) return out;
        const d = byCodePoint(key, from);
        if (d > 0 || (d === 0 && !open)) out.push(key);
      }
      if (out.length >= limit || raw.length < want) return out;
      cursor = raw[raw.length - 1];
    }
  };
}
