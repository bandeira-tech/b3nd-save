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
 *       executor,
 *       space: "app.notes@1", // its own part of the graph
 *       covers: () => true,   // the URIs it holds
 *       textOf: jsonText,
 *       store,
 *       page: 256,
 *       deadlineMs: 2_000,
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
 *     dense word with a small `limit` ends early. A walk that passes its
 *     docs without filling the page walks twice as far the round after,
 *     until the docs it has walked and would walk are as many as the
 *     word's edges: then it goes on from the words. When the docs left in
 *     its range are fewer than the word's edges (and at most `REST`
 *     pages), it walks all of them instead.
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
 * reached. Plain and ranked searches are separate statements, so one may
 * fail and the other answer. A round's statement holds every search still
 * going, the shared read of each word with them, and Neo4j does not say
 * whose part failed; so when it fails, each of those searches goes on
 * alone, and is refused (`code: "engine"`) only when its own statement
 * fails too. That costs a statement per search on a failure, inside the
 * same deadline. A store read that fails refuses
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
import { answerEach, checkDeadline, type Slots, within } from "./deadline.ts";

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
  /**
   * The index's own part of the graph: every doc, word and folder it
   * writes carries `space`, and it reads nothing else. Required. One per
   * index (a declaration's `name@version`), so two indexes over the same
   * records keep their own words and answer apart, and filling one reads
   * and writes nothing of another's. A graph holds any number of spaces.
   */
  space: string;
  /**
   * The URIs this index holds. A write to any other URI is accepted and
   * sends nothing to the graph, and a backfill takes none of them in.
   * Required: a declaration's `covers`, or `() => true` for every URI the
   * node is given.
   */
  covers: (uri: string) => boolean;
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
   * in flight is aborted (see `Neo4jExecutor.run`). It bounds `status()`
   * too: a graph that does not answer its probe in time is `unhealthy`.
   */
  deadlineMs: number;
  /**
   * A record's time, as its protocol reads it. Given, each doc keeps it and
   * the node answers `x-order=recent`; without it, that order is refused.
   * There is no default: no time is assumed.
   */
  timeOf?: TimeOf;
}

/**
 * The statements that make the graph's constraints and indexes. Every one
 * leads with `space`, so a seek stays inside one index's part of the
 * graph: a word's seek is `space = $space AND w STARTS WITH $start`, a
 * walk `space = $space AND key >= $from AND key < $to`.
 */
export const NEO4J_SEARCH_SCHEMA = [
  // Made before spaces: one graph for every index. Their uniqueness would
  // refuse a second space's doc of the same URI.
  "DROP CONSTRAINT b3nd_folder_path IF EXISTS",
  "DROP CONSTRAINT b3nd_doc_uri IF EXISTS",
  "DROP CONSTRAINT b3nd_word_w IF EXISTS",
  "DROP INDEX b3nd_doc_key IF EXISTS",
  "CREATE CONSTRAINT b3nd_search_folder IF NOT EXISTS FOR (f:Folder) REQUIRE (f.space, f.path) IS UNIQUE",
  "CREATE CONSTRAINT b3nd_search_doc IF NOT EXISTS FOR (d:Doc) REQUIRE (d.space, d.uri) IS UNIQUE",
  "CREATE CONSTRAINT b3nd_search_word IF NOT EXISTS FOR (w:Word) REQUIRE (w.space, w.w) IS UNIQUE",
  "CREATE RANGE INDEX b3nd_search_doc_key IF NOT EXISTS FOR (d:Doc) ON (d.space, d.key)",
];

/**
 * Make the constraints and indexes, and wait for them to be online. Asked
 * for once, by whoever owns the database; every space shares them. Each
 * unique constraint is backed by a range index, which `STARTS WITH` seeks
 * through. A graph written before spaces holds docs with no `space`,
 * which no search reads: wipe it and fill each index again.
 */
export async function provisionNeo4jSearch(
  executor: Neo4jExecutor,
): Promise<void> {
  for (const cypher of NEO4J_SEARCH_SCHEMA) await executor.run(cypher);
  await executor.run("CALL db.awaitIndexes(300)");
}

/**
 * Have Neo4j compile the statements a search asks, by asking each once
 * for no locator under `space`. Neo4j keeps a compiled plan for as long
 * as it runs, but compiling one took 0.4 to 2.6 s here, and every search
 * that comes while it compiles waits for it: the first reads after Neo4j
 * starts, or after a fill changes the graph's statistics much, can spend
 * their whole deadline on it. Asked for by the operator, after a fill and
 * after each Neo4j start, before readers come; it reads and writes
 * nothing. Optional: without it the first search compiles them.
 */
export async function warmNeo4jSearch(
  executor: Neo4jExecutor,
  space: string,
): Promise<void> {
  checkSpace(space, "warmNeo4jSearch");
  // The same parameters, of the same types, as a round asks with.
  await executor.run(SEARCH_CYPHER, {
    space,
    round: { byDir: {}, wide: [], terms: [], asks: [] },
    take: 1,
    page: 1,
    budget: 1,
    most: 1,
  });
  await executor.run(RANKED_CYPHER, {
    space,
    round: { asks: [] },
    take: 1,
    budget: 1,
    whole: RELEVANCE_WHOLE,
    most: RELEVANCE_WORDS,
  });
}

/**
 * Take one space out of the graph: its docs, words and folders, `batch`
 * nodes per statement. For an index retired, once nothing reads it.
 */
export async function dropNeo4jSpace(
  executor: Neo4jExecutor,
  space: string,
  batch: number,
): Promise<void> {
  checkSpace(space, "dropNeo4jSpace");
  if (!Number.isInteger(batch) || batch < 1) {
    throw new Error(`dropNeo4jSpace: batch must be a whole number above 0`);
  }
  for (const label of ["Doc", "Word", "Folder"]) {
    for (;;) {
      const [row] = await executor.run(
        `MATCH (n:${label}) WHERE n.space = $space WITH n LIMIT $batch DETACH DELETE n RETURN count(*) AS n`,
        { space, batch },
      );
      if (Number(row?.n ?? 0) === 0) break;
    }
  }
}

function checkSpace(space: unknown, who: string): asserts space is string {
  if (typeof space !== "string" || space.length === 0) {
    throw new Error(`${who}: space is required, a non-empty string`);
  }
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

/** The text up to and with its last "/", or "" when it holds none. */
function directory(uri: string): string {
  return uri.slice(0, uri.lastIndexOf("/") + 1);
}

/** One record as the graph is told it: new words, or none (take it out). */
interface Row {
  uri: string;
  key: string;
  /** `orderKey` of its directory: what a batch's shared read sorts by. */
  dir: string;
  words: string[] | null;
  /** Its time, or null for none (and the property is taken out). */
  time: number | null;
  folders: string[];
}

const RECEIVE_CYPHER = `
UNWIND $rows AS row
CALL (row) {
  MATCH (:Doc {space: $space, uri: row.uri})-[s:SAYS]->(w:Word)
  WHERE row.words IS NULL OR NOT w.w IN row.words
  DELETE s
}
CALL (row) {
  WITH row WHERE row.words IS NULL
  MATCH (d:Doc {space: $space, uri: row.uri})
  DETACH DELETE d
}
CALL (row) {
  WITH row WHERE row.words IS NOT NULL
  OPTIONAL MATCH (had:Doc {space: $space, uri: row.uri})
  WITH row, had IS NULL AS fresh
  MERGE (d:Doc {space: $space, uri: row.uri})
  SET d.key = row.key, d.dir = row.dir, d.words = row.words, d.time = row.time
  WITH row, d, fresh
  CALL (row, d, fresh) {
    WITH row, d WHERE fresh AND size(row.folders) > 0
    CALL (row) {
      UNWIND row.folders AS path
      MERGE (:Folder {space: $space, path: path})
    }
    CALL (row) {
      UNWIND range(1, size(row.folders) - 1) AS i
      MATCH (up:Folder {space: $space, path: row.folders[i - 1]})
      MATCH (down:Folder {space: $space, path: row.folders[i]})
      MERGE (up)-[:HOLDS]->(down)
    }
    MATCH (parent:Folder {space: $space, path: row.folders[size(row.folders) - 1]})
    CREATE (parent)-[:HOLDS]->(d)
  }
  CALL (row, d) {
    UNWIND row.words AS word
    MERGE (w:Word {space: $space, w: word})
    MERGE (d)-[:SAYS]->(w)
  }
}`;

/**
 * One round for a batch of searches. Per locator (`ask`): the rarest term
 * and its edge count, then one of four ways (see the module comment). A
 * walk that passes `$budget` docs (`page` times 2 to the round) without
 * filling `$take` says how far it got (`scanned`, `last`), and the
 * locator says how many docs it has walked so far (`ask.walked`).
 *
 * A way not taken must cost nothing, and a `WHERE mode = …` in front of a
 * subquery does not see to it: the planner puts that filter after the
 * index seek, so every way would read its range. So the way chosen is
 * written into each seek's own bounds instead: a walk not taken seeks the
 * empty range `[from, from)`. For the same reason the docs reached from
 * the words carry no label: with one, the planner seeks the whole range on
 * `Doc.key` too and joins the two. Only a doc says a word, so nothing else
 * is reached.
 *
 * Each term's edge count is read once per round (`$round.terms`, every term of
 * the batch once), not once per locator: an omnibar asks the same words
 * under every root, and a one-letter term starts hundreds of words.
 *
 * Which way is cheaper for a locator whose walk gave way depends on the
 * word's edges and on how many locators share them: a read of the edges
 * is paid once for every locator that goes from that word this round, so
 * each pays its `share` (the edges over their number). Only a locator of
 * one folder shares: one that spans folders (a glob) checks every doc the
 * word reaches, and pays for all of them. A word of at most `$most` edges
 * is read from its words at once, as before. Past that, the docs left in
 * its range are counted, at most `$most`: when they are fewer than the
 * share, the rest
 * of the range is walked (`rest`), and otherwise it goes from the words.
 * A range longer than that walks twice as many docs each round, until the
 * docs walked and to walk reach the share. So a small folder that lacks
 * a word dense elsewhere (the shared folder of the omnibar measure, with
 * no date in it, and `2026`) walks the 46 docs it has left, where it read
 * every edge of the word.
 *
 * So are the edges themselves. Every locator going from the words this
 * round is grouped by the term it starts from, and each such term's edges
 * are read once for its group (`byWords`). Each doc reached is handed to
 * the locators that can hold it: those whose template names the docs of
 * one folder are found by the doc's `dir` in `$round.byDir`, the others
 * (`$round.wide`: globs, holes that span folders) are each asked. Before, a
 * word rare under one folder and dense elsewhere was read whole once per
 * locator whose folder lacked it: 2,184,204 db hits for 50 locators on
 * the omnibar measure's typical org.
 *
 * The docs of a shared read are handed out, and the matches of each
 * locator collected, before they are sorted: sorted first, the planner
 * read every doc's key, words and URI to sort all 40,047 docs that say
 * `quorvex` (201,267 db hits for one locator, where 80,879 had done).
 *
 * Every walk orders by `space` and then `key`, the order of the index it
 * seeks: ordered by `key` alone, the planner did not see that the index
 * hands docs back in that order, and read the whole range to sort it
 * (2,001 db hits for a page of the tenant's notes, where it took 17).
 *
 * The seeks say `USING INDEX SEEK`, not `USING INDEX`: for a batch of one
 * the planner met the plain hint with a scan of every word (15,400 db hits
 * where the seek took 185).
 *
 * The round's lists travel inside one map, `$round`, never as parameters
 * of their own. Neo4j caches a plan per statement and per size class of
 * each list parameter (1, 2 to 10, 11 to 100, …), and compiling this
 * statement takes 0.4 to 2.6 s: with `$asks` and `$terms` on their own,
 * every new pair of sizes (a first batch of 20 roots, a first search of
 * two words) compiled again, inside the read's deadline. Measured by a
 * replay of the arena's 5× load, each read refused after the first second
 * was the first of a new size (a first search of two words, a first batch
 * of 20 roots), its statements waiting 1 to 2 s together; none was left
 * once the lists moved into the map. A map is not sized, so one plan
 * serves every batch; the seek hints above keep it the same plan whatever
 * size it was compiled for.
 */
const SEARCH_CYPHER = `
UNWIND $round.terms AS t
CALL (t) {
  MATCH (w:Word) USING INDEX SEEK w:Word(space, w)
  WHERE w.space = $space AND w.w STARTS WITH t
  RETURN sum(COUNT { (w)<-[:SAYS]-() }) AS df
}
WITH collect({ t: t, df: df }) AS counts
UNWIND $round.asks AS ask
CALL (ask, counts) {
  UNWIND counts AS c
  WITH c WHERE c.t IN ask.terms
  WITH c.t AS t, c.df AS df ORDER BY df ASC LIMIT 1
  RETURN t AS rarest, df AS rare
}
CALL (ask, rare) {
  WITH CASE WHEN ask.walked > 0 AND NOT ask.long AND rare > $most
    THEN ask.to ELSE ask.from END AS countTo
  MATCH (d:Doc) USING INDEX SEEK d:Doc(space, key)
  WHERE d.space = $space AND d.key >= ask.from AND d.key < countTo
  WITH d LIMIT $most
  RETURN count(d) AS left
}
ORDER BY ask.i
WITH collect({ ask: ask, rarest: rarest, rare: rare, left: left }) AS pre
WITH [p IN pre | p {
  .*,
  share: CASE WHEN p.ask.flat
    THEN p.rare / (1 + size([q IN pre WHERE q.ask.i <> p.ask.i
      AND q.ask.flat AND q.ask.walked > 0 AND q.rarest = p.rarest]))
    ELSE p.rare END
}] AS pre
WITH [p IN pre | p {
  .*,
  mode: CASE
    WHEN p.rare = 0 THEN 'none'
    WHEN p.rare <= $page THEN 'words'
    WHEN p.ask.walked > 0 AND p.rare <= $most THEN 'words'
    WHEN p.ask.walked > 0 AND NOT p.ask.long AND p.left < $most THEN
      CASE WHEN p.left < p.share THEN 'rest' ELSE 'words' END
    WHEN p.ask.walked > 0 AND p.ask.walked + $budget >= p.share THEN 'words'
    ELSE 'walk' END
}] AS pre
WITH [p IN pre | p {
  .*, start: CASE p.mode WHEN 'words' THEN p.rarest END
}] AS plans
CALL (plans) {
  UNWIND plans AS p
  WITH DISTINCT p.start AS start WHERE start IS NOT NULL
  MATCH (w:Word) USING INDEX SEEK w:Word(space, w)
  WHERE w.space = $space AND w.w STARTS WITH start
  MATCH (w)<-[:SAYS]-(d)
  WITH DISTINCT start, d
  WITH start, d,
    [i IN coalesce($round.byDir[d.dir], []) + $round.wide WHERE plans[i].start = start]
    AS mine
  WHERE size(mine) > 0
  UNWIND mine AS i
  WITH i, plans[i].ask AS ask, d
  WHERE d.key >= ask.from AND d.key < ask.to
    AND all(t IN ask.terms WHERE any(v IN d.words WHERE v STARTS WITH t))
  WITH i, collect([d.key, d.uri]) AS found
  UNWIND found AS f
  WITH i, f ORDER BY f[0]
  WITH i, collect(f[1])[0..$take] AS uris
  RETURN collect([i, uris]) AS byWords
}
UNWIND plans AS p
WITH p.ask AS ask, p.mode AS mode, p.left AS left, byWords,
  CASE p.mode WHEN 'walk' THEN p.ask.to ELSE p.ask.from END AS walkTo,
  CASE p.mode WHEN 'rest' THEN p.ask.to ELSE p.ask.from END AS restTo
CALL (ask, restTo) {
  MATCH (d:Doc) USING INDEX SEEK d:Doc(space, key)
  WHERE d.space = $space AND d.key >= ask.from AND d.key < restTo
  WITH d ORDER BY d.space ASC, d.key ASC
  WITH d WHERE all(t IN ask.terms WHERE any(v IN d.words WHERE v STARTS WITH t))
  WITH d LIMIT $take
  RETURN collect(d.uri) AS byRest
}
CALL (ask, walkTo) {
  MATCH (d:Doc) USING INDEX SEEK d:Doc(space, key)
  WHERE d.space = $space AND d.key >= ask.from AND d.key < walkTo
  WITH d ORDER BY d.space ASC, d.key ASC LIMIT $budget
  WITH d WHERE all(t IN ask.terms WHERE any(v IN d.words WHERE v STARTS WITH t))
  WITH d LIMIT $take
  RETURN collect(d.uri) AS byWalk
}
WITH ask, mode, left, byWords, byRest + byWalk AS byWalk,
  CASE WHEN size(byWalk) < $take THEN walkTo ELSE ask.from END AS scanTo
CALL (ask, scanTo) {
  MATCH (d:Doc) USING INDEX SEEK d:Doc(space, key)
  WHERE d.space = $space AND d.key >= ask.from AND d.key < scanTo
  WITH d ORDER BY d.space ASC, d.key ASC LIMIT $budget
  RETURN count(d) AS scanned, max(d.key) AS last
}
RETURN ask.i AS i, mode, left,
  coalesce(head([x IN byWords WHERE x[0] = ask.i | x[1]]), []) + byWalk AS hits,
  scanned, last`;

/**
 * After a walk gave way, the most docs left in a locator's range that are
 * counted, and walked rather than read from the words, in `page`s.
 */
const REST = 16;

/** A walk's budget doubles each round, up to `page` times 2 to this. */
const WALK_DOUBLINGS = 6;

/**
 * One round of ranked searches. Per locator, the candidates (from the
 * rarest word, or a walk of the range when that word has more than
 * `$budget` edges), each scored, the next `$take` after the cursor
 * (`ask.after`, `ask.afterKey`) in the order asked. A locator with no
 * candidate after its cursor gives no row.
 */
const RANKED_CYPHER = `
UNWIND $round.asks AS ask
CALL (ask) {
  UNWIND ask.terms AS t
  CALL (t) {
    MATCH (w:Word) WHERE w.space = $space AND w.w STARTS WITH t
    RETURN sum(COUNT { (w)<-[:SAYS]-() }) AS df
  }
  WITH t, df ORDER BY df ASC LIMIT 1
  RETURN t AS rarest, df AS rare
}
WITH ask, rare,
  CASE WHEN rare > 0 AND rare <= $budget THEN rarest END AS start,
  CASE WHEN rare > $budget THEN ask.to ELSE ask.from END AS walkTo
CALL (ask, start) {
  MATCH (w:Word) USING INDEX w:Word(space, w)
  WHERE w.space = $space AND w.w STARTS WITH start
  MATCH (w)<-[:SAYS]-(d)
  WITH DISTINCT d
  WHERE d.key >= ask.from AND d.key < ask.to
  RETURN collect(d) AS byWords
}
CALL (ask, walkTo) {
  MATCH (d:Doc) USING INDEX d:Doc(space, key)
  WHERE d.space = $space AND d.key >= ask.from AND d.key < walkTo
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
  /** Docs its walks have passed so far without filling the page. */
  walked: number;
  /** True once its range was counted at `REST` pages or more: not again. */
  long: boolean;
  /**
   * `orderKey` of the one folder every URI in scope is directly in, when
   * the locator is a template that names one folder's docs; null: any.
   */
  dir: string | null;
  /** Matches in scope so far, in order; at most `need`. */
  kept: string[];
  need: number;
  done: boolean;
  /** The slot of the read it answers. */
  slot: number;
}

/** A template's literal text and simple holes, with no "/" after its prefix. */
const ONE_FOLDER = /^(?:[^/{}]|\{[A-Za-z0-9_]+\})*$/;

/**
 * The folder a search's URIs are all directly in: a template whose text
 * after its literal prefix has no "/" and only `{var}` holes, which match
 * no "/". Null for any other locator.
 */
function oneFolder(asked: SearchLocator): string | null {
  if (asked.plan === null) return null;
  const mark = asked.locator.indexOf("?");
  const path = mark < 0 ? asked.locator : asked.locator.slice(0, mark);
  if (!path.startsWith(asked.lower)) return null;
  if (asked.plan.tail.some((piece) => piece.kind === "hole" && piece.many)) {
    return null;
  }
  if (!ONE_FOLDER.test(path.slice(asked.lower.length))) return null;
  return orderKey(directory(asked.lower));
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
    walked: 0,
    long: false,
    dir: oneFolder(asked),
    kept: [],
    need: asked.limit === undefined ? Infinity : asked.limit + 1,
    done: from >= to,
    slot,
  };
}

/** What `neo4jSearch` keeps for `backfillNeo4j`. */
interface Inner {
  executor: Neo4jExecutor;
  space: string;
  covers: (uri: string) => boolean;
  rowOf(uri: string, payload: unknown): Row;
  /** Write rows to the graph; throws when it does not take them. */
  write(rows: Row[]): Promise<void>;
}
const inners = new WeakMap<ProtocolInterfaceNode, Inner>();

/** A search node over a Neo4j graph. See the module comment. */
export function neo4jSearch(
  options: Neo4jSearchOptions,
): ProtocolInterfaceNode {
  const { executor, store, space, covers } = options;
  if (!executor || typeof executor.run !== "function") {
    throw new Error("neo4jSearch: executor is required");
  }
  checkSpace(space, "neo4jSearch");
  if (typeof covers !== "function") {
    throw new Error(
      "neo4jSearch: covers is required, the URIs this index holds (() => true for all)",
    );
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
              space,
              round: {
                asks: live.map((p, i) => ({
                  i,
                  terms: p.asked.search.terms,
                  from: p.from,
                  to: p.to,
                  order: p.asked.order,
                  after: p.after,
                  afterKey: p.afterKey,
                })),
              },
              take: Number.isFinite(take) ? take : 2 ** 31 - 1,
              budget: page,
              whole: RELEVANCE_WHOLE,
              most: RELEVANCE_WORDS,
            }, { signal }),
        );
      } catch (e) {
        // One statement asked for them all, and Neo4j does not say whose
        // part failed: each goes on alone, refused only where it fails.
        if (live.length > 1) {
          for (const p of live) await rank([p], slots);
          return;
        }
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
   * Run every pending search to its page, one statement per round for all
   * of them. A statement that fails is asked again for each search alone,
   * so the failure refuses only the searches whose own statement fails; a
   * row missing from its answer refuses that slot alone.
   */
  async function find(all: Pending[], slots: Slots): Promise<void> {
    for (let round = 0;; round++) {
      const live = all.filter((p) => !p.done);
      if (live.length === 0) return;
      // Docs a walk passes this round: twice as many as the round before.
      const budget = page * 2 ** Math.min(round, WALK_DOUBLINGS);
      const take = Math.min(
        page,
        Math.max(...live.map((p) => p.need - p.kept.length)),
      );
      // The folder each locator's docs are in, when it names one folder:
      // a doc read from the words is handed only to the locators of its
      // own folder, and to those that name no one folder.
      const byDir: Record<string, number[]> = {};
      const wide: number[] = [];
      live.forEach((p, i) => {
        if (p.dir === null) wide.push(i);
        else (byDir[p.dir] ??= []).push(i);
      });
      let rows: Record<string, unknown>[];
      try {
        rows = await slots.wait(
          "Neo4j",
          (signal) =>
            executor.run(SEARCH_CYPHER, {
              space,
              round: {
                byDir,
                wide,
                terms: [
                  ...new Set(live.flatMap((p) => p.asked.search.terms)),
                ],
                asks: live.map((p, i) => ({
                  i,
                  terms: p.asked.search.terms,
                  from: p.from,
                  to: p.to,
                  walked: p.walked,
                  long: p.long,
                  flat: p.dir !== null,
                })),
              },
              take,
              page,
              budget,
              most: REST * page,
            }, { signal }),
        );
      } catch (e) {
        // The shared read of a word, and every locator's way, are one
        // statement, and Neo4j does not say whose part failed: each goes
        // on alone, refused only where its own statement fails.
        if (live.length > 1) {
          for (const p of live) await find([p], slots);
          return;
        }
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
        if (Number(row.left) >= REST * page) p.long = true;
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
        } else if (row.mode === "words" || row.mode === "rest") p.done = true;
        else if (Number(row.scanned) < budget) p.done = true;
        else {
          p.from = after(row.last as string);
          p.walked += Number(row.scanned);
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
      dir: orderKey(directory(uri)),
      words: said.length === 0 ? null : said,
      time,
      folders: foldersOf(uri),
    };
  }

  async function write(rows: Row[]): Promise<void> {
    await executor.run(RECEIVE_CYPHER, { space, rows });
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
        // Not this index's: nothing to write, nothing it held to take out.
        if (!covers(uri)) {
          last.delete(uri);
          results.push({ accepted: true });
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
        await write([...last.values()]);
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

    // A stalled graph holds a status no longer than it holds a read: past
    // the deadline the probe is aborted and the node is said unhealthy.
    async status() {
      try {
        const probe = await within(
          deadlineMs,
          (signal) => executor.run("RETURN 1 AS up", {}, { signal }),
        );
        if (probe.late) {
          return {
            status: "unhealthy" as const,
            message:
              `Neo4j did not answer within the deadline of ${deadlineMs} ms`,
          };
        }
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
  inners.set(node, { executor, space, covers, rowOf, write });
  return node;
}

export interface BackfillNeo4jRun {
  /** The literal prefix to replay, listed as `<prefix><glob>`. */
  prefix: string;
  /**
   * Below `prefix`, the URIs to list: a glob of `src/url.ts`. Absent: `**`,
   * every URI under it. The graph is brought in step over each stretch
   * listed, docs the listing leaves out taken out with the rest, so a glob
   * must match every URI the index covers under `prefix`: the reach of its
   * declaration (`coversReach`) does.
   */
  glob?: string;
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
 * It lists `<prefix><glob>` from the store a page at a time, in code-point
 * order (the order a store's listing and cursor use), and reads what the
 * node's space of the graph holds over the same stretch of URIs. Then it
 * writes what changed, as a live write would: a record the index covers
 * whose words or time differ from what the graph holds, and the docs the
 * graph holds that the store did not list, or that hold no words now. A
 * record the index does not cover, or that says no words and was not
 * held, sends nothing. `node` must come from `neo4jSearch`.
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
  const glob = run.glob ?? "**";
  if (typeof glob !== "string" || glob === "" || /[?#]/.test(glob)) {
    throw new Error(`backfillNeo4j: glob must be a glob below the prefix`);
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
    const listing = `${head}${glob}?${params}`;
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
    const held = new Map<string, string>();
    for (
      const row of await inner.executor.run(
        "MATCH (d:Doc) USING INDEX SEEK d:Doc(space, key) WHERE d.space = $space AND d.key >= $from AND d.key < $to RETURN d.uri AS uri, d.words AS words, d.time AS time",
        { space: inner.space, from, to },
      )
    ) {
      held.set(row.uri as string, said(row.words, row.time));
    }
    const changes: Row[] = [];
    const listed = new Set<string>();
    for (const [uri, payload] of rows) {
      listed.add(uri);
      const had = held.get(uri);
      if (!inner.covers(uri)) {
        if (had !== undefined) {
          changes.push(inner.rowOf(uri, null));
          removed++;
        }
        continue;
      }
      const row = inner.rowOf(uri, payload);
      if (row.words === null && had === undefined) continue;
      if (had === said(row.words, row.time)) continue;
      changes.push(row);
    }
    for (const uri of held.keys()) {
      if (listed.has(uri)) continue;
      changes.push(inner.rowOf(uri, null));
      removed++;
    }
    if (changes.length > 0) {
      try {
        await inner.write(changes);
      } catch (e) {
        throw new Error(
          `backfillNeo4j: the graph did not take the page: ${
            (e as Error).message
          }`,
        );
      }
    }
    records += rows.length;
    if (rows.length > 0) mark = rows[rows.length - 1][0];
    if (done) return { mark: null, records, removed };
  }
}

/** What a doc says, as one string to compare: its words and its time. */
function said(words: unknown, time: unknown): string {
  return JSON.stringify([words ?? null, time ?? null]);
}
