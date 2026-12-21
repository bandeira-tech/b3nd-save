/**
 * @module
 * Searches answered from an Elasticsearch index kept beside a store. The
 * node is a projection, not a store: it keeps, for each record, which
 * words it says and where it lives, and answers which URIs match. Rows
 * come from the store it is given, so they are never stale copies.
 *
 *     await provisionElasticsearchSearch(executor, "notes-search");
 *     const search = elasticsearchSearch({
 *       executor, index: "notes-search", textOf: jsonText, covers: () => true,
 *       store, refresh: false, page: 256, deadlineMs: 2_000,
 *     });
 *     await search.receive(outputs); // beside store.receive(outputs)
 *     await search.read(["mutable://app/orgs/acme/{account}/notes/{id}?search=dent&limit=20"]);
 *
 * ## Where it may run
 *
 * The node has no auth, and it holds the indexed words of every record it
 * was given. It must be reachable only from the rig that fans writes and
 * searches into it, never on a public route. Owner isolation is the door's
 * job: a door admits a search by its literal prefix (`literalScope`), and
 * this node answers nothing outside that prefix.
 *
 * ## What is kept
 *
 * One document per URI. Its id is a SHA-256 of the URI (base64url), since
 * a URI can be longer than the 512 bytes an id may be. Its fields:
 *
 *   - `uri` (keyword): the URI, which every answer is sorted on;
 *   - `words` (keyword): `words(textOf(uri, payload))`, folded by `text.ts`
 *     and not by an analyzer, so that a `prefix` query on them matches what
 *     `matchesWords` matches: a UTF-8 prefix of a word is a code-point
 *     prefix of it;
 *   - `scopes` (keyword): every "/"-ended prefix of the URI, so a search
 *     asks for one term, its own prefix's, rather than a range of URIs;
 *   - `brevity` (integer): `4095 − min(words, 4095)`, the part of the
 *     reference relevance that depends on the doc alone;
 *   - `time` (double), when the node has a `timeOf` and it gives the
 *     record a time: what `x-order=recent` sorts on.
 *
 * A record whose text is null or holds no words, and a delete
 * (`[uri, null]`), take the document out.
 *
 * ## Order and pages
 *
 * Lucene sorts a keyword by its UTF-8 bytes, which is code-point order:
 * U+FFFF sorts before U+10000, where JavaScript's `<` puts it after. The
 * index is sorted on `uri` (`provisionElasticsearchSearch`), so a dense
 * search with a `limit` stops after about `limit` documents. Pages go by
 * `search_after` on `uri`, never by offset: the cursor is the last URI
 * answered, which stays meaningful while records are written.
 *
 * A template's holes, and a glob's pattern, are not asked of the engine:
 * the engine narrows to the literal prefix and the words, and each hit is
 * checked against `inScope` here, a page at a time, until the `limit` is
 * filled.
 *
 * ## A write the node missed
 *
 * Writes reach the store and this node separately. When the store kept a
 * write and this node did not (it was down, or the bulk failed), the record
 * is not found until it is repaired: `backfillElasticsearchSearch` replays
 * a listing of the store into the node, a budget at a time, resumable from
 * the mark it returns, and takes out what the store no longer holds.
 *
 * ## Ranked
 *
 * `x-order=relevance` scores with the reference relevance of `rank.ts`,
 * not with BM25: each search word that is one of the doc's words whole
 * adds a `constant_score` of 4096, and a `function_score` adds the doc's
 * `brevity` (kept when it was written, read from doc values; a script that
 * counted the words at query time took 15 times as long on a dense word). The words still
 * match as `prefix` filters, which score nothing. Hits sort on `_score` descending, then `uri`, and pages go by
 * `search_after` on both: the cursor's `x-after` is the score. BM25 would
 * weigh each word by how many docs in the index hold it, which every write
 * changes, so a cursor on it would skip or repeat rows nobody wrote.
 *
 * `x-order=recent` is answered when the node has a `timeOf`: first the
 * docs with a `time`, sorted on it descending then on `uri`, then those
 * without one, on `uri`, each by `search_after`. Neither order can stop
 * early on the index sort: the engine visits every doc that matches, a
 * cost measured in `tests/search-es-measure.ts`.
 *
 * Every `read` holds only searches. One `read` of several searches (an
 * omnibar, one per root) is answered by one `_msearch` per round, each
 * search with its own limit and cursor, answers in the order asked.
 *
 * ## Rows the store no longer holds
 *
 * A hit whose row the store no longer holds is a delete the index has not
 * taken yet (a follower behind, `refresh: false`). Its row is skipped and
 * the round goes on, so the page still holds `limit` rows when that many
 * follow. A search for URIs reads no rows, so it can still name such a URI
 * until the index takes the delete.
 *
 * ## Failures and the deadline
 *
 * Each locator is answered in its own slot, or refused there with a
 * refusal payload (`refusal.ts`); a failure touches only the slots it
 * reached. An `_msearch` that fails as a whole (its request rejected, or
 * answered with another number of responses than it asked) refuses every
 * search still going (`code: "engine"`): the executor's seam does not say
 * which search, if any, made it fail. A response of one search that fails
 * refuses that search alone, and the others go on: an error, a status
 * other than 2xx, no hits, hits that cannot be read, or hits that are
 * partial (`timed_out`, or a failed shard). A store read that fails
 * refuses the searches that wanted rows (`code: "store"`).
 *
 * A read takes at most `deadlineMs`, its `_msearch` rounds and its rows
 * together. At the deadline every search already answered keeps its
 * answer, every other is refused with `code: "deadline"`, naming what the
 * read waited on (Elasticsearch, or the store), and the `_msearch` in
 * flight is handed an aborted signal. A locator this node could never
 * answer (not a search, no words, an order it does not declare, rows with
 * no store) still throws, before anything is asked.
 */

import type {
  Output,
  ProtocolInterfaceNode,
  ProtocolRead,
  ReceiveResult,
} from "@bandeira-tech/b3nd-core/types";
import {
  answerPage,
  compareUris,
  isSearch,
  parseSearchLocator,
  type SearchLocator,
} from "./locator.ts";
import {
  type RankKey,
  refuseOrder,
  RELEVANCE_WHOLE,
  RELEVANCE_WORDS,
  timeKey,
} from "./rank.ts";
import { answerEach, checkDeadline, type Slots } from "./deadline.ts";
import {
  matches,
  SearchError,
  type TextOf,
  type TimeOf,
  words,
} from "./text.ts";

/** When a write becomes visible to searches. `"wait_for"`: before it returns. */
export type ElasticsearchRefresh = boolean | "wait_for";

/** What is kept per record. */
export interface ElasticsearchSearchDoc {
  uri: string;
  words: string[];
  scopes: string[];
  /** `4095 − min(words.length, 4095)`: see `relevance` in `rank.ts`. */
  brevity: number;
  /** The record's time, when the node has a `timeOf` that gives one. */
  time?: number;
}

/** One operation of a `_bulk` request. */
export type ElasticsearchBulkOp =
  | { index: { id: string; doc: ElasticsearchSearchDoc } }
  | { delete: { id: string } };

/** What `_bulk` said of one operation. */
export interface ElasticsearchBulkItem {
  status: number;
  error?: unknown;
}

/** One response of `_msearch`, as much of it as this node reads. */
export interface ElasticsearchSearchResponse {
  hits?: {
    hits: { _id: string; sort?: unknown[] }[];
    total?: { value: number; relation: string };
  };
  took?: number;
  profile?: unknown;
  error?: unknown;
  /** The HTTP status of this one search, as `_msearch` reports it. */
  status?: number;
  /** True when the search ran out of time and its hits are partial. */
  timed_out?: boolean;
  /** Shards that failed this search: its hits are partial when any did. */
  _shards?: { failed?: number; failures?: unknown[] };
}

/**
 * The seam to Elasticsearch. Injected, so this package does not depend on
 * a client; each method is one REST call.
 */
export interface ElasticsearchSearchExecutor {
  /** `PUT /{index}` with `body`. "exists" when the index was already there. */
  createIndex(
    index: string,
    body: Record<string, unknown>,
  ): Promise<"created" | "exists">;
  /** `POST /{index}/_bulk?refresh=…`: one item per op, in order. */
  bulk(
    index: string,
    ops: ElasticsearchBulkOp[],
    options: { refresh: ElasticsearchRefresh },
  ): Promise<ElasticsearchBulkItem[]>;
  /**
   * `POST /{index}/_msearch`: one response per body, in order. `signal`
   * fires at the read's deadline: an executor that passes it on (to
   * `fetch`) stops the request there. One that ignores it is not waited
   * for past the deadline.
   */
  msearch(
    index: string,
    bodies: Record<string, unknown>[],
    options?: { signal?: AbortSignal },
  ): Promise<ElasticsearchSearchResponse[]>;
}

export interface ElasticsearchSearchOptions {
  executor: ElasticsearchSearchExecutor;
  /** The index, made by `provisionElasticsearchSearch`. */
  index: string;
  /** What a record says, as its protocol reads it. Required. */
  textOf: TextOf;
  /**
   * The URIs this index holds. A write to any other URI is accepted and
   * sends nothing to the engine (not even a delete: Elasticsearch keeps a
   * tombstone for each), and a backfill takes none of them in. Required: a
   * declaration's `covers`, or `() => true` for every URI the node is
   * given.
   */
  covers: (uri: string) => boolean;
  /**
   * Where rows come from: any node that reads URIs. Without it, a search
   * that asks for rows (`format=records`, or a glob listing's default) is
   * refused; searches for URIs are answered.
   */
  store?: ProtocolRead;
  /**
   * The most hits asked of the engine per search per round. Required, a
   * whole number from 1 to 10,000 (Elasticsearch's own most): the measures
   * here ran 256.
   */
  page: number;
  /**
   * The most milliseconds a read may take, `_msearch` rounds and rows
   * together. Required. Past it each search not yet answered is refused in
   * its slot (`code: "deadline"`, `waitingOn` Elasticsearch or the store),
   * and the `_msearch` in flight is aborted (see
   * `ElasticsearchSearchExecutor.msearch`).
   */
  deadlineMs: number;
  /**
   * When a `receive` becomes visible to searches. Required: `"wait_for"`
   * reads its own writes and costs up to the index's refresh interval per
   * write (about a second); `false` is fast and answers late.
   */
  refresh: ElasticsearchRefresh;
  /**
   * A record's time, as its protocol reads it. Given, each doc keeps it and
   * the node answers `x-order=recent`; without it, that order is refused.
   * There is no default: no time is assumed.
   */
  timeOf?: TimeOf;
}

/** The mapping and settings `provisionElasticsearchSearch` creates. */
export function elasticsearchSearchIndexBody(): Record<string, unknown> {
  return {
    settings: { index: { "sort.field": "uri", "sort.order": "asc" } },
    mappings: {
      dynamic: "strict",
      properties: {
        uri: { type: "keyword" },
        words: { type: "keyword" },
        scopes: { type: "keyword" },
        brevity: { type: "integer" },
        time: { type: "double" },
      },
    },
  };
}

const INDEX_NAME = /^[a-z0-9][a-z0-9._-]*$/;

function checkIndex(index: string, who: string): void {
  if (typeof index !== "string" || !INDEX_NAME.test(index)) {
    throw new Error(
      `${who}: index must match ${INDEX_NAME.source}; got '${index}'`,
    );
  }
}

/**
 * Make the index, sorted on `uri`. Asked for once, by whoever owns the
 * cluster. An index already there is left as it is.
 */
export async function provisionElasticsearchSearch(
  executor: ElasticsearchSearchExecutor,
  index: string,
): Promise<"created" | "exists"> {
  checkIndex(index, "provisionElasticsearchSearch");
  return await executor.createIndex(index, elasticsearchSearchIndexBody());
}

const encoder = new TextEncoder();

/** The document id of a URI: SHA-256, base64url, 43 characters. */
export async function searchDocId(uri: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(uri)),
  );
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(
    /=+$/,
    "",
  );
}

/** Every "/"-ended prefix of a URI. */
export function searchScopes(uri: string): string[] {
  const out: string[] = [];
  for (let at = uri.indexOf("/"); at >= 0; at = uri.indexOf("/", at + 1)) {
    out.push(uri.slice(0, at + 1));
  }
  return out;
}

/** The text up to and with its last "/", or "" when it holds none. */
function directory(uri: string): string {
  return uri.slice(0, uri.lastIndexOf("/") + 1);
}

// A URI with a lone surrogate cannot travel as UTF-8: Elasticsearch would
// keep U+FFFD in its place and answer a URI that was never written.
const LONE_SURROGATE =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** The filters of a search's literal prefix. */
function scopeFilter(asked: SearchLocator): Record<string, unknown>[] {
  const filter: Record<string, unknown>[] = [];
  const dir = directory(asked.lower);
  if (dir !== "") filter.push({ term: { scopes: dir } });
  if (asked.lower !== dir) filter.push({ prefix: { uri: asked.lower } });
  return filter;
}

/** Each search word as a `prefix` query on the words. */
function wordPrefixes(asked: SearchLocator): Record<string, unknown>[] {
  return asked.search.terms.map((term) => ({ prefix: { words: term } }));
}

/** The bool query of a search: its prefix as a filter, each word a prefix. */
export function elasticsearchSearchQuery(
  asked: SearchLocator,
): Record<string, unknown> {
  return { bool: { filter: scopeFilter(asked), must: wordPrefixes(asked) } };
}

/**
 * The query of `x-order=relevance`: what the search matches, scored with
 * the reference relevance of `rank.ts` (see the module comment).
 */
export function elasticsearchRelevanceQuery(
  asked: SearchLocator,
): Record<string, unknown> {
  return {
    function_score: {
      query: {
        bool: {
          filter: [...scopeFilter(asked), ...wordPrefixes(asked)],
          should: asked.search.terms.map((term) => ({
            constant_score: {
              filter: { term: { words: term } },
              boost: RELEVANCE_WHOLE,
            },
          })),
        },
      },
      functions: [{
        field_value_factor: { field: "brevity", factor: 1, missing: 0 },
      }],
      score_mode: "sum",
      boost_mode: "sum",
    },
  };
}

function settle(options: ElasticsearchSearchOptions, who: string) {
  const { executor } = options;
  if (!executor) throw new Error(`${who}: executor is required`);
  checkIndex(options.index, who);
  const textOf = options.textOf;
  if (typeof textOf !== "function") {
    throw new Error(`${who}: textOf is required`);
  }
  if (typeof options.covers !== "function") {
    throw new Error(
      `${who}: covers is required, the URIs this index holds (() => true for all)`,
    );
  }
  if (options.refresh === undefined) {
    throw new Error(`${who}: refresh is required`);
  }
  const page = options.page;
  if (!Number.isInteger(page) || page < 1 || page > 10_000) {
    throw new Error(
      `${who}: page is required, a whole number from 1 to 10000; got ${
        String(page)
      }`,
    );
  }
  const deadlineMs = checkDeadline(options.deadlineMs, who);
  if (options.timeOf !== undefined && typeof options.timeOf !== "function") {
    throw new Error(`${who}: timeOf, when given, must be a function`);
  }
  return {
    executor,
    index: options.index,
    textOf,
    covers: options.covers,
    store: options.store,
    page,
    deadlineMs,
    refresh: options.refresh,
    timeOf: options.timeOf,
  };
}

type Settled = ReturnType<typeof settle>;

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : JSON.stringify(error);
}

/**
 * Index or take out each record; one `_bulk` for all of them. A URI the
 * index does not cover sends nothing, unless it is in `held` (what a
 * backfill saw the index hold), and then it is taken out. A covered record
 * of no words is taken out whether or not it was seen held: with
 * `refresh: false` a doc just written is not seen yet.
 */
async function write(
  s: Settled,
  outputs: Output[],
  held?: Set<string>,
): Promise<ReceiveResult[]> {
  const results: ReceiveResult[] = new Array(outputs.length);
  const ops: ElasticsearchBulkOp[] = [];
  const at: number[] = [];
  for (let i = 0; i < outputs.length; i++) {
    const [uri, payload] = outputs[i];
    if (typeof uri !== "string" || uri.length === 0) {
      results[i] = { accepted: false, error: "A record needs a URI" };
      continue;
    }
    if (LONE_SURROGATE.test(uri)) {
      results[i] = {
        accepted: false,
        error: `${JSON.stringify(uri)} holds a lone surrogate`,
      };
      continue;
    }
    const covered = s.covers(uri);
    if (!covered && !(held?.has(uri) ?? false)) {
      results[i] = { accepted: true };
      continue;
    }
    let said: string[];
    let time: number | null = null;
    try {
      const text = payload === null || payload === undefined || !covered
        ? null
        : s.textOf(uri, payload);
      said = text === null ? [] : words(text);
    } catch (e) {
      results[i] = { accepted: false, error: `textOf: ${describe(e)}` };
      continue;
    }
    if (said.length > 0 && s.timeOf !== undefined) {
      try {
        time = timeKey(s.timeOf, uri, payload);
      } catch (e) {
        results[i] = { accepted: false, error: describe(e) };
        continue;
      }
    }
    const id = await searchDocId(uri);
    const doc: ElasticsearchSearchDoc = {
      uri,
      words: said,
      scopes: searchScopes(uri),
      brevity: RELEVANCE_WORDS - Math.min(said.length, RELEVANCE_WORDS),
    };
    if (time !== null) doc.time = time;
    ops.push(said.length === 0 ? { delete: { id } } : { index: { id, doc } });
    at.push(i);
  }
  if (ops.length === 0) return results;
  let items: ElasticsearchBulkItem[];
  try {
    items = await s.executor.bulk(s.index, ops, { refresh: s.refresh });
  } catch (e) {
    for (const i of at) results[i] = { accepted: false, error: describe(e) };
    return results;
  }
  at.forEach((i, k) => {
    const item = items[k];
    const ok = item !== undefined &&
      ((item.status >= 200 && item.status < 300) ||
        ("delete" in ops[k] && item.status === 404));
    results[i] = ok ? { accepted: true } : {
      accepted: false,
      error: item === undefined
        ? "_bulk answered fewer items than it was sent"
        : `_bulk ${item.status}: ${describe(item.error)}`,
    };
  });
  return results;
}

/**
 * Why one response of an `_msearch` is not a whole answer, or null when it
 * is: an error, a status other than 2xx, no hits, or hits that are partial
 * (the search timed out, or a shard failed it). Partial hits are refused,
 * not answered: a page that silently lacks a shard's records is a wrong
 * answer.
 */
function itemFailure(r: ElasticsearchSearchResponse): string | null {
  if (r === null || typeof r !== "object") return "no response";
  if (r.error !== undefined) return describe(r.error);
  if (typeof r.status === "number" && (r.status < 200 || r.status >= 300)) {
    return `status ${r.status}`;
  }
  if (r.hits === undefined || !Array.isArray(r.hits.hits)) return "no hits";
  if (r.timed_out === true) return "timed out; its hits are partial";
  const failed = r._shards?.failed;
  if (typeof failed === "number" && failed > 0) {
    return `${failed} shard(s) failed; its hits are partial: ${
      describe(r._shards?.failures ?? [])
    }`;
  }
  return null;
}

/** Ask the engine, for a backfill run; throw on an answer that holds an error. */
async function msearch(
  s: Settled,
  bodies: Record<string, unknown>[],
): Promise<ElasticsearchSearchResponse[]> {
  const responses = await s.executor.msearch(s.index, bodies);
  if (responses.length !== bodies.length) {
    throw new Error(
      `_msearch answered ${responses.length} searches for ${bodies.length}`,
    );
  }
  for (const r of responses) {
    const failure = itemFailure(r);
    if (failure !== null) throw new Error(`_msearch: ${failure}`);
  }
  return responses;
}

/** The URI of a hit: its last sort value, since `_source` is not fetched. */
function uriOf(hit: { _id: string; sort?: unknown[] }): string {
  const uri = hit.sort?.[hit.sort.length - 1];
  if (typeof uri !== "string") {
    throw new Error(`hit ${hit._id} carries no uri sort value`);
  }
  return uri;
}

/** The key a hit sorted by, in a ranked order. */
function keyOf(hit: { _id: string; sort?: unknown[] }): number {
  const key = hit.sort?.[0];
  if (typeof key !== "number" || !Number.isFinite(key)) {
    throw new Error(`hit ${hit._id} carries no score or time sort value`);
  }
  return key;
}

/**
 * What a search asks of the engine: URI order; relevance; or, for recent,
 * the docs with a time and then the docs without one.
 */
type Phase = "uri" | "relevance" | "timed" | "untimed";

/** One search of a batch, a round at a time. */
class Job {
  readonly asked: SearchLocator;
  readonly enough: number;
  phase: Phase;
  /** The sort values of the last hit: where the next round starts. */
  after: unknown[] | undefined;
  size: number;
  done = false;
  /** URIs (or, in rows mode, rows) that match, in the order asked. */
  kept: (string | Output)[] = [];
  /** The key of each row kept. */
  keys: RankKey[] = [];
  /** Hits of this round that are in scope, before a rows check. */
  candidates: { uri: string; key: RankKey }[] = [];

  /** The slot of the read it answers. */
  readonly slot: number;

  constructor(asked: SearchLocator, page: number, slot: number) {
    this.asked = asked;
    this.slot = slot;
    this.enough = asked.limit === undefined ? Infinity : asked.limit + 1;
    this.size = Math.min(page, this.enough);
    const cursor = asked.cursor;
    if (asked.order === null) {
      this.phase = "uri";
      this.after = cursor === undefined ? undefined : [cursor];
    } else if (asked.order === "relevance") {
      this.phase = "relevance";
      this.after = cursor === undefined ? undefined : [asked.after, cursor];
    } else if (cursor !== undefined && asked.after === null) {
      this.phase = "untimed";
      this.after = [cursor];
    } else {
      this.phase = "timed";
      this.after = cursor === undefined ? undefined : [asked.after, cursor];
    }
  }

  body(): Record<string, unknown> {
    const body: Record<string, unknown> = {
      size: this.size,
      _source: false,
      track_total_hits: false,
    };
    const filter = [...scopeFilter(this.asked), ...wordPrefixes(this.asked)];
    const timed = { exists: { field: "time" } };
    switch (this.phase) {
      case "uri":
        body.sort = [{ uri: "asc" }];
        body.query = elasticsearchSearchQuery(this.asked);
        break;
      case "relevance":
        body.sort = [{ _score: "desc" }, { uri: "asc" }];
        body.query = elasticsearchRelevanceQuery(this.asked);
        break;
      case "timed":
        body.sort = [{ time: "desc" }, { uri: "asc" }];
        body.query = { bool: { filter: [...filter, timed] } };
        break;
      case "untimed":
        body.sort = [{ uri: "asc" }];
        body.query = { bool: { filter, must_not: [timed] } };
        break;
    }
    if (this.after !== undefined) body.search_after = this.after;
    return body;
  }

  /** Read one round's hits; true when the engine has no more. */
  take(response: ElasticsearchSearchResponse): boolean {
    const hits = response.hits!.hits;
    this.candidates = [];
    for (const hit of hits) {
      const uri = uriOf(hit);
      const key = this.phase === "relevance" || this.phase === "timed"
        ? keyOf(hit)
        : null;
      this.after = hit.sort;
      if (this.asked.inScope(uri)) this.candidates.push({ uri, key });
    }
    if (hits.length >= this.size) return false;
    if (this.phase !== "timed") return true;
    // The docs with a time are done; those without one come next.
    this.phase = "untimed";
    this.after = undefined;
    return false;
  }

  keep(row: string | Output, key: RankKey): void {
    if (this.kept.length < this.enough) {
      this.kept.push(row);
      this.keys.push(key);
    }
  }

  next(exhausted: boolean, page: number): void {
    if (this.kept.length >= this.enough || exhausted) this.done = true;
    else this.size = Math.min(page, this.size * 2);
  }
}

/** A batch's searches, refused before anything is asked when one is wrong. */
function jobsOf(s: Settled, locators: string[]): Job[] {
  return locators.map((locator, slot) => {
    if (!isSearch(locator)) {
      throw new SearchError(
        `This node answers ?search= locators only; ask the store for ${locator}`,
      );
    }
    const asked = parseSearchLocator(locator);
    refuseOrder(
      asked,
      s.timeOf === undefined ? ["relevance"] : ["relevance", "recent"],
      "elasticsearchSearch",
    );
    if (asked.rows === "records" && s.store === undefined) {
      throw new SearchError(
        `${locator} asks for rows, and this search node has no store to read them from; ask with format=uris`,
      );
    }
    return new Job(asked, s.page, slot);
  });
}

/**
 * Answer a batch of searches, each in its own slot: one `_msearch` and one
 * store read per round. A failure refuses the slots it touched and no
 * others: a failed `_msearch` every search still going, a failed or
 * partial response that search alone, a failed store read the searches
 * that wanted rows. A slot is answered as soon as its search is done.
 */
async function answer(s: Settled, jobs: Job[], slots: Slots): Promise<void> {
  const engine = `Elasticsearch (index ${s.index})`;
  for (;;) {
    let live = jobs.filter((job) => !job.done && slots.open(job.slot));
    if (live.length === 0) break;
    let responses: ElasticsearchSearchResponse[];
    try {
      responses = await slots.wait(
        engine,
        (signal) =>
          s.executor.msearch(s.index, live.map((job) => job.body()), {
            signal,
          }),
      );
      if (responses.length !== live.length) {
        throw new Error(
          `_msearch answered ${responses.length} searches for ${live.length}`,
        );
      }
    } catch (e) {
      slots.fail(live.map((job) => job.slot), "engine", engine, e);
      break;
    }
    // Each response is its own search's: one that failed, is partial or
    // cannot be read refuses that search alone, and the others go on.
    const exhausted = new Map<Job, boolean>();
    live.forEach((job, i) => {
      const r = responses[i];
      const failure = itemFailure(r);
      if (failure !== null) {
        slots.fail([job.slot], "engine", engine, `_msearch: ${failure}`);
        return;
      }
      try {
        exhausted.set(job, job.take(r));
      } catch (e) {
        slots.fail([job.slot], "engine", engine, `_msearch: ${describe(e)}`);
      }
    });
    live = live.filter((job) => exhausted.has(job));

    // URIs need no rows: kept now, and answered once done, before any
    // store read.
    const done = (job: Job) => {
      job.next(exhausted.get(job)!, s.page);
      if (job.done) {
        slots.answer(
          job.slot,
          answerPage(job.asked, job.kept, false, job.keys),
        );
      }
    };
    for (const job of live) {
      if (job.asked.rows !== "uris") continue;
      for (const { uri, key } of job.candidates) job.keep(uri, key);
      done(job);
    }

    // Rows are read from the store, all of this round's at once, and each
    // is checked again: a record the store changed since it was indexed is
    // answered as it is now, or not at all.
    const reading = live.filter((job) => job.asked.rows === "records");
    const wanted = new Set<string>();
    for (const job of reading) {
      for (const { uri } of job.candidates) wanted.add(uri);
    }
    const current = new Map<string, unknown>();
    if (wanted.size > 0) {
      try {
        const read = await slots.wait(
          "the store",
          () => s.store!.read([...wanted]),
        );
        for (const [uri, payload] of read) current.set(uri, payload);
      } catch (e) {
        slots.fail(reading.map((job) => job.slot), "store", "the store", e);
        continue;
      }
    }
    for (const job of reading) {
      for (const { uri, key } of job.candidates) {
        const payload = current.get(uri);
        // A delete the index has not taken yet: skipped, and the round
        // goes on to fill the page.
        if (payload === undefined || payload === null) continue;
        const text = s.textOf(uri, payload);
        if (text !== null && matches(text, job.asked.search)) {
          job.keep([uri, payload], key);
        }
      }
      done(job);
    }
  }
}

/**
 * A node that answers `?search=` locators from an Elasticsearch index, and
 * indexes what it `receive`s. It has no auth and holds the words of every
 * record it indexed: reachable from the rig only, never on a public route.
 * A write it missed is not found until `backfillElasticsearchSearch`
 * replays the store into it.
 */
export function elasticsearchSearch(
  options: ElasticsearchSearchOptions,
): ProtocolInterfaceNode {
  const s = settle(options, "elasticsearchSearch");
  return {
    receive: (outputs) => write(s, outputs),

    async read<T = unknown>(locators: string[]): Promise<Output<T>[]> {
      // A wrong locator refuses the whole read, before anything is asked.
      const jobs = jobsOf(s, locators);
      const answers = await answerEach(
        "elasticsearchSearch",
        jobs.length,
        s.deadlineMs,
        (slots) => answer(s, jobs, slots),
      );
      return locators.map((locator, i): Output<T> => [
        locator,
        answers[i] as T,
      ]);
    },

    // It holds no records, so nothing it holds changes.
    observe(_locators, signal): AsyncIterable<readonly string[]> {
      const end = new Promise<IteratorResult<readonly string[]>>((resolve) => {
        const done = () => resolve({ done: true, value: undefined });
        if (signal.aborted) done();
        else signal.addEventListener("abort", done, { once: true });
      });
      return { [Symbol.asyncIterator]: () => ({ next: () => end }) };
    },

    status() {
      return Promise.resolve({
        status: "healthy" as const,
        details: {
          search:
            `read takes ?search= on a listing or a template, answered from the Elasticsearch index ${s.index}${
              s.store === undefined ? " (URIs only: no store for rows)" : ""
            }, in URI order or x-order=${
              s.timeOf === undefined ? "relevance" : "relevance or recent"
            }`,
        },
      });
    },
  };
}

/** Records listed from the store, and indexed, per round. */
const BACKFILL_PAGE = 200;

export interface ElasticsearchBackfillRun {
  /** What to replay: a URI prefix the store lists as `{prefix}{glob}`. */
  prefix: string;
  /**
   * Below `prefix`, the URIs to list: a glob of `src/url.ts`. Absent: `**`,
   * every URI under it. The index is brought in step over each stretch
   * listed, documents the listing leaves out taken out with the rest, so a
   * glob must match every URI the index covers under `prefix`: the reach
   * of its declaration (`coversReach`) does.
   */
  glob?: string;
  /** Go on after this URI: the mark a run before this one returned. */
  from?: string;
  /**
   * Stop at the first page boundary after this many records have been
   * listed. Without it, the run goes to the end of the prefix.
   */
  budget?: number;
}

export interface ElasticsearchBackfillResult {
  /** The last URI done, to go on from; null once the prefix is done. */
  mark: string | null;
  /** Records listed from the store in this run. */
  records: number;
  /** Documents taken out because the store no longer holds their URI. */
  removed: number;
}

/**
 * Bring the index in step with what `store` holds under a prefix: for
 * records written before the index was there, or that the node missed.
 *
 *     let mark: string | null = null;
 *     do {
 *       ({ mark } = await backfillElasticsearchSearch(store, options, {
 *         prefix: "mutable://app/orgs/acme/", from: mark ?? undefined, budget: 1000,
 *       }));
 *     } while (mark !== null);
 *
 * It lists `{prefix}{glob}` from the store a page at a time, which must
 * come in code-point order of URI (as the memory and SQLite stores list),
 * and asks the index which URIs it holds over the same stretch. Then one
 * `_bulk` writes each record the index covers, as `receive` does, and
 * another takes out what the index holds that the store did not list. A
 * record the index does not cover sends nothing, unless the index held it
 * (it was indexed under other covers), and then it is taken out. A run stops
 * after about `budget` records and returns the last URI it did; a run
 * given that mark goes on from there.
 */
export async function backfillElasticsearchSearch(
  store: ProtocolRead,
  options: ElasticsearchSearchOptions,
  run: ElasticsearchBackfillRun,
): Promise<ElasticsearchBackfillResult> {
  const who = "backfillElasticsearchSearch";
  const s = settle(options, who);
  const { prefix } = run;
  if (typeof prefix !== "string" || prefix.length === 0) {
    throw new Error(`${who}: prefix is required`);
  }
  if (/[*?#{]/.test(prefix)) {
    throw new Error(
      `${who}: ${prefix} holds a character a listing reads as a wildcard`,
    );
  }
  const glob = run.glob ?? "**";
  if (typeof glob !== "string" || glob === "" || /[?#]/.test(glob)) {
    throw new Error(`${who}: glob must be a glob below the prefix`);
  }
  const budget = run.budget ?? Infinity;
  if (budget !== Infinity && (!Number.isInteger(budget) || budget < 1)) {
    throw new Error(`${who}: budget must be a whole number above 0: ${budget}`);
  }

  const dir = directory(prefix);
  const scope: Record<string, unknown>[] = [];
  if (dir !== "") scope.push({ term: { scopes: dir } });
  if (prefix !== dir) scope.push({ prefix: { uri: prefix } });

  let after: string | null =
    run.from !== undefined && run.from.startsWith(prefix) ? run.from : null;
  let mark: string | null = after;
  let records = 0;
  let removed = 0;
  for (;;) {
    if (records >= budget) return { mark, records, removed };
    const params = new URLSearchParams({
      fn: "find",
      limit: String(Math.min(BACKFILL_PAGE, budget - records)),
    });
    if (after !== null) params.set("cursor", after);
    const listing = `${prefix}${glob}?${params}`;
    const [[, page]] = await store.read([listing]);
    if (!Array.isArray(page) || page.length === 0) {
      throw new Error(`${who}: ${listing} was not answered with a page`);
    }
    const slot = page[page.length - 1] as [string, { next?: unknown }];
    const rows = (page.slice(0, -1) as Output[]).filter(([uri]) =>
      uri.startsWith(prefix) &&
      (after === null || compareUris(uri, after) > 0)
    );
    const done = rows.length === 0 || slot?.[1]?.next === null;

    // What the index holds over this page's stretch: from where the page
    // starts to its last row, or to the end.
    const range: Record<string, string> = {};
    if (after !== null) range.gt = after;
    if (!done) range.lte = rows[rows.length - 1][0];
    const filter = Object.keys(range).length > 0
      ? [...scope, { range: { uri: range } }]
      : scope;
    const held = new Map<string, string>();
    let last: string | undefined;
    for (;;) {
      const body: Record<string, unknown> = {
        size: s.page,
        sort: [{ uri: "asc" }],
        _source: false,
        track_total_hits: false,
        query: { bool: { filter } },
      };
      if (last !== undefined) body.search_after = [last];
      const [response] = await msearch(s, [body]);
      const hits = response.hits!.hits;
      for (const hit of hits) {
        last = uriOf(hit);
        held.set(last, hit._id);
      }
      if (hits.length < s.page) break;
    }

    const listed = new Set(rows.map(([uri]) => uri));
    const results = await write(s, rows, new Set(held.keys()));
    const failed = results.findIndex((r) => !r.accepted);
    if (failed >= 0) {
      throw new Error(
        `${who}: ${rows[failed][0]} was not indexed: ${results[failed].error}`,
      );
    }
    for (const [uri] of rows) {
      if (held.has(uri) && !s.covers(uri)) removed++;
    }
    const stale: ElasticsearchBulkOp[] = [];
    for (const [uri, id] of held) {
      if (!listed.has(uri)) stale.push({ delete: { id } });
    }
    if (stale.length > 0) {
      const items = await s.executor.bulk(s.index, stale, {
        refresh: s.refresh,
      });
      const bad = items.find((item) =>
        item.status !== 404 && (item.status < 200 || item.status >= 300)
      );
      if (bad !== undefined) {
        throw new Error(`${who}: _bulk ${bad.status}: ${describe(bad.error)}`);
      }
      removed += stale.length;
    }

    records += rows.length;
    if (rows.length > 0) {
      mark = rows[rows.length - 1][0];
      after = mark;
    }
    if (done) return { mark: null, records, removed };
  }
}
