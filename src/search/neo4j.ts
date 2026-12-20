/**
 * @module
 * Searches answered from a Neo4j graph: a projection beside a store, not a
 * store. The URI tree is the graph, and each record's words hang off it:
 *
 *     (:Folder {path})-[:HOLDS]->(:Folder | :Doc)
 *     (:Doc {uri, key, words, time?})-[:SAYS]->(:Word {w})
 *
 *     await provisionNeo4jSearch(executor);
 *     const search = neo4jSearch({
 *       executor, textOf: jsonText, store, page: 256, deadlineMs: 2_000,
 *     });
 *     await store.receive(outputs);
 *     await search.receive(outputs);
 *     await search.read([
 *       "mutable://app/orgs/acme/u1/notes/{id}?search=dent&limit=20",
 *       "mutable://app/orgs/acme/u2/notes/{id}?search=dent&limit=20",
 *     ]);
 *
 * ## Exposure
 *
 * This node has no auth of its own, and it holds the indexed words of
 * every record it was given, whoever owns them. Mount it only where the
 * rig reaches it, never on a public route. It answers a search inside the
 * locator's literal prefix (`literalScope`) and nowhere else; whether the
 * caller may read under that prefix is the door's call, made per locator
 * as it is for any read. Owner isolation is the door's job, not this
 * node's.
 *
 * ## Writes
 *
 * `receive` replaces what a record says: its words are the library's
 * `words(textOf(uri, payload))`, folded by `text.ts` before Neo4j sees
 * them, so no Neo4j analyzer decides case, accents or word breaks and a
 * match is exactly the contract's. A null text, a text of no words, and a
 * delete (`[uri, null]`) take the `Doc` out; folders and words stay.
 *
 * A record reaches this node only when whoever writes the store also
 * writes here. If the store kept a write and this node missed it, the
 * record is not found (or is found by what it said before) until it is
 * repaired: `backfillNeo4j` replays a store listing into the node, a
 * budget at a time, resumable from the mark it returns, and takes out
 * what the node holds and the store no longer lists.
 *
 * ## Reads
 *
 * `read` answers `?search=` locators and refuses every other locator. A
 * batch of search locators (an omnibar asking one per root) is answered
 * together: one Cypher statement per round for all of them, each with its
 * own limit and cursor, the answers in input order and in the usual
 * per-locator shape.
 *
 * For each locator it finds the rarest search word (the fewest `SAYS`
 * edges under words that start with it, read from node degrees), then:
 *
 *   - no edges: nothing matches, nothing more is read;
 *   - few edges (at most `page`): start from those words and keep the
 *     docs inside the locator's range that say every word;
 *   - many: walk the range in order and check each doc's words, which a
 *     dense word with a small `limit` ends early; if `page` docs pass
 *     without filling the page, go on from the words instead.
 *
 * A template's holes are checked by `inScope` here, a page of candidates
 * at a time, until the limit is filled; the cursor is the last URI.
 *
 * ## Order
 *
 * Neo4j compares strings by UTF-16 code unit, which is not code-point
 * order: it puts `"a😀"` before `"a￿"`. So each doc also carries
 * `key = orderKey(uri)`, a spelling of its URI with no surrogates in it,
 * whose order is the URI's code-point order under any comparison. Ranges,
 * cursors and `ORDER BY` are on `key`, and are exact.
 *
 * ## Ranked
 *
 * `x-order=relevance` scores each matching doc with the reference
 * relevance of `rank.ts`, in Cypher, from the doc's own `words` list: 4096
 * for each search word the list holds whole, plus 4095 less its size (at
 * most 4095). `x-order=recent`, when the node has a `timeOf`, sorts on the
 * doc's `time` property, docs without one last. Ties go by `key`. Ranked
 * candidates are found the way URI order finds them (from the rarest word
 * when it has at most `page` edges, else by walking the range), but every
 * one is scored before the first is answered, so a ranked search reads all
 * of its matches whatever the `limit`. Each round answers the next `take`
 * after the cursor's `(key, uri)`; a round whose hits a template's holes
 * leave out goes on from the last of them.
 *
 * ## Rows
 *
 * This node knows which URIs match. A search that asks for rows
 * (`format=records` on a template, a glob listing without `format=uris`)
 * reads them from `store`; without a store it is refused.
 *
 * A URI the graph names and the store no longer holds is a delete the
 * graph has not followed yet (a follower behind, a writer between its two
 * writes). Its row is skipped, and the graph is asked again after it, so
 * the page still holds `limit` rows when that many follow. A search for
 * URIs reads no rows, so it can still name such a URI until the graph
 * takes the delete.
 *
 * ## Failures and the deadline
 *
 * Each locator is answered in its own slot, or refused there with a
 * refusal payload (`refusal.ts`); a failure touches only the slots it
 * reached. A statement that fails refuses the searches it was asked for
 * (`code: "engine"`): plain and ranked searches are separate statements,
 * so one may fail and the other answer. A store read that fails refuses
 * the searches that wanted rows (`code: "store"`); searches for URIs are
 * answered.
 *
 * A read takes at most `deadlineMs`, its rounds and its rows together. At
 * the deadline every search already answered keeps its answer, every other
 * is refused with `code: "deadline"`, naming what the read waited on
 * (Neo4j, or the store), and the statement in flight is handed an aborted
 * signal. A locator this node could never answer (not a search, no words,
 * an order it does not declare, rows with no store) still throws, before
 * anything is asked.
 */

import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
} from "@bandeira-tech/b3nd-core/types";
import { upperBound } from "../template/template.ts";
import {
  answerPage,
  askedAfter,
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
import { SearchError, type TextOf, type TimeOf, words } from "./text.ts";
import { answerEach, checkDeadline, type Slots } from "./deadline.ts";

/** Runs one Cypher statement and hands back its rows as objects. */
export interface Neo4jExecutor {
  /**
   * A search's statements come with `signal`, which fires at the read's
   * deadline: an executor that passes it on (to `fetch`) stops the request
   * there. One that ignores it is not waited for past the deadline.
   */
  run(
    cypher: string,
    params?: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<Record<string, unknown>[]>;
}

/** Anything that reads: the node that keeps the records. */
export interface Neo4jRecordSource {
  read: ProtocolInterfaceNode["read"];
}

export interface Neo4jSearchOptions {
  executor: Neo4jExecutor;
  /** What a record says, as its protocol reads it. Required. */
  textOf: TextOf;
  /** Where rows are read from when a search asks for rows. */
  store?: Neo4jRecordSource;
  /**
   * The most candidates asked for per locator per round, and the most
   * docs a walk passes before it goes on from the words. Required, a whole
   * number from 1: the measures here ran 256.
   */
  page: number;
  /**
   * The most milliseconds a read may take, rounds and rows together.
   * Required. Past it each search not yet answered is refused in its slot
   * (`code: "deadline"`, `waitingOn` Neo4j or the store), and the statement
   * in flight is aborted (see `Neo4jExecutor.run`).
   */
  deadlineMs: number;
  /**
   * A record's time, as its protocol reads it. Given, each doc keeps it and
   * the node answers `x-order=recent`; without it, that order is refused.
   * There is no default: no time is assumed.
   */
  timeOf?: TimeOf;
}

/** The statements that make the graph's constraints and indexes. */
export const NEO4J_SEARCH_SCHEMA = [
  "CREATE CONSTRAINT b3nd_folder_path IF NOT EXISTS FOR (f:Folder) REQUIRE f.path IS UNIQUE",
  "CREATE CONSTRAINT b3nd_doc_uri IF NOT EXISTS FOR (d:Doc) REQUIRE d.uri IS UNIQUE",
  "CREATE CONSTRAINT b3nd_word_w IF NOT EXISTS FOR (w:Word) REQUIRE w.w IS UNIQUE",
  "CREATE RANGE INDEX b3nd_doc_key IF NOT EXISTS FOR (d:Doc) ON (d.key)",
];

/**
 * Make the constraints and indexes, and wait for them to be online. Asked
 * for once, by whoever owns the database. Each unique constraint is backed
 * by a range index, which `STARTS WITH` seeks through.
 */
export async function provisionNeo4jSearch(
  executor: Neo4jExecutor,
): Promise<void> {
  for (const cypher of NEO4J_SEARCH_SCHEMA) await executor.run(cypher);
  await executor.run("CALL db.awaitIndexes(300)");
}

/** The first code unit `orderKey` spells another way. */
const ESCAPE = 0xd7ff;
const NEEDS_ESCAPE = /[퟿-￿]/;
/** Above every key: keys hold no code unit at or above U+D800. */
const TOP = "";

/**
 * A spelling of `uri` whose order, under UTF-16 and code-point comparison
 * alike, is the code-point order of the URIs. A code point below U+D7FF is
 * kept; any other is written as U+D7FF and two units of eleven bits each
 * (`U+1000 + bits`). No unit of a key is a surrogate, so Neo4j's UTF-16
 * comparison and its UTF-8 index agree with `compareUris`. Prefixes are
 * kept: `orderKey(p)` starts `orderKey(u)` exactly when `p` starts `u`.
 * Plain ASCII URIs are their own key.
 */
export function orderKey(uri: string): string {
  if (!NEEDS_ESCAPE.test(uri)) return uri;
  let out = "";
  for (const ch of uri) {
    const c = ch.codePointAt(0)!;
    out += c < ESCAPE ? ch : String.fromCharCode(
      ESCAPE,
      0x1000 + (c >> 11),
      0x1000 + (c & 0x7ff),
    );
  }
  return out;
}

/** The smallest key above `key`: what "after the cursor" starts at. */
const after = (key: string) => key + "\u0000";

/**
 * Every "/"-ended folder above `uri`, outermost first: the scheme's
 * `mutable://`, then one per "/" after it. A URI that ends in "/" is not
 * its own folder.
 */
export function foldersOf(uri: string): string[] {
  const scheme = uri.indexOf("://");
  const start = scheme < 0 ? 0 : scheme + 3;
  const out: string[] = scheme < 0 ? [] : [uri.slice(0, start)];
  for (let i = uri.indexOf("/", start); i >= 0; i = uri.indexOf("/", i + 1)) {
    if (i === uri.length - 1) break;
    out.push(uri.slice(0, i + 1));
  }
  return out;
}

/** One record as the graph is told it: new words, or none (take it out). */
interface Row {
  uri: string;
  key: string;
  words: string[] | null;
  /** Its time, or null for none (and the property is taken out). */
  time: number | null;
  folders: string[];
}

const RECEIVE_CYPHER = `
UNWIND $rows AS row
CALL (row) {
  MATCH (:Doc {uri: row.uri})-[s:SAYS]->(w:Word)
  WHERE row.words IS NULL OR NOT w.w IN row.words
  DELETE s
}
CALL (row) {
  WITH row WHERE row.words IS NULL
  MATCH (d:Doc {uri: row.uri})
  DETACH DELETE d
}
CALL (row) {
  WITH row WHERE row.words IS NOT NULL
  OPTIONAL MATCH (had:Doc {uri: row.uri})
  WITH row, had IS NULL AS fresh
  MERGE (d:Doc {uri: row.uri})
  SET d.key = row.key, d.words = row.words, d.time = row.time
  WITH row, d, fresh
  CALL (row, d, fresh) {
    WITH row, d WHERE fresh AND size(row.folders) > 0
    CALL (row) {
      UNWIND row.folders AS path
      MERGE (:Folder {path: path})
    }
    CALL (row) {
      UNWIND range(1, size(row.folders) - 1) AS i
      MATCH (up:Folder {path: row.folders[i - 1]})
      MATCH (down:Folder {path: row.folders[i]})
      MERGE (up)-[:HOLDS]->(down)
    }
    MATCH (parent:Folder {path: row.folders[size(row.folders) - 1]})
    CREATE (parent)-[:HOLDS]->(d)
  }
  CALL (row, d) {
    UNWIND row.words AS word
    MERGE (w:Word {w: word})
    MERGE (d)-[:SAYS]->(w)
  }
}`;

/**
 * One round for a batch of searches. Per locator (`ask`): the rarest term
 * and its edge count, then one of three ways (see the module comment). A
 * walk that passes `$budget` docs without filling `$take` says how far it
 * got (`scanned`, `last`), so the next round goes on from the words.
 *
 * A way not taken must cost nothing, and a `WHERE mode = …` in front of a
 * subquery does not see to it: the planner puts that filter after the
 * index seek, so every way would read its range. So the way chosen is
 * written into each seek's own bounds instead: a way not taken seeks the
 * words that start with null, or the empty range `[from, from)`. For the
 * same reason the docs reached from the words carry no label: with one,
 * the planner seeks the whole range on `Doc.key` too and joins the two.
 * Only a doc says a word, so nothing else is reached.
 *
 * Each term's edge count is read once per round (`$terms`, every term of
 * the batch once), not once per locator: an omnibar asks the same words
 * under every root, and a one-letter term starts hundreds of words.
 *
 * The seeks say `USING INDEX SEEK`, not `USING INDEX`: the plan is cached
 * per size of `$asks`, and for a batch of one the planner met the plain
 * hint with a scan of every word (15,400 db hits where the seek took 185).
 */
const SEARCH_CYPHER = `
UNWIND $terms AS t
CALL (t) {
  MATCH (w:Word) WHERE w.w STARTS WITH t
  RETURN sum(COUNT { (w)<-[:SAYS]-() }) AS df
}
WITH collect({ t: t, df: df }) AS counts
UNWIND $asks AS ask
CALL (ask, counts) {
  UNWIND counts AS c
  WITH c WHERE c.t IN ask.terms
  WITH c.t AS t, c.df AS df ORDER BY df ASC LIMIT 1
  RETURN t AS rarest, df AS rare
}
WITH ask, rarest, rare, CASE
  WHEN rare = 0 THEN 'none'
  WHEN ask.words OR rare <= $budget THEN 'words'
  ELSE 'walk' END AS mode
WITH ask, mode,
  CASE mode WHEN 'words' THEN rarest END AS start,
  CASE mode WHEN 'walk' THEN ask.to ELSE ask.from END AS walkTo
CALL (ask, start) {
  MATCH (w:Word) USING INDEX SEEK w:Word(w) WHERE w.w STARTS WITH start
  MATCH (w)<-[:SAYS]-(d)
  WITH DISTINCT d
  WHERE d.key >= ask.from AND d.key < ask.to
    AND all(t IN ask.terms WHERE any(v IN d.words WHERE v STARTS WITH t))
  WITH d.key AS key, d.uri AS uri
  ORDER BY key LIMIT $take
  RETURN collect(uri) AS byWords
}
CALL (ask, walkTo) {
  MATCH (d:Doc) USING INDEX SEEK d:Doc(key)
  WHERE d.key >= ask.from AND d.key < walkTo
  WITH d ORDER BY d.key ASC LIMIT $budget
  WITH d WHERE all(t IN ask.terms WHERE any(v IN d.words WHERE v STARTS WITH t))
  WITH d LIMIT $take
  RETURN collect(d.uri) AS byWalk
}
WITH ask, mode, byWords, byWalk,
  CASE WHEN size(byWalk) < $take THEN walkTo ELSE ask.from END AS scanTo
CALL (ask, scanTo) {
  MATCH (d:Doc) USING INDEX SEEK d:Doc(key)
  WHERE d.key >= ask.from AND d.key < scanTo
  WITH d.key AS key ORDER BY key ASC LIMIT $budget
  RETURN count(key) AS scanned, max(key) AS last
}
RETURN ask.i AS i, mode, byWords + byWalk AS hits, scanned, last`;

/**
 * One round of ranked searches. Per locator, the candidates (from the
 * rarest word, or a walk of the range when that word has more than
 * `$budget` edges), each scored, the next `$take` after the cursor
 * (`ask.after`, `ask.afterKey`) in the order asked. A locator with no
 * candidate after its cursor gives no row.
 */
const RANKED_CYPHER = `
UNWIND $asks AS ask
CALL (ask) {
  UNWIND ask.terms AS t
  CALL (t) {
    MATCH (w:Word) WHERE w.w STARTS WITH t
    RETURN sum(COUNT { (w)<-[:SAYS]-() }) AS df
  }
  WITH t, df ORDER BY df ASC LIMIT 1
  RETURN t AS rarest, df AS rare
}
WITH ask, rare,
  CASE WHEN rare > 0 AND rare <= $budget THEN rarest END AS start,
  CASE WHEN rare > $budget THEN ask.to ELSE ask.from END AS walkTo
CALL (ask, start) {
  MATCH (w:Word) USING INDEX w:Word(w) WHERE w.w STARTS WITH start
  MATCH (w)<-[:SAYS]-(d)
  WITH DISTINCT d
  WHERE d.key >= ask.from AND d.key < ask.to
  RETURN collect(d) AS byWords
}
CALL (ask, walkTo) {
  MATCH (d:Doc) USING INDEX d:Doc(key)
  WHERE d.key >= ask.from AND d.key < walkTo
  RETURN collect(d) AS byWalk
}
UNWIND byWords + byWalk AS d
WITH ask, d
WHERE all(t IN ask.terms WHERE any(v IN d.words WHERE v STARTS WITH t))
WITH ask, d, CASE ask.order
  WHEN 'relevance' THEN
    size([t IN ask.terms WHERE t IN d.words]) * $whole + $most
      - CASE WHEN size(d.words) < $most THEN size(d.words) ELSE $most END
  ELSE d.time END AS rank
WHERE ask.afterKey IS NULL OR CASE
  WHEN ask.after IS NULL THEN rank IS NULL AND d.key > ask.afterKey
  ELSE rank IS NULL OR rank < ask.after
    OR (rank = ask.after AND d.key > ask.afterKey) END
WITH ask, d.uri AS uri, d.key AS key, rank
ORDER BY rank IS NULL, rank DESC, key ASC
WITH ask, collect([uri, rank, key]) AS ranked
RETURN ask.i AS i, 'ranked' AS mode, ranked[0..$take] AS hits`;

/** One ranked search locator, as it is being answered. */
interface RankedPending {
  asked: SearchLocator;
  from: string;
  to: string;
  /** The key and `orderKey` of the last row passed; null key: no time. */
  after: RankKey;
  afterKey: string | null;
  /** Matches in scope so far, in order, with their keys; at most `need`. */
  kept: { uri: string; key: RankKey }[];
  need: number;
  done: boolean;
  /** The slot of the read it answers. */
  slot: number;
}

function rankedPending(asked: SearchLocator, slot: number): RankedPending {
  const from = orderKey(asked.lower);
  const to = asked.upper === null ? TOP : orderKey(asked.upper);
  return {
    asked,
    from,
    to,
    after: asked.cursor === undefined ? null : asked.after ?? null,
    afterKey: asked.cursor === undefined ? null : orderKey(asked.cursor),
    kept: [],
    need: asked.limit === undefined ? Infinity : asked.limit + 1,
    done: from >= to,
    slot,
  };
}

/** One search locator, as it is being answered. */
interface Pending {
  asked: SearchLocator;
  /** Keys from here, inclusive, to `to`, exclusive. */
  from: string;
  to: string;
  /** Go on from the words, after a walk that did not fill its page. */
  words: boolean;
  /** Matches in scope so far, in order; at most `need`. */
  kept: string[];
  need: number;
  done: boolean;
  /** The slot of the read it answers. */
  slot: number;
}

function pending(asked: SearchLocator, slot: number): Pending {
  const strict = asked.cursor !== undefined &&
    compareUris(asked.cursor, asked.lower) >= 0;
  const from = strict ? after(orderKey(asked.cursor!)) : orderKey(asked.lower);
  const to = asked.upper === null ? TOP : orderKey(asked.upper);
  return {
    asked,
    from,
    to,
    words: false,
    kept: [],
    need: asked.limit === undefined ? Infinity : asked.limit + 1,
    done: from >= to,
    slot,
  };
}

/** What `neo4jSearch` keeps for `backfillNeo4j`. */
interface Inner {
  executor: Neo4jExecutor;
}
const inners = new WeakMap<ProtocolInterfaceNode, Inner>();

/** A search node over a Neo4j graph. See the module comment. */
export function neo4jSearch(
  options: Neo4jSearchOptions,
): ProtocolInterfaceNode {
  const { executor, store } = options;
  if (!executor || typeof executor.run !== "function") {
    throw new Error("neo4jSearch: executor is required");
  }
  const textOf = options.textOf;
  if (typeof textOf !== "function") {
    throw new Error("neo4jSearch: textOf is required");
  }
  const page = options.page;
  if (!Number.isInteger(page) || page < 1) {
    throw new Error(
      `neo4jSearch: page is required, a whole number from 1; got ${
        String(page)
      }`,
    );
  }
  const deadlineMs = checkDeadline(options.deadlineMs, "neo4jSearch");
  const timeOf = options.timeOf;
  if (timeOf !== undefined && typeof timeOf !== "function") {
    throw new Error("neo4jSearch: timeOf, when given, must be a function");
  }
  const orders = timeOf === undefined
    ? ["relevance"] as const
    : ["relevance", "recent"] as const;

  /**
   * Run every ranked search to its page, one statement per round. A
   * statement that fails refuses the slots it was asked for.
   */
  async function rank(all: RankedPending[], slots: Slots): Promise<void> {
    for (let round = 0;; round++) {
      const live = all.filter((p) => !p.done);
      if (live.length === 0) return;
      // Every candidate is scored each round, so ask for more each time.
      const take = Math.min(
        page * 2 ** round,
        Math.max(...live.map((p) => p.need - p.kept.length)),
      );
      let rows: Record<string, unknown>[];
      try {
        rows = await slots.wait(
          "Neo4j",
          (signal) =>
            executor.run(RANKED_CYPHER, {
              asks: live.map((p, i) => ({
                i,
                terms: p.asked.search.terms,
                from: p.from,
                to: p.to,
                order: p.asked.order,
                after: p.after,
                afterKey: p.afterKey,
              })),
              take: Number.isFinite(take) ? take : 2 ** 31 - 1,
              budget: page,
              whole: RELEVANCE_WHOLE,
              most: RELEVANCE_WORDS,
            }, { signal }),
        );
      } catch (e) {
        slots.fail(live.map((p) => p.slot), "engine", "Neo4j", e);
        for (const p of live) p.done = true;
        return;
      }
      const got = new Map(rows.map((row) => [Number(row.i), row]));
      live.forEach((p, i) => {
        const hits = (got.get(i)?.hits ?? []) as [string, RankKey, string][];
        for (const [uri, key] of hits) {
          if (!p.asked.inScope(uri)) continue;
          p.kept.push({ uri, key });
          if (p.kept.length >= p.need) {
            p.done = true;
            return;
          }
        }
        if (hits.length < take) p.done = true;
        else {
          const [, key, last] = hits[hits.length - 1];
          p.after = key;
          p.afterKey = last;
        }
      });
    }
  }

  /**
   * Run every pending search to its page, one statement per round. A
   * statement that fails refuses the slots it was asked for; a row missing
   * from its answer refuses that slot alone.
   */
  async function find(all: Pending[], slots: Slots): Promise<void> {
    for (;;) {
      const live = all.filter((p) => !p.done);
      if (live.length === 0) return;
      const take = Math.min(
        page,
        Math.max(...live.map((p) => p.need - p.kept.length)),
      );
      let rows: Record<string, unknown>[];
      try {
        rows = await slots.wait(
          "Neo4j",
          (signal) =>
            executor.run(SEARCH_CYPHER, {
              terms: [...new Set(live.flatMap((p) => p.asked.search.terms))],
              asks: live.map((p, i) => ({
                i,
                terms: p.asked.search.terms,
                from: p.from,
                to: p.to,
                words: p.words,
              })),
              take,
              budget: page,
            }, { signal }),
        );
      } catch (e) {
        slots.fail(live.map((p) => p.slot), "engine", "Neo4j", e);
        for (const p of live) p.done = true;
        return;
      }
      const got = new Map(rows.map((row) => [Number(row.i), row]));
      live.forEach((p, i) => {
        const row = got.get(i);
        if (row === undefined) {
          slots.fail(
            [p.slot],
            "engine",
            "Neo4j",
            "its answer has no row for this search",
          );
          p.done = true;
          return;
        }
        const hits = (row.hits as string[]).slice().sort(compareUris);
        for (const uri of hits) {
          if (!p.asked.inScope(uri)) continue;
          p.kept.push(uri);
          if (p.kept.length >= p.need) {
            p.done = true;
            return;
          }
        }
        if (row.mode === "none") p.done = true;
        else if (hits.length >= take) {
          p.from = after(orderKey(hits[hits.length - 1]));
        } else if (row.mode === "words") p.done = true;
        else if (Number(row.scanned) < page) p.done = true;
        else {
          p.from = after(row.last as string);
          p.words = true;
        }
        if (p.from >= p.to) p.done = true;
      });
    }
  }

  /** One search being answered: where it stands and what it has. */
  interface Answering {
    slot: number;
    asked: SearchLocator;
    /** The search as it is asked now: after the rows skipped so far. */
    at: SearchLocator;
    rows: (string | Output)[];
    keys: RankKey[];
  }

  /**
   * Answer a batch, each locator in its own slot. Plain and ranked
   * searches go on apart (separate statements), and each slot is answered
   * as soon as its own page is whole: a search for URIs once the graph has
   * answered it, a search for rows once its rows are read. So a failure,
   * or the deadline, takes from a slot only what that slot was waiting on.
   */
  async function answer(asks: SearchLocator[], slots: Slots): Promise<void> {
    const all = asks.map((asked, slot): Answering => ({
      slot,
      asked,
      at: asked,
      rows: [],
      keys: [],
    }));
    await Promise.all([
      settle(
        all.filter((a) => a.asked.order === null),
        async (live) => {
          const ps = live.map((a) => pending(a.at, a.slot));
          await find(ps, slots);
          return ps.map((p) => p.kept.map((uri) => ({ uri, key: null })));
        },
        slots,
      ),
      settle(
        all.filter((a) => a.asked.order !== null),
        async (live) => {
          const ps = live.map((a) => rankedPending(a.at, a.slot));
          await rank(ps, slots);
          return ps.map((p) => p.kept);
        },
        slots,
      ),
    ]);
  }

  /**
   * Take searches from the graph's matches to their answers: `engine`
   * finds each one's matches after its cursor, the rows are read from the
   * store, and a search whose rows the store no longer holds (a delete the
   * graph has not followed yet) asks the graph again after them, for as
   * many rows as were skipped, so a page holds `limit` rows whenever that
   * many follow and its cursor is its last row.
   */
  async function settle(
    searches: Answering[],
    engine: (
      live: Answering[],
    ) => Promise<{ uri: string; key: RankKey }[][]>,
    slots: Slots,
  ): Promise<void> {
    let live = searches;
    while (live.length > 0) {
      const found = await engine(live);
      const pages = live.map((a, i) => {
        const limit = a.at.limit ?? found[i].length;
        return {
          shown: found[i].slice(0, limit),
          more: found[i].length > limit,
        };
      });
      // URIs need no rows: answered now.
      live.forEach((a, i) => {
        if (a.at.rows !== "uris" || !slots.open(a.slot)) return;
        for (const { uri, key } of pages[i].shown) {
          a.rows.push(uri);
          a.keys.push(key);
        }
        slots.answer(
          a.slot,
          answerPage(a.asked, a.rows, pages[i].more, a.keys),
        );
      });
      const reading = live.filter((a) => slots.open(a.slot));
      if (reading.length === 0) return;
      const wanted = new Set<string>();
      live.forEach((a, i) => {
        if (slots.open(a.slot)) {
          for (const { uri } of pages[i].shown) wanted.add(uri);
        }
      });
      const records = new Map<string, unknown>();
      if (wanted.size > 0) {
        try {
          const read = await slots.wait(
            "the store",
            () => store!.read([...wanted]),
          );
          for (const [uri, payload] of read) records.set(uri, payload);
        } catch (e) {
          slots.fail(reading.map((a) => a.slot), "store", "the store", e);
          return;
        }
      }
      const again: Answering[] = [];
      live.forEach((a, i) => {
        if (!slots.open(a.slot)) return;
        const { shown, more } = pages[i];
        let skipped = 0;
        for (const { uri, key } of shown) {
          const payload = records.get(uri);
          if (payload === undefined || payload === null) {
            skipped++;
            continue;
          }
          a.rows.push([uri, payload]);
          a.keys.push(key);
        }
        if (skipped === 0 || !more) {
          slots.answer(a.slot, answerPage(a.asked, a.rows, more, a.keys));
        } else {
          a.at = askedAfter(a.at, shown[shown.length - 1], skipped);
          again.push(a);
        }
      });
      live = again;
    }
  }

  function rowOf(uri: string, payload: unknown): Row {
    const text = payload === null || payload === undefined
      ? null
      : textOf(uri, payload);
    const said = text === null ? [] : words(text);
    const time = said.length > 0 && timeOf !== undefined
      ? timeKey(timeOf, uri, payload)
      : null;
    return {
      uri,
      key: orderKey(uri),
      words: said.length === 0 ? null : said,
      time,
      folders: foldersOf(uri),
    };
  }

  const node: ProtocolInterfaceNode = {
    async receive(outputs: Output[]): Promise<ReceiveResult[]> {
      const results: ReceiveResult[] = [];
      // The last write of a URI in the batch is the one that counts.
      const last = new Map<string, Row>();
      for (const output of outputs) {
        const [uri, payload] = Array.isArray(output) ? output : [];
        if (typeof uri !== "string" || uri.length === 0) {
          results.push({ accepted: false, error: "uri must be a string" });
          continue;
        }
        let row: Row;
        try {
          row = rowOf(uri, payload);
        } catch (e) {
          results.push({ accepted: false, error: (e as Error).message });
          continue;
        }
        last.delete(uri);
        last.set(uri, row);
        results.push({ accepted: true });
      }
      if (last.size === 0) return results;
      try {
        await executor.run(RECEIVE_CYPHER, { rows: [...last.values()] });
      } catch (e) {
        const error = `the search graph did not take this write: ${
          (e as Error).message
        }`;
        return results.map((r) => r.accepted ? { accepted: false, error } : r);
      }
      return results;
    },

    async read<T = unknown>(locators: string[]): Promise<Output<T>[]> {
      // A refused locator refuses the whole read, before anything is asked.
      const asks = locators.map((locator) => {
        if (!isSearch(locator)) {
          throw new SearchError(
            `This node answers ?search= locators only: ${locator}`,
          );
        }
        const asked = parseSearchLocator(locator);
        refuseOrder(asked, orders, "neo4jSearch");
        if (asked.rows === "records" && store === undefined) {
          throw new SearchError(
            `${locator} asks for rows, and this search node has no store to read them from; ask for URIs (format=uris)`,
          );
        }
        return asked;
      });
      if (asks.length === 0) return [];
      const answers = await answerEach(
        "neo4jSearch",
        asks.length,
        deadlineMs,
        (slots) => answer(asks, slots),
      );
      return locators.map((locator, i): Output<T> => [
        locator,
        answers[i] as T,
      ]);
    },

    observe(): AsyncIterable<readonly string[]> {
      return {
        [Symbol.asyncIterator]: () => ({
          next: () =>
            Promise.reject(
              new SearchError("A search node has nothing to observe"),
            ),
        }),
      };
    },

    async status() {
      try {
        await executor.run("RETURN 1 AS up");
      } catch (e) {
        return {
          status: "unhealthy" as const,
          message: `Neo4j did not answer: ${(e as Error).message}`,
        };
      }
      return {
        status: "healthy" as const,
        details: {
          search:
            `read takes ?search= on a listing or a template and nothing else, answered from a Neo4j graph of the URI tree and its words, in URI order or x-order=${
              orders.join(" or ")
            }`,
        },
      };
    },
  };
  inners.set(node, { executor });
  return node;
}

export interface BackfillNeo4jRun {
  /** The literal prefix to replay, listed as `<prefix>**`. */
  prefix: string;
  /**
   * Stop at the first page boundary after this many records have been
   * listed. Without it, the run goes to the end of `prefix`.
   */
  budget?: number;
  /** Go on after this URI: the mark a run before this one returned. */
  from?: string | null;
}

export interface BackfillNeo4jResult {
  /** The last URI done, to go on from; null once `head` is done. */
  mark: string | null;
  /** Records listed from the store in this run. */
  records: number;
  /** Docs the graph held that the store no longer lists, taken out. */
  removed: number;
}

/** Records listed from the store per page of a backfill. */
const BACKFILL_PAGE = 200;

/**
 * Bring a search node in step with what `store` holds under `prefix`: after
 * a write the store kept and the node missed, or for records written
 * before the node was there.
 *
 *     let mark: string | null = null;
 *     do {
 *       ({ mark } = await backfillNeo4j(store, search, {
 *         prefix,
 *         budget: 1000,
 *         from: mark,
 *       }));
 *     } while (mark !== null);
 *
 * It lists `<prefix>**` from the store a page at a time, in code-point order
 * (the order a store's listing and cursor use), and gives each page to
 * the node's `receive`, which writes the same words a live write would.
 * Over the same stretch of URIs it reads what the graph holds, and takes
 * out docs the store did not list. `node` must come from `neo4jSearch`.
 */
export async function backfillNeo4j(
  store: Neo4jRecordSource,
  node: ProtocolInterfaceNode,
  run: BackfillNeo4jRun,
): Promise<BackfillNeo4jResult> {
  const inner = inners.get(node);
  if (inner === undefined) {
    throw new Error("backfillNeo4j: node must be made by neo4jSearch");
  }
  const head = run.prefix;
  if (typeof head !== "string" || /[*?#{]/.test(head)) {
    throw new Error(
      `backfillNeo4j: prefix must be literal, with no wildcard: ${head}`,
    );
  }
  const budget = run.budget ?? Infinity;
  if (budget !== Infinity && (!Number.isInteger(budget) || budget < 1)) {
    throw new Error(
      `backfillNeo4j: budget must be a whole number above 0: ${budget}`,
    );
  }
  let mark = run.from ?? null;
  if (mark !== null && !mark.startsWith(head)) {
    throw new Error(`backfillNeo4j: from ${mark} is not under ${head}`);
  }
  const end = upperBound(head);
  let records = 0;
  let removed = 0;
  for (;;) {
    if (records >= budget) return { mark, records, removed };
    const params = new URLSearchParams({
      fn: "find",
      limit: String(Math.min(BACKFILL_PAGE, budget - records)),
    });
    if (mark !== null) params.set("cursor", mark);
    const listing = `${head}**?${params}`;
    const [[, answer]] = await store.read([listing]);
    if (!Array.isArray(answer) || answer.length === 0) {
      throw new Error(`backfillNeo4j: ${listing} was not answered with a page`);
    }
    const slot = answer[answer.length - 1] as [string, { next?: unknown }];
    const rows = (answer.slice(0, -1) as Output[]).filter(([uri]) =>
      uri.startsWith(head) && (mark === null || compareUris(uri, mark) > 0)
    );
    const done = rows.length === 0 || slot?.[1]?.next === null;

    // What the graph holds over the stretch this page covers.
    const from = mark === null ? orderKey(head) : after(orderKey(mark));
    const to = done
      ? (end === null ? TOP : orderKey(end))
      : after(orderKey(rows[rows.length - 1][0]));
    const held = await inner.executor.run(
      "MATCH (d:Doc) WHERE d.key >= $from AND d.key < $to RETURN d.uri AS uri",
      { from, to },
    );
    const listed = new Set(rows.map(([uri]) => uri));
    const gone: Output[] = held
      .map((row) => row.uri as string)
      .filter((uri) => !listed.has(uri))
      .map((uri) => [uri, null]);
    const results = await node.receive([...rows, ...gone]);
    const refused = results.find((r) => !r.accepted);
    if (refused) {
      throw new Error(`backfillNeo4j: the node refused: ${refused.error}`);
    }
    records += rows.length;
    removed += gone.length;
    if (rows.length > 0) mark = rows[rows.length - 1][0];
    if (done) return { mark: null, records, removed };
  }
}
