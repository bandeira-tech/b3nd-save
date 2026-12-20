/**
 * @module
 * Postings: an index kept as ordinary outputs, written by whoever knows a
 * record's text, read by seeking.
 *
 * The index of a record lives beside it, never under it. A scope names
 * the records, with `{name}` holes that each make an index of their own:
 *
 *     scope  mutable://app/accounts/{account}/notes/
 *     root   mutable://app/accounts/{account}/.search/notes
 *
 * so the record `mutable://app/accounts/ana/notes/12` is indexed under
 * `mutable://app/accounts/ana/.search/notes`. A door that lets a caller
 * read `mutable://app/accounts/ana/` lets it read ana's index and nobody
 * else's. Under the scope, every listing of the records' region would
 * list the postings too, so a root that could fall under its scope (or a
 * scope under its root) is refused.
 *
 * Under a root, with `tail` the record's URI after its scope (`12`):
 *
 *     <root>/<head>/<tail>   a posting: the record has a word that starts
 *                            with <head>. Empty payload.
 *     <root>/~/<word>/<tail> a whole-word posting, when `words` is set.
 *     <root>/_/<tail>        the record's leaf: its words as they are now.
 *
 * A head is a word's first k code points, for each k in `heads`
 * (`[1, 2, 3]` say). A search term whose length is one of them is read
 * from one list, already ordered by record URI, because the tail follows
 * the head. Any other term is read, with `words`, from the lists of the
 * whole words it starts when they are few (16 at most), and one that
 * starts no word costs one key. Failing that, from the list of its
 * longest head, and failing that from the leaves themselves, each
 * candidate checked against its leaf. So every layout is exact; what the
 * heads and words buy is how little a search reads.
 *
 * `backfillPostings` writes the same outputs for records already held, or
 * missed, and takes out the leaves of records the store no longer holds.
 *
 * Postings are never taken back by the writer. When a record is
 * rewritten, the heads it no longer has keep their postings, so every
 * candidate is checked against the record's leaf before it is answered,
 * and the leaf is always rewritten with the record (and deleted with
 * it). What a compaction would remove is what `indexRecord` reports as
 * `stale`.
 *
 * A head is letters and digits (`text.ts` words), so it is never `_` or
 * `~`, never holds `/`, and holds nothing a listing locator reads as a
 * mark. A blinded head must be letters and digits too.
 *
 * Blinded (`blind`), the node sees tokens, not words, and the leaf holds
 * the token of every start of every word, so any term is still checked
 * exactly. What it gives up: whole-word lists (a token has no start to
 * list by), so a term longer than its head is always read from its head
 * list; the leaf grows with the letters of the record, not its words;
 * and the node still sees which records share a token, how many hold
 * each (a one-letter head has few values and its list sizes say which
 * letter it is), and every record's URI in the clear.
 */

import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
} from "@bandeira-tech/b3nd-core/types";
import { spellsOutRoute } from "../template/template.ts";
import { compareUris } from "./locator.ts";
import { MAX_WORD, SearchError, type TextOf, words } from "./text.ts";

/** Where postings go and how heads are cut. Shared by writer and reader. */
export interface PostingLayout {
  /**
   * The records indexed: URIs under this prefix, which ends in `/`. A
   * segment that is a whole `{name}` stands for any one segment, and
   * each value has its own index.
   */
  scope: string;
  /**
   * Where each index lives, with the holes of `scope`. Beside the
   * scope, inside the same walls (`<account>/.search/notes` for
   * `<account>/notes/`), so a door that judges a locator by its literal
   * prefix covers both. Never under the scope.
   */
  root: string;
  /**
   * Head lengths in code points, ascending: a posting per word per k.
   * May be empty. A term shorter than every head, and starting more words
   * than are read at once, is checked against every leaf in range.
   * An index is written for one set (and one `words`); another needs
   * another root.
   */
  heads: number[];
  /**
   * Turn a head (or a whole term) into the token stored instead of it,
   * e.g. an HMAC under a key the node never sees. Must answer letters
   * and digits only. The reader must be given the same function.
   */
  blind?: (token: string) => string;
  /**
   * Also keep a list per whole word. A term longer than its head is then
   * read from the lists of the words it starts, when they are few, and
   * one that starts no word costs one key. Not with `blind`: blinded
   * words cannot be listed by their start.
   */
  words: boolean;
}

/** A record's words as the index last saw them. */
export type Leaf =
  /** In the clear: the record's words (`text.ts` `words`). */
  | { words: string[] }
  /**
   * Blinded: the tokens of the record's heads, and the tokens of every
   * other start of every word, so any term can be checked.
   */
  | { heads: string[]; prefixes: string[] };

/** The part of the address space one index covers. */
export interface Partition {
  /** The scope with its holes filled: every record indexed starts with it. */
  prefix: string;
  /** The root with the same holes filled. */
  root: string;
}

/** A layout, checked and ready to place URIs. */
export interface CompiledLayout {
  layout: PostingLayout;
  /** The scope cut at `/`, the trailing empty segment dropped. */
  segments: { hole: string | null; text: string }[];
  /** The partition a URI falls in, or null when it is out of scope. */
  partitionOf(uri: string): Partition | null;
  /** The partition whose prefix is exactly this. */
  partitionAt(prefix: string): Partition;
  /** The token a head (or a term) is stored under. */
  token(text: string): string;
}

const HOLE = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const TOKEN = /^[\p{L}\p{N}]+$/u;
const LEAF_DIR = "_";
const WORD_DIR = "~";

/** Check a layout once, up front, and refuse what would misplace keys. */
export function compileLayout(layout: PostingLayout): CompiledLayout {
  const { scope, root, heads } = layout;
  if (!scope.endsWith("/")) {
    throw new SearchError(`A posting scope ends in "/": ${scope}`);
  }
  // What a locator is routed by (scheme and host, or with no scheme the
  // first segment) is spelled out before the first hole, in the scope and
  // in the root alike.
  for (const [what, text] of [["scope", scope], ["root", root + "/"]]) {
    const hole = text.indexOf("{");
    if (!spellsOutRoute(hole < 0 ? text : text.slice(0, hole))) {
      throw new SearchError(
        `A posting ${what} spells out what it is routed by (scheme and host, or its first segment) before its first hole: ${text}`,
      );
    }
  }
  const parts = scope.slice(0, -1).split("/");
  const segments = parts.map((text) => {
    const m = HOLE.exec(text);
    if (!m && /[{}]/.test(text)) {
      throw new SearchError(
        `A hole in a posting scope is a whole segment, {name}: ${scope}`,
      );
    }
    return { hole: m ? m[1] : null, text };
  });
  const names = segments.flatMap((s) => s.hole === null ? [] : [s.hole]);
  if (new Set(names).size !== names.length) {
    throw new SearchError(`A posting scope names each hole once: ${scope}`);
  }
  const inRoot = [...root.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]);
  if (
    inRoot.length !== names.length ||
    !names.every((name) => inRoot.includes(name))
  ) {
    throw new SearchError(
      `A posting root has the holes of its scope, each once: ${root}`,
    );
  }
  // An index under the records it indexes would be listed with them by
  // every listing of their region, and records under an index would be
  // read as postings. Segment by segment, a hole may be anything, so the
  // two must differ in a literal segment before either ends.
  const rootSegments = root.split("/");
  const shared = Math.min(rootSegments.length, segments.length);
  const overlaps = segments.slice(0, shared).every((s, i) =>
    s.hole !== null || rootSegments[i].includes("{") ||
    rootSegments[i] === s.text
  );
  if (overlaps) {
    throw new SearchError(
      `A posting root lies outside the scope it indexes, and the scope outside it: ${root} and ${scope}`,
    );
  }
  if (root.endsWith("/") || /[*?#%]/.test(root.replace(/\{[^}]*\}/g, ""))) {
    throw new SearchError(
      `A posting root does not end in "/" and holds no "*", "?", "#" or "%": ${root}`,
    );
  }
  if (
    heads.some((k, i) =>
      !Number.isInteger(k) || k < 1 || k > MAX_WORD ||
      (i > 0 && k <= heads[i - 1])
    )
  ) {
    throw new SearchError(
      `Head lengths are whole numbers from 1 up to ${MAX_WORD}, ascending: ${heads}`,
    );
  }

  if (layout.words && layout.blind !== undefined) {
    throw new SearchError(
      "A blinded index cannot keep whole-word lists: blinded words cannot be listed by their start",
    );
  }

  const source =
    segments.map((s) =>
      s.hole === null
        ? s.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        : "([^/]+)"
    ).join("/") + "/";
  const pattern = new RegExp(`^${source}`, "s");

  const place = (prefix: string, values: string[]): Partition => {
    let r = root;
    names.forEach((name, i) => {
      if (/[*?#%{}]/.test(values[i])) {
        throw new SearchError(
          `${values[i]} cannot be part of a posting root`,
        );
      }
      r = r.replaceAll(`{${name}}`, values[i]);
    });
    return { prefix, root: r };
  };

  const token = (text: string): string => {
    if (layout.blind === undefined) return text;
    const t = layout.blind(text);
    if (!TOKEN.test(t)) {
      throw new SearchError(
        `A blinded token is letters and digits only: ${JSON.stringify(t)}`,
      );
    }
    return t;
  };

  return {
    layout,
    segments,
    partitionOf(uri) {
      const m = pattern.exec(uri);
      if (m === null) return null;
      return place(m[0], m.slice(1));
    },
    partitionAt(prefix) {
      const m = pattern.exec(prefix);
      if (m === null || m[0] !== prefix) {
        throw new SearchError(`${prefix} is not a posting partition`);
      }
      return place(prefix, m.slice(1));
    },
    token,
  };
}

/** The first `k` code points of a word. */
export function head(word: string, k: number): string {
  const points = Array.from(word);
  return points.length <= k ? word : points.slice(0, k).join("");
}

/** The list a token's postings are in, under a root. */
export const listOf = (root: string, token: string): string =>
  `${root}/${token}/`;

/** The list of the records that have a whole word, under a root. */
export const wordListOf = (root: string, word: string): string =>
  `${root}/${WORD_DIR}/${word}/`;

/** Where the whole-word lists start, under a root. */
export const wordsOf = (root: string): string => `${root}/${WORD_DIR}/`;

/** Where a record's leaf is, under a root. */
export const leafOf = (root: string, tail: string): string =>
  `${root}/${LEAF_DIR}/${tail}`;

/** The head tokens of a record's words. */
function headTokens(c: CompiledLayout, recordWords: string[]): Set<string> {
  const out = new Set<string>();
  for (const word of recordWords) {
    const length = Array.from(word).length;
    // A head longer than the word would be read by no term the word
    // could match.
    for (const k of c.layout.heads) {
      if (k > length) break;
      out.add(c.token(head(word, k)));
    }
  }
  return out;
}

/** The leaf of a record's words, in the clear or blinded. */
export function leafFor(c: CompiledLayout, recordWords: string[]): Leaf {
  if (c.layout.blind === undefined) return { words: recordWords };
  const heads = headTokens(c, recordWords);
  const prefixes = new Set<string>();
  for (const word of recordWords) {
    const points = Array.from(word);
    for (let k = 1; k <= points.length; k++) {
      const t = c.token(points.slice(0, k).join(""));
      if (!heads.has(t)) prefixes.add(t);
    }
  }
  return { heads: [...heads], prefixes: [...prefixes] };
}

/** The lists a leaf says the record has postings in. */
function listsOf(c: CompiledLayout, root: string, leaf: Leaf): Set<string> {
  if ("words" in leaf) {
    if (c.layout.blind !== undefined) {
      throw new SearchError("A leaf in the clear in a blinded index");
    }
    const lists = new Set<string>();
    for (const t of headTokens(c, leaf.words)) lists.add(listOf(root, t));
    if (c.layout.words) {
      for (const w of leaf.words) lists.add(wordListOf(root, w));
    }
    return lists;
  }
  if (c.layout.blind === undefined) {
    throw new SearchError("A blinded leaf in an index in the clear");
  }
  return new Set(leaf.heads.map((t) => listOf(root, t)));
}

/**
 * True when every term starts a word of the leaf. The same test as
 * `matchesWords`; blinded, it asks whether the term's token is one of
 * the leaf's, which holds the token of every start of every word.
 */
export function leafMatches(
  c: CompiledLayout,
  leaf: Leaf,
  terms: string[],
): boolean {
  if ("words" in leaf) {
    if (c.layout.blind !== undefined) {
      throw new SearchError("A leaf in the clear in a blinded index");
    }
    return terms.every((term) => leaf.words.some((w) => w.startsWith(term)));
  }
  if (c.layout.blind === undefined) {
    throw new SearchError("A blinded leaf in an index in the clear");
  }
  const tokens = new Set([...leaf.heads, ...leaf.prefixes]);
  return terms.every((term) => tokens.has(c.token(term)));
}

// A leaf starts with a byte that is never UTF-8, so `jsonText` reads no
// text in it: a scan of a wider region (`<account>/**`) finds no index.
const LEAF_MARK = 0xff;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** A leaf as the payload written. */
export function encodeLeaf(leaf: Leaf): Uint8Array {
  const json = encoder.encode(JSON.stringify(leaf));
  const out = new Uint8Array(json.length + 1);
  out[0] = LEAF_MARK;
  out.set(json, 1);
  return out;
}

const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string");

/**
 * A leaf from the payload read. `null` when there is none. Anything that
 * is not a leaf is refused, not read as no words.
 */
export function decodeLeaf(uri: string, payload: unknown): Leaf | null {
  if (payload === undefined || payload === null) return null;
  if (payload instanceof Uint8Array && payload[0] === LEAF_MARK) {
    try {
      const v = JSON.parse(decoder.decode(payload.subarray(1)));
      if (v && strings(v.words)) return { words: v.words };
      if (v && strings(v.heads) && strings(v.prefixes)) {
        return { heads: v.heads, prefixes: v.prefixes };
      }
    } catch {
      // Fall through to the refusal.
    }
  }
  throw new SearchError(`${uri} is not a posting leaf`);
}

/** What one record's change asks of the index. */
export interface IndexChange {
  /** Postings and the leaf, as outputs to write. */
  outputs: Output[];
  /**
   * Postings the record had and no longer has. They stay (verification
   * makes them harmless); a compaction may delete them.
   */
  stale: string[];
}

/**
 * The outputs that index one record's new state. `text` is the record's
 * text, `null` for a record with no text a search can reach, and
 * `undefined` for a record deleted. A record with no words (deleted, no
 * text, or `""`) writes no postings and has no leaf, so it is found by
 * nothing; most records of an app are such. `before` is its leaf as it is now:
 * `null` when it has none, `undefined` when not known. Knowing it saves
 * rewriting the postings the record already has.
 */
export function indexRecord(
  c: CompiledLayout,
  uri: string,
  text: string | null | undefined,
  before?: Leaf | null,
): IndexChange {
  const part = c.partitionOf(uri);
  if (part === null || uri === part.prefix) {
    throw new SearchError(`${uri} is not a record this index covers`);
  }
  const tail = uri.slice(part.prefix.length);
  const leaf = leafOf(part.root, tail);
  const had = before ? listsOf(c, part.root, before) : new Set<string>();
  const stale = (keep: Set<string>) =>
    [...had].filter((list) => !keep.has(list)).map((list) => list + tail);

  // Deleted, or no words: no postings, and no leaf, so whatever postings
  // it had find nothing.
  const now = text === undefined || text === null ? [] : words(text);
  if (now.length === 0) {
    return {
      outputs: before === null ? [] : [[leaf, null]],
      stale: stale(new Set()),
    };
  }
  const next = leafFor(c, now);
  const lists = listsOf(c, part.root, next);
  const outputs: Output[] = [];
  for (const list of lists) {
    if (!had.has(list)) outputs.push([list + tail, EMPTY]);
  }
  outputs.push([leaf, encodeLeaf(next)]);
  return { outputs, stale: stale(lists) };
}

const EMPTY = new Uint8Array(0);

export interface IndexingOptions extends PostingLayout {
  /** What a record's text is, as its protocol says. */
  textOf: TextOf;
}

/**
 * A node that indexes the records in scope as it receives them. Each
 * receive reads the leaves of the records in it (one read), then sends
 * the records, their postings and their leaves to the inner node in one
 * receive. The results returned are those of the outputs given.
 *
 * A record written twice in one batch is indexed as its last write. One
 * written and deleted in one batch is refused: which stays is the
 * store's business, and the index must know. Receives are taken one at a time, so two batches never index from the
 * same old leaf.
 */
export function indexing(
  inner: ProtocolInterfaceNode,
  options: IndexingOptions,
): ProtocolInterfaceNode {
  const c = compileLayout(options);
  let turn: Promise<unknown> = Promise.resolve();

  const receiveOne = async (outputs: Output[]): Promise<ReceiveResult[]> => {
    const results: (ReceiveResult | undefined)[] = outputs.map(() => undefined);
    // A record written twice in a batch is indexed as its last write. A
    // write and a delete of one record in one batch are refused: which
    // of them stays is the store's business, and the index must know.
    const records = new Map<string, number>();
    const deleted = new Set<string>();
    const written = new Set<string>();
    outputs.forEach(([uri, payload], i) => {
      if (typeof uri !== "string") return;
      const part = c.partitionOf(uri);
      if (part === null || uri === part.prefix) return;
      (payload === null ? deleted : written).add(uri);
      records.set(uri, i);
    });
    outputs.forEach(([uri], i) => {
      if (deleted.has(uri) && written.has(uri)) {
        results[i] = {
          accepted: false,
          error:
            `${uri} is written and deleted in one batch; its index could not say which stays`,
        };
        records.delete(uri);
      }
    });

    const uris = [...records.keys()];
    const leafUris = uris.map((uri) => {
      const part = c.partitionOf(uri)!;
      return leafOf(part.root, uri.slice(part.prefix.length));
    });
    const read = leafUris.length > 0 ? await inner.read(leafUris) : [];

    // Per record: where its index outputs sit in what is sent.
    const send: Output[] = [];
    const sentAt: number[] = outputs.map(() => -1);
    const plans = new Map<
      string,
      { before: Leaf | null; first: number; count: number; leaf: number }
    >();
    const extra: Output[] = [];
    uris.forEach((uri, n) => {
      const i = records.get(uri)!;
      const payload = outputs[i][1];
      try {
        const before = decodeLeaf(leafUris[n], read[n][1]);
        const text = payload === null
          ? undefined
          : options.textOf(uri, payload);
        const change = indexRecord(c, uri, text, before);
        const leaf = change.outputs.findIndex(([u]) => u === leafUris[n]);
        plans.set(uri, {
          before,
          first: extra.length,
          count: change.outputs.length,
          leaf,
        });
        extra.push(...change.outputs);
      } catch (e) {
        results[i] = {
          accepted: false,
          error: e instanceof Error ? e.message : String(e),
        };
      }
    });
    outputs.forEach((output, i) => {
      if (results[i] === undefined) {
        sentAt[i] = send.length;
        send.push(output);
      }
    });
    const base = send.length;
    send.push(...extra);
    const got = send.length > 0 ? await inner.receive(send) : [];

    const repair: Output[] = [];
    outputs.forEach(([uri], i) => {
      if (results[i] !== undefined) return;
      const own = got[sentAt[i]];
      results[i] = own;
      const plan = plans.get(uri);
      if (plan === undefined) return;
      const index = got.slice(
        base + plan.first,
        base + plan.first + plan.count,
      );
      const leafResult = plan.leaf < 0 ? null : index[plan.leaf];
      if (!own.accepted) {
        // The record stayed as it was, so its leaf must too.
        if (leafResult?.accepted) {
          const [leafUri] = extra[plan.first + plan.leaf];
          repair.push([
            leafUri,
            plan.before === null ? null : encodeLeaf(plan.before),
          ]);
        }
        return;
      }
      const refused = index.find((r) => !r.accepted);
      if (refused !== undefined) {
        results[i] = {
          ...own,
          error: `stored, but not all of its index was: ${
            refused.error ?? "refused"
          }`,
        };
      }
    });
    if (repair.length > 0) await inner.receive(repair);
    return results as ReceiveResult[];
  };

  return {
    receive(outputs) {
      const done = turn.then(() => receiveOne(outputs));
      turn = done.catch(() => {});
      return done;
    },
    read: (locators) => inner.read(locators),
    observe: (locators, signal) => inner.observe(locators, signal),
    async status() {
      const status = await inner.status();
      return {
        ...status,
        details: {
          ...(status.details ?? {}),
          postings:
            `receive indexes records under ${options.scope} at ${options.root}`,
        },
      };
    },
  };
}

/** Records listed from the store per page of a backfill. */
const BACKFILL_PAGE = 200;

export interface BackfillPostingsRun {
  /**
   * The literal prefix to replay, listed as `<prefix>**`. It lies inside
   * one index: the scope with its holes filled, or under it.
   */
  prefix: string;
  /** Go on after this URI: the mark a run before this one returned. */
  from?: string;
  /**
   * Stop at the first page boundary after this many records have been
   * listed. Without it, the run goes to the end of `prefix`.
   */
  budget?: number;
}

export interface BackfillPostingsResult {
  /** The last URI done, to go on from; null once `prefix` is done. */
  mark: string | null;
  /** Records listed from the store in this run. */
  records: number;
  /** Leaves taken out because the store no longer holds their record. */
  removed: number;
}

const sameBytes = (a: Uint8Array, b: unknown): boolean =>
  b instanceof Uint8Array && a.length === b.length &&
  a.every((byte, i) => byte === b[i]);

/**
 * Bring the postings under one index in step with the records `store`
 * holds under `prefix`: for records written before the index was there,
 * or past `indexing`.
 *
 *     let mark: string | null = null;
 *     do {
 *       ({ mark } = await backfillPostings(store, options, {
 *         prefix: "mutable://app/orgs/acme/", from: mark ?? undefined, budget: 1000,
 *       }));
 *     } while (mark !== null);
 *
 * `store` keeps both the records and their postings. It lists
 * `<prefix>**` a page at a time in code-point order, and writes what
 * `indexing` would write for each record, given its leaf as it is now: a
 * record whose leaf already says its words writes nothing. Over the same
 * stretch it lists the leaves, and takes out each leaf whose record the
 * store no longer lists, so a record deleted past the index stops being
 * found. Its postings stay, as they do after a live delete.
 *
 * A prefix wider than one index (`mutable://app/orgs/` under a scope of
 * `mutable://app/orgs/{org}/`) is refused: the leaves of a partition whose
 * every record was deleted could not be found from the records' listing.
 */
export async function backfillPostings(
  store: ProtocolInterfaceNode,
  options: IndexingOptions,
  run: BackfillPostingsRun,
): Promise<BackfillPostingsResult> {
  const who = "backfillPostings";
  if (typeof options.textOf !== "function") {
    throw new Error(`${who}: textOf is required`);
  }
  const c = compileLayout(options);
  const { prefix } = run;
  if (typeof prefix !== "string" || /[*?#{]/.test(prefix)) {
    throw new Error(
      `${who}: prefix must be literal, with no wildcard: ${prefix}`,
    );
  }
  const part = c.partitionOf(prefix);
  if (part === null) {
    throw new Error(
      `${who}: ${prefix} does not lie inside one index of ${options.scope}; give the prefix of one (the scope with its holes filled) or one under it`,
    );
  }
  const budget = run.budget ?? Infinity;
  if (budget !== Infinity && (!Number.isInteger(budget) || budget < 1)) {
    throw new Error(`${who}: budget must be a whole number above 0: ${budget}`);
  }
  const tail = (uri: string) => uri.slice(part.prefix.length);
  const leaves = leafOf(part.root, tail(prefix));

  /** One page of a listing: its rows after `after`, and whether it is the last. */
  async function page(head: string, after: string | null, limit: number) {
    const params = new URLSearchParams({ fn: "find", limit: String(limit) });
    if (after !== null) params.set("cursor", after);
    const listing = `${head}**?${params}`;
    const [[, answer]] = await store.read([listing]);
    if (!Array.isArray(answer) || answer.length === 0) {
      throw new Error(`${who}: ${listing} was not answered with a page`);
    }
    const slot = answer[answer.length - 1] as [string, { next?: unknown }];
    const rows = (answer.slice(0, -1) as Output[]).filter(([uri]) =>
      uri.startsWith(head) && (after === null || compareUris(uri, after) > 0)
    );
    return { rows, last: rows.length === 0 || slot?.[1]?.next === null };
  }

  let after: string | null =
    run.from !== undefined && run.from.startsWith(prefix) ? run.from : null;
  let mark = after;
  let records = 0;
  let removed = 0;
  for (;;) {
    if (records >= budget) return { mark, records, removed };
    const listed = await page(
      prefix,
      after,
      Math.min(BACKFILL_PAGE, budget - records),
    );
    const rows = listed.rows.filter(([uri]) => uri !== part.prefix);
    const done = listed.last;

    // The leaves over the stretch this page covers: after the leaf of
    // `after`, up to the leaf of the page's last record, or to the end.
    const upTo = done
      ? null
      : leafOf(part.root, tail(listed.rows[listed.rows.length - 1][0]));
    const held = new Map<string, unknown>();
    let cursor = after === null ? null : leafOf(part.root, tail(after));
    for (let more = true; more;) {
      const got = await page(leaves, cursor, BACKFILL_PAGE);
      for (const [uri, payload] of got.rows) {
        if (upTo !== null && compareUris(uri, upTo) > 0) {
          more = false;
          break;
        }
        held.set(uri, payload);
      }
      if (got.last) more = false;
      else cursor = got.rows[got.rows.length - 1][0];
    }

    const outputs: Output[] = [];
    for (const [uri, payload] of rows) {
      const leaf = leafOf(part.root, tail(uri));
      const before = decodeLeaf(leaf, held.get(leaf));
      held.delete(leaf);
      const text = payload === null || payload === undefined
        ? undefined
        : options.textOf(uri, payload);
      const change = indexRecord(c, uri, text, before);
      // A leaf that already says the record's words: nothing to write.
      const [only] = change.outputs;
      if (
        before !== null && change.outputs.length === 1 && only[0] === leaf &&
        sameBytes(encodeLeaf(before), only[1])
      ) continue;
      outputs.push(...change.outputs);
    }
    for (const leaf of held.keys()) {
      outputs.push([leaf, null]);
      removed++;
    }
    if (outputs.length > 0) {
      const results = await store.receive(outputs);
      const refused = results.findIndex((r) => !r.accepted);
      if (refused >= 0) {
        throw new Error(
          `${who}: ${outputs[refused][0]} was not written: ${
            results[refused].error
          }`,
        );
      }
    }

    records += rows.length;
    if (listed.rows.length > 0) {
      mark = listed.rows[listed.rows.length - 1][0];
      after = mark;
    }
    if (done) return { mark: null, records, removed };
  }
}
