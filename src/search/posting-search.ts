/**
 * @module
 * Answering `?search=` from postings (`./postings.ts`), by seeking.
 *
 *     const node = postingSearch(inner, {
 *       scope: "mutable://app/orgs/{org}/",
 *       root: "mutable://app/orgs/{org}/~search/notes",
 *       heads: [1, 2, 3],
 *       keys: nodeKeys,
 *       page: 256,
 *     });
 *     await node.read([
 *       "mutable://app/orgs/acme/{account}/notes/{id}?search=dent%20tue&limit=20",
 *     ]);
 *
 * Each term is read from one posting list, ordered by record URI: the
 * list of its head, or, for a term longer than its head, the lists of
 * the few whole words it starts, walked as one. The lists of all the
 * terms are walked together (a leapfrog: every list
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
import { describeError, searchRefusal } from "./refusal.ts";
import type { OrderedKeys } from "../template/seek.ts";
import { upperBound } from "../template/template.ts";
import {
  answerPage,
  askedAfter,
  compareUris,
  isSearch,
  parseSearchLocator,
  type SearchLocator,
} from "./locator.ts";
import { refuseOrder } from "./rank.ts";
import {
  type CompiledLayout,
  compileLayout,
  decodeLeaf,
  head,
  leafMatches,
  leafOf,
  listOf,
  type PostingLayout,
  wordListOf,
  wordsOf,
} from "./postings.ts";

export interface PostingSearchOptions extends PostingLayout {
  /**
   * How to read keys in code-point order from a node: `nodeKeys`, or a
   * store's own seek. Keys answered out of order are refused.
   */
  keys: (node: ProtocolInterfaceNode) => OrderedKeys;
  /**
   * Most keys asked for in one question. Required, a whole number from 1:
   * the measures here ran 256.
   */
  page: number;
  /**
   * Keys asked for when a list is first read and after a jump. Default
   * 4, which read about as few keys as 1 and took fewer round trips in
   * `tests/postings-measure.ts`. More: fewer round trips where lists
   * interleave, for more keys.
   */
  firstPage?: number;
}

// The most words a term longer than its head is read through at once;
// past it, the term's head list is read and checked against leaves. A
// term with no head list at all would be checked against every leaf, so
// it is read through many more words first.
const UNION = 16;
const WIDE_UNION = 128;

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

/** Something a leapfrog can seek through: tails, ascending. */
interface Seeker {
  /** The first tail at or after (`open`: after) `tail`, or null. */
  seek(tail: string, open: boolean): Promise<string | null> | string | null;
}

/** One posting list, read forward a page at a time. */
class PostingList implements Seeker {
  private keys: string[] = [];
  private start: { from: string; open: boolean } | null = null;
  private done = false;
  private size: number;
  private used = 0;
  private handed: string | null = null;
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
    private readonly first: number,
  ) {
    this.size = first;
    this.below = endTail === null ? upperBound(under) : list + endTail;
  }

  seek(tail: string, open: boolean): Promise<string | null> | string | null {
    const from = this.list + tail;
    if (this.start !== null && this.covers(from, open)) {
      for (const key of this.keys) {
        const d = compareUris(key, from);
        if (d > 0 || (d === 0 && !open)) return this.hand(key);
      }
      if (this.done) return null;
    }
    // A page whose keys were all used grows the next; one mostly jumped
    // over starts it again at one key.
    if (this.start !== null && this.used >= this.keys.length) {
      this.size = Math.min(this.page, this.size * 2);
    } else if (this.used * 2 < this.keys.length) this.size = this.first;
    return this.read(from, open);
  }

  private hand(key: string): string {
    if (key !== this.handed) {
      this.handed = key;
      this.used++;
    }
    return key.slice(this.list.length);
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
    this.used = 0;
    return got.length > 0 ? this.hand(got[0]) : null;
  }
}

/** The tails of several lists as one: a term that starts several words. */
class UnionList implements Seeker {
  constructor(private readonly lists: PostingList[]) {}

  async seek(tail: string, open: boolean): Promise<string | null> {
    const at = await Promise.all(this.lists.map((l) => l.seek(tail, open)));
    let least: string | null = null;
    for (const t of at) {
      if (t !== null && (least === null || compareUris(t, least) < 0)) {
        least = t;
      }
    }
    return least;
  }
}

/**
 * The tails every list holds, ascending, from `startTail` (`open`: after
 * it). Each round, the lists not yet at the furthest tail seek to it at
 * once; when they all stand on one tail, that tail is in all of them.
 */
async function* leapfrog(
  lists: Seeker[],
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
  const page = options.page;
  if (!Number.isInteger(page) || page < 1) {
    throw new Error(
      `postingSearch: page is required, the most keys asked for in one question, a whole number from 1; got ${
        String(page)
      }`,
    );
  }
  const first = Math.min(page, Math.max(1, options.firstPage ?? 4));
  const heads = options.heads;

  /** The head a term is read from: its longest head length, and exact? */
  const headFor = (
    term: string,
  ): { token: string | null; exact: boolean } => {
    const length = Array.from(term).length;
    let k = 0;
    for (const h of heads) if (h <= length) k = h;
    if (k === 0) return { token: null, exact: false };
    return { token: c.token(head(term, k)), exact: k === length };
  };

  /**
   * The words a term starts, read from the whole-word lists one key per
   * word, up to `most + 1`.
   */
  const wordsStarting = async (
    keys: OrderedKeys,
    root: string,
    term: string,
    most: number,
  ): Promise<string[]> => {
    const base = wordsOf(root);
    const under = base + term;
    const below = upperBound(under);
    const found: string[] = [];
    let from = under;
    while (found.length <= most) {
      const [key] = await keys({ from, open: false, below, limit: 1, under });
      if (key === undefined) break;
      const word = key.slice(base.length, key.indexOf("/", base.length));
      found.push(word);
      const past = upperBound(wordListOf(root, word));
      if (past === null) break;
      from = past;
    }
    return found;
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
    const posting = (list: string, start = first) =>
      new PostingList(keys, list, list + narrow, endTail, page, start);
    const seekers = new Map<string, Seeker>();
    for (const term of s.search.terms) {
      const { token, exact } = headFor(term);
      // A term longer than its head, read from the lists of the words it
      // starts when they are few. Only where the locator names the whole
      // partition: the word lists are listed across all of it.
      if (!exact && c.layout.words && narrow === "") {
        const most = token === null ? WIDE_UNION : UNION;
        const starts = await wordsStarting(keys, part.root, term, most);
        if (starts.length === 0) return;
        if (starts.length <= most) {
          // Many lists in one: each starts at one key.
          const lists = starts.map((w) =>
            posting(wordListOf(part.root, w), starts.length > 1 ? 1 : first)
          );
          seekers.set(
            `~${starts.join(" ")}`,
            lists.length === 1 ? lists[0] : new UnionList(lists),
          );
          continue;
        }
      }
      // No head to read it from: every record with a leaf is a candidate.
      const list = token === null
        ? leafOf(part.root, "")
        : listOf(part.root, token);
      if (!seekers.has(list)) seekers.set(list, posting(list));
    }

    // Leaves are read a batch at a time: as many as are still needed, and
    // more when candidates fail (stale postings, longer terms).
    let batch = Math.min(need(), page);
    let pending: string[] = [];
    const verify = async function* () {
      const leaves = await node.read(pending.map((t) => leafOf(part.root, t)));
      const tails = pending;
      pending = [];
      let found = 0;
      for (let i = 0; i < tails.length; i++) {
        const leaf = decodeLeaf(leaves[i][0], leaves[i][1]);
        if (leaf !== null && leafMatches(c, leaf, s.search.terms)) {
          found++;
          yield prefix + tails[i];
        }
      }
      // As many candidates as the share that passed says are needed.
      batch = Math.min(
        page,
        Math.ceil(need() * tails.length / Math.max(found, 1)),
      );
    };
    for await (const tail of leapfrog([...seekers.values()], startTail, open)) {
      if (!s.inScope(prefix + tail)) continue;
      pending.push(tail);
      if (pending.length >= batch) {
        yield* verify();
        if (need() <= 0) return;
      }
    }
    if (pending.length > 0) yield* verify();
  }

  /** The page of URIs a search names, and whether more follow it. */
  const find = async (s: SearchLocator, segs: string[]) => {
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
    return { shown, more };
  };

  const search = async (s: SearchLocator, segs: string[]) => {
    let { shown, more } = await find(s, segs);
    if (s.rows === "uris") return answerPage(s, shown, more);
    // A row the postings name and the node no longer holds (a delete made
    // past `indexing`, or one a follower has not handed on) is skipped, and
    // the postings are asked again after it for as many rows as were
    // skipped, so the page holds `limit` rows whenever that many follow
    // and its cursor is its last row.
    const rows: Output[] = [];
    let at = s;
    for (;;) {
      const records = shown.length > 0 ? await node.read(shown) : [];
      let skipped = 0;
      for (const row of records) {
        if (row[1] === undefined || row[1] === null) skipped++;
        else rows.push(row);
      }
      if (skipped === 0 || !more) break;
      at = askedAfter(at, { uri: shown[shown.length - 1], key: null }, skipped);
      ({ shown, more } = await find(at, segs));
    }
    return answerPage(s, rows, more);
  };

  return {
    receive: (outputs) => inner.receive(outputs),

    async read<T = unknown>(locators: string[]): Promise<Output<T>[]> {
      // A wrong search refuses the whole read, before anything is asked.
      const asks = locators.map((locator) => {
        if (!isSearch(locator)) return null;
        const s = parseSearchLocator(locator);
        const segs = covered(c, s);
        if (segs === null) return null;
        // Postings are read in URI order and keep no key to rank by.
        refuseOrder(s, [], "postingSearch");
        return { s, segs };
      });
      // Each search in its own slot: postings and rows both come from the
      // node behind, and a search it fails is refused there.
      const answers: (Promise<unknown> | null)[] = asks.map((ask) =>
        ask === null
          ? null
          : search(ask.s, ask.segs).catch((e) =>
            searchRefusal(
              "store",
              `postingSearch: the node behind failed: ${describeError(e)}`,
              "the node behind",
            )
          )
      );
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
