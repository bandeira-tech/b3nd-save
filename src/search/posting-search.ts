/**
 * @module
 * Answering `?search=` from postings (`./postings.ts`), by seeking.
 *
 *     const node = postingSearch(inner, {
 *       scope: "mutable://app/orgs/{org}/",
 *       root: "mutable://app/orgs/{org}/~search/notes",
 *       heads: [1, 2, 3],
 *       keys: nodeKeys,
 *     });
 *     await node.read([
 *       "mutable://app/orgs/acme/{account}/notes/{id}?search=dent%20tue&limit=20",
 *     ]);
 *
 * Each term is read from one posting list, ordered by record URI. The
 * lists of all the terms are walked together (a leapfrog: every list
 * seeks to the furthest key any of them is at, until all agree), inside
 * the range the locator names and after its cursor. A key all lists
 * agree on is a candidate. A candidate the locator does not name is
 * dropped; the rest are checked against their leaves, a batch at a time,
 * until `limit + 1` are found. So a search reads about one key per list
 * per candidate, and one leaf per candidate, not every record in scope.
 *
 * Everything is read through the inner node's own `read`: the lists as
 * `OrderedKeys` (which `keys` makes from a node), the leaves as point
 * reads. Reads asked for at the same moment go to the inner node as one
 * batch. A locator that is not a search, and a search this index does
 * not cover, pass through untouched, so a store that does not search
 * still refuses it.
 */

import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { arrayKeys, type OrderedKeys, sortKeys } from "../template/seek.ts";
import { TemplateError, upperBound } from "../template/template.ts";
import {
  answerPage,
  compareUris,
  isSearch,
  parseSearchLocator,
  type SearchLocator,
} from "./locator.ts";
import {
  type CompiledLayout,
  compileLayout,
  decodeLeaf,
  head,
  leafMatches,
  leafOf,
  listOf,
  type PostingLayout,
} from "./postings.ts";

export interface PostingSearchOptions extends PostingLayout {
  /**
   * How to read keys in order from a node: `nodeKeys` for a node whose
   * listings run in code-point order from a cursor (SQLite),
   * `listedKeys` for one that does not.
   */
  keys: (node: ProtocolInterfaceNode) => OrderedKeys;
  /** Most keys asked for in one question. Default 256. */
  page?: number;
}

// Marks for the holes of a locator, characters no URI holds.
const ONE = "\u0001";
const MANY = "\u0002";

/**
 * A node whose reads, when several are asked for at the same moment, go
 * to `inner` as one read.
 */
function coalesce(inner: ProtocolInterfaceNode): ProtocolInterfaceNode {
  type Waiting = {
    locators: string[];
    resolve: (out: Output[]) => void;
    reject: (e: unknown) => void;
  };
  let queue: Waiting[] | null = null;
  const flush = async () => {
    const waiting = queue!;
    queue = null;
    try {
      const out = await inner.read(waiting.flatMap((w) => w.locators));
      let at = 0;
      for (const w of waiting) {
        w.resolve(out.slice(at, at + w.locators.length));
        at += w.locators.length;
      }
    } catch (e) {
      for (const w of waiting) w.reject(e);
    }
  };
  return {
    receive: (outputs) => inner.receive(outputs),
    read<T = unknown>(locators: string[]): Promise<Output<T>[]> {
      return new Promise((resolve, reject) => {
        if (queue === null) {
          queue = [];
          queueMicrotask(flush);
        }
        queue.push({
          locators,
          resolve: resolve as (out: Output[]) => void,
          reject,
        });
      });
    },
    observe: (locators, signal) => inner.observe(locators, signal),
    status: () => inner.status(),
  };
}

/**
 * Keys in order from a node that lists, but not in code-point order from
 * a cursor (the memory store sorts with `localeCompare`). Each stretch
 * under one `under` is listed whole once, sorted here, and answered from
 * that. Exact, and as costly as the node's listing.
 */
export function listedKeys(node: ProtocolInterfaceNode): OrderedKeys {
  const lists = new Map<string, Promise<OrderedKeys>>();
  return async (range) => {
    const { under } = range;
    if (/[*?#]/.test(under)) {
      throw new TemplateError(
        `A listing locator reads "*", "?" and "#" as its own marks, so keys under ${under} cannot be asked for through a node's read`,
      );
    }
    let list = lists.get(under);
    if (list === undefined) {
      list = node.read<unknown>([`${under}?fn=find&format=uris`]).then(
        ([[, answer]]) =>
          arrayKeys(sortKeys(
            (Array.isArray(answer) ? answer : []).filter((
              key,
            ): key is string => typeof key === "string"),
          )),
      );
      lists.set(under, list);
    }
    return (await list)(range);
  };
}

/** One posting list, read forward a page at a time. */
class PostingList {
  private keys: string[] = [];
  private start: { from: string; open: boolean } | null = null;
  private done = false;
  private size = 1;
  readonly below: string | null;

  /**
   * `list` is where the list starts; `under` is the part of it the
   * locator's literal prefix maps onto, which every key read starts with.
   */
  constructor(
    private readonly source: OrderedKeys,
    readonly list: string,
    readonly under: string,
    endTail: string | null,
    private readonly page: number,
  ) {
    this.below = endTail === null ? upperBound(under) : list + endTail;
  }

  /** The first tail at or after (`open`: after) `tail`, or null. */
  seek(tail: string, open: boolean): Promise<string | null> | string | null {
    const from = this.list + tail;
    if (this.start !== null && this.covers(from, open)) {
      for (const key of this.keys) {
        const d = compareUris(key, from);
        if (d > 0 || (d === 0 && !open)) return key.slice(this.list.length);
      }
      if (this.done) return null;
    }
    // Keys read one after another grow the page; a jump starts it small.
    const last = this.keys[this.keys.length - 1];
    this.size = this.start !== null && open && last === from
      ? Math.min(this.page, this.size * 2)
      : 1;
    return this.read(from, open);
  }

  private covers(from: string, open: boolean): boolean {
    const d = compareUris(from, this.start!.from);
    return d > 0 || (d === 0 && (open || !this.start!.open));
  }

  private async read(from: string, open: boolean): Promise<string | null> {
    const limit = this.size;
    const got = await this.source({
      from,
      open,
      below: this.below,
      limit,
      under: this.under,
    });
    let previous: string | null = null;
    for (const key of got) {
      const d = compareUris(key, from);
      if (
        d < 0 || (d === 0 && open) ||
        (this.below !== null && compareUris(key, this.below) >= 0) ||
        (previous !== null && compareUris(key, previous) <= 0) ||
        !key.startsWith(this.under)
      ) {
        throw new Error(
          `Asked for keys ${open ? "after" : "from"} ${
            JSON.stringify(from)
          } in order, and was answered ${JSON.stringify(key)}`,
        );
      }
      previous = key;
    }
    if (got.length > limit) {
      throw new Error(`Asked for ${limit} keys and was answered ${got.length}`);
    }
    this.keys = got;
    this.start = { from, open };
    this.done = got.length < limit;
    return got.length > 0 ? got[0].slice(this.list.length) : null;
  }
}

/**
 * The tails every list holds, ascending, from `startTail` (`open`: after
 * it). Each round, the lists not yet at the furthest tail seek to it at
 * once; when they all stand on one tail, that tail is in all of them.
 */
async function* leapfrog(
  lists: PostingList[],
  startTail: string,
  startOpen: boolean,
): AsyncGenerator<string> {
  let target = startTail;
  let open = startOpen;
  for (;;) {
    const at = await Promise.all(lists.map((l) => l.seek(target, open)));
    let furthest: string | null = null;
    for (const tail of at) {
      if (tail === null) return;
      if (furthest === null || compareUris(tail, furthest) > 0) {
        furthest = tail;
      }
    }
    if (at.every((tail) => tail === furthest)) {
      yield furthest!;
      target = furthest!;
      open = true;
    } else {
      target = furthest!;
      open = false;
    }
  }
}

/**
 * How a search locator lines up with the scope's segments: `null` when
 * the index does not cover every URI it names, else the locator's
 * segments, holes marked.
 */
function covered(c: CompiledLayout, s: SearchLocator): string[] | null {
  const marked = s.plan
    ? s.plan.prefix +
      s.plan.tail.map((t) =>
        t.kind === "literal" ? t.text : t.many ? MANY : ONE
      ).join("")
    : s.lower + MANY;
  const segs = marked.split("/");
  const d = c.segments.length;
  if (segs.length <= d) return null;
  for (let i = 0; i < d; i++) {
    const scope = c.segments[i];
    if (scope.hole === null) {
      if (segs[i] !== scope.text) return null;
    } else if (segs[i] === "" || segs[i].includes(MANY)) {
      // `{+var}` may hold a "/", so the URI may sit in no partition.
      return null;
    }
  }
  // A URI that is a partition's prefix itself has nothing after it to
  // index.
  if (segs.slice(d).join("/") === "") return null;
  return segs;
}

const escapeRegex = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The partitions a locator's segments name, in order, from the one the
 * cursor is in. A segment with a hole in it is stepped through one
 * directory at a time: one key read per value.
 */
async function* partitions(
  d: number,
  segs: string[],
  keys: OrderedKeys,
  cursor: string | undefined,
): AsyncGenerator<string> {
  async function* walk(i: number, base: string): AsyncGenerator<string> {
    if (i === d) {
      yield base;
      return;
    }
    const pattern = segs[i];
    if (!pattern.includes(ONE)) {
      yield* walk(i + 1, base + pattern + "/");
      return;
    }
    const lead = pattern.slice(0, pattern.indexOf(ONE));
    const fits = new RegExp(
      `^${pattern.split(ONE).map(escapeRegex).join("[^/]+")}$`,
      "s",
    );
    let from = base + lead;
    let open = false;
    if (cursor !== undefined && cursor.startsWith(base)) {
      const rest = cursor.slice(base.length);
      const cut = rest.indexOf("/");
      const at = base + (cut < 0 ? rest : rest.slice(0, cut));
      if (compareUris(at, from) > 0) from = at;
    }
    const below = upperBound(base + lead);
    for (;;) {
      // Asked under the locator's own literal prefix, never wider.
      const [key] = await keys({
        from,
        open,
        below,
        limit: 1,
        under: base + lead,
      });
      if (key === undefined) return;
      const rest = key.slice(base.length);
      const cut = rest.indexOf("/");
      if (cut < 0) {
        from = key;
        open = true;
        continue;
      }
      const segment = rest.slice(0, cut);
      if (fits.test(segment)) yield* walk(i + 1, base + segment + "/");
      const past = upperBound(base + segment + "/");
      if (past === null) return;
      from = past;
      open = false;
    }
  }
  yield* walk(0, "");
}

/** Wrap a node so it answers search locators from postings. */
export function postingSearch(
  inner: ProtocolInterfaceNode,
  options: PostingSearchOptions,
): ProtocolInterfaceNode {
  const c = compileLayout(options);
  const node = coalesce(inner);
  const page = Math.max(1, options.page ?? 256);
  const heads = options.heads;

  /** The token of the list a term is read from, and whether it is exact. */
  const listFor = (term: string): string => {
    const length = Array.from(term).length;
    let k = heads[0];
    for (const h of heads) if (h <= length) k = h;
    return c.token(head(term, k));
  };

  async function* matchesIn(
    s: SearchLocator,
    keys: OrderedKeys,
    prefix: string,
    need: () => number,
  ): AsyncGenerator<string> {
    const part = c.partitionAt(prefix);
    const past = upperBound(prefix);
    // Where to start: at the locator's lower end, or after its cursor.
    let start = s.lower;
    let open = false;
    if (s.cursor !== undefined && compareUris(s.cursor, start) >= 0) {
      start = s.cursor;
      open = true;
    }
    if (past !== null && compareUris(start, past) >= 0) return;
    let startTail = "";
    if (compareUris(start, prefix) >= 0) startTail = start.slice(prefix.length);
    else open = false;
    let endTail: string | null = null;
    if (s.upper !== null) {
      if (compareUris(s.upper, prefix) <= 0) return;
      if (past === null || compareUris(s.upper, past) < 0) {
        endTail = s.upper.slice(prefix.length);
      }
    }

    // Every URI the locator names starts with its lower end, so every key
    // read starts with the list and the lower end's tail: the search
    // reads no wider than the literal prefix it was asked under.
    const narrow = s.lower.startsWith(prefix)
      ? s.lower.slice(prefix.length)
      : "";
    const tokens = [...new Set(s.search.terms.map(listFor))];
    const lists = tokens.map((t) => {
      const list = listOf(part.root, t);
      return new PostingList(keys, list, list + narrow, endTail, page);
    });
    let pending: string[] = [];
    const verify = async function* () {
      const leaves = await node.read(pending.map((t) => leafOf(part.root, t)));
      const tails = pending;
      pending = [];
      for (let i = 0; i < tails.length; i++) {
        const leaf = decodeLeaf(leaves[i][0], leaves[i][1]);
        if (leaf !== null && leafMatches(c, leaf, s.search.terms)) {
          yield prefix + tails[i];
        }
      }
    };
    for await (const tail of leapfrog(lists, startTail, open)) {
      if (!s.inScope(prefix + tail)) continue;
      pending.push(tail);
      if (pending.length >= Math.min(need(), page)) {
        yield* verify();
        if (need() <= 0) return;
      }
    }
    if (pending.length > 0) yield* verify();
  }

  const search = async (s: SearchLocator, segs: string[]) => {
    const keys = options.keys(node);
    const want = s.limit === undefined ? Infinity : s.limit + 1;
    const found: string[] = [];
    const need = () => want - found.length;
    for await (
      const prefix of partitions(c.segments.length, segs, keys, s.cursor)
    ) {
      for await (const uri of matchesIn(s, keys, prefix, need)) {
        found.push(uri);
        if (need() <= 0) break;
      }
      if (need() <= 0) break;
    }
    const more = s.limit !== undefined && found.length > s.limit;
    const shown = s.limit === undefined ? found : found.slice(0, s.limit);
    if (s.rows === "uris") return answerPage(s, shown, more);
    const records = shown.length > 0 ? await node.read(shown) : [];
    const rows = records.filter(([, payload]) =>
      payload !== undefined && payload !== null
    );
    return answerPage(s, rows, more);
  };

  return {
    receive: (outputs) => inner.receive(outputs),

    async read<T = unknown>(locators: string[]): Promise<Output<T>[]> {
      const answers: (Promise<unknown> | null)[] = locators.map((locator) => {
        if (!isSearch(locator)) return null;
        const s = parseSearchLocator(locator);
        const segs = covered(c, s);
        return segs === null ? null : search(s, segs);
      });
      const passed = locators.filter((_, i) => answers[i] === null);
      const through = passed.length > 0 ? inner.read<T>(passed) : [];
      const [rest, ...found] = await Promise.all([through, ...answers]);
      let next = 0;
      return locators.map((locator, i): Output<T> =>
        answers[i] === null
          ? (rest as Output<T>[])[next++]
          : [locator, found[i] as T]
      );
    },

    observe: (locators, signal) => inner.observe(locators, signal),

    async status() {
      const status = await inner.status();
      return {
        ...status,
        details: {
          ...(status.details ?? {}),
          search:
            `read answers ?search= under ${options.scope} from postings at ${options.root}`,
        },
      };
    },
  };
}
