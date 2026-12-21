/**
 * @module
 * Searches answered with SQLite's own full-text index, FTS5, which D1 and
 * Durable Object SQLite carry. It is a node in front of the node that keeps
 * the records:
 *
 *     provisionFtsSearch(executor, "notes_search", { prefixes: [1, 2, 3], times: false });
 *     const node = ftsSearch(inner, {
 *       executor,
 *       textOf: jsonText,
 *       timeOf: null,
 *       scope: ["mutable://app/orgs/"],
 *       table: "notes_search",
 *       receive: "index",
 *       deadlineMs: 2_000,
 *       batch: 40,
 *       cost: null,
 *     });
 *     await node.read(["mutable://app/orgs/acme/{account}/notes/{id}?search=dent&limit=20"]);
 *
 * `receive` passes everything to the node behind. With `receive:
 * "index"` it then indexes what the node behind accepted under `scope`;
 * with `receive: "pass"` it writes nothing, and the index is kept
 * elsewhere: by `indexed(store)` in the store's own transaction
 * (`./indexed.ts`), or by a follower through another node. The choice is
 * required. The text comes from `textOf`, the protocol's word on what a
 * record says; nothing here reads a payload any other way. A record whose
 * text is null, or holds no words, is taken out of the index, and so is a
 * deleted one (`[uri, null]`). `read` answers search locators and passes
 * every other locator through.
 *
 * FTS5 only finds candidates. Every candidate is checked against
 * `matchesWords` before it is answered, so the answer is what `text.ts`
 * says, wherever FTS5 would have read the text differently.
 *
 * ## What is kept
 *
 * Two tables, named from `table`:
 *
 *   - `{table}_docs (id, uri UNIQUE, words)`: one row per indexed record,
 *     with its words as `text.ts` reads them. The candidates are checked
 *     against these words, and the walk below goes through `uri` in order.
 *   - `{table}_fts`: a contentless FTS5 index of the same words, keyed by
 *     `id`. Contentless, because the words are already kept beside it;
 *     `contentless_delete=1`, so a rewrite can take out what a record said
 *     before; `detail=none`, because a search asks for words, never for
 *     where they stand.
 *
 * Beside its words, each record's FTS row holds a scope token for every
 * "/"-ended prefix of its URI from the scope's prefix down (`scopeToken`),
 * and a search asks for the token of its own literal prefix as well as for
 * its words. One index serves every account of a Durable Object; without
 * the token, a word rare in one account and common in the others had the
 * engine read every other account's candidates (7,138 rows for 5 matches
 * on a 16,000-record fixture; 10 with the token). The tokens live in the
 * one FTS row, so they add no rows written.
 *
 * The URI does not live in the FTS table as an `UNINDEXED` column. Nothing
 * can find a row of an FTS table by such a column without reading all of
 * them, so every rewrite and every delete read the whole index (10,000 rows
 * for 10,000 records, measured on Durable Object SQLite). The side table
 * costs one more row written per record and makes those lookups one row.
 *
 * ## Times
 *
 * An index made with `times: true` also keeps each record's time, the
 * protocol's `timeOf`, which `x-order=recent` orders by. It is kept in the
 * record's row of `{table}_docs`, in two more columns, and in one index
 * over them, `{table}_recent (scope, recency, uri)`:
 *
 *   - `scope`: the token of the scope entry the record is under (`base`);
 *   - `recency`: the time as sixteen hex digits that order as minus the
 *     time does, so that ascending is latest first; `z`, which comes after
 *     them all, for a record with no time (`recencyOf`).
 *
 * So the index, read forward under one scope entry, is that entry's
 * records in the order `recent` answers in: latest first, then those with
 * no time, ties by URI. A cursor is a place in it, found by one seek.
 *
 * The time is text, not a number, so that it is kept exactly whatever the
 * driver: a time is any finite number, and a driver that binds a whole
 * number as a 64-bit integer keeps 1e21 as another number altogether
 * (`@db/sqlite` does), where text is bound as it is everywhere.
 *
 * A column in the row, not a table of its own: the engine's side reads the
 * row of each candidate anyway, and has its time with it for no row more.
 * An index, not the column alone: without one, a page of `recent` means
 * reading every candidate (what `x-order=relevance` costs), where the walk
 * of the index stops at the page. Measured on Durable Object SQLite: one
 * more row written per new record (3 where it was 2, with the row and its
 * `uri` index); one more for a rewrite that moves the words and the time;
 * two for one that moves the time alone (the row, which was not written
 * before, and its entry in the index; the FTS row is left); none for a
 * rewrite that leaves the time or for a delete. A row walked through the
 * index counts as one row read, as a row walked by URI does.
 *
 * One entry per record, under the scope entry it is in, not one per
 * folder above it: a write costs one row whatever the depth. A search
 * that starts at a scope entry's own prefix walks only its records. One
 * that starts deeper walks the entry's records past those outside its
 * range, and still stops when the engine's side is done first. So give
 * `scope` as the prefixes searches start at
 * (`mutable://app/orgs/{org}/{account}/`), not one prefix above them all.
 *
 * `times` is asked of a new index only, as `prefixes` is. An index made
 * without it holds no time for any record: a node given a `timeOf` still
 * answers from it in URI order and by relevance, and refuses
 * `x-order=recent` rather than answer it in an order it cannot know. To
 * have `recent` from it, drop its tables, provision again with
 * `times: true` and fill it with `backfillFts`. An index that keeps times
 * refuses a node with no `timeOf`, which would write records with none.
 *
 * ## One transaction
 *
 * With `receive: "index"`, `receive` writes the index after the node
 * behind has kept the records, in a transaction of its own, and throws
 * when the index cannot follow. (`indexed(store)` is the other way: the
 * index is written inside the store's own transaction, and there is
 * nothing to wrap.)
 * The seam to SQLite runs a transaction around synchronous work only, and
 * the node behind answers `receive` with a promise, so this node cannot
 * hold one transaction across both. Whoever owns the database can: wrap
 * `receive` in one transaction that may await, and a failure of the index
 * takes back the records too. On a Durable Object that is
 * `ctx.storage.transaction(() => node.receive(outputs))`, which undoes the
 * `transactionSync` writes made inside it when it throws. (A node behind
 * that tells observers of a write as it makes it has told them already.)
 *
 * ## The engine and `text.ts`
 *
 * The words are folded by `text.ts` before FTS5 sees them, so its tokenizer
 * (`unicode61 remove_diacritics 2`) never decides case, accents or
 * compatibility forms: on its own it keeps `ﬁle`, `ｆｕｌｌ` and `x²` as they
 * are, where `text.ts` reads `file`, `full` and `x2`. What is left for the
 * tokenizer is to keep each folded word in one token:
 *
 *   - Every word is written with `WORD_MARK` in front, in the index and in
 *     the query alike. A word the engine sees no letter in is then still
 *     one token, not none: a query of no tokens finds nothing, which would
 *     lose records where it should find them.
 *   - `UNSEEN` are letters to `text.ts` that SQLite's Unicode tables take
 *     for marks; each is written as a character the engine keeps in a word.
 *     Checked over every code point, these are the only ones on SQLite 3.46
 *     and on Durable Object SQLite.
 *   - Should a newer `text.ts` see a letter the engine splits a word at,
 *     a query holding it is a phrase, which `detail=none` refuses with an
 *     error. A refusal, not a wrong answer.
 *
 * Whatever the engine does inside a token (fold a letter, drop one) it does
 * to the record and the query alike, letter by letter, so a word that
 * starts with a search word is still found; at worst something more is.
 *
 * ## Finding the page
 *
 * FTS5 is quick to say which few records hold a word, and slow to say it
 * of many in URI order: it hands candidates back in id order, so a page of
 * twenty in URI order means reading every candidate first. So there are
 * two ways to find a page:
 *
 *   - ask the engine for its candidates, each with its URI and words,
 *     then sort them here: about three rows per candidate, wherever in
 *     the index it is;
 *   - walk the range in URI order and check each record's words: one row
 *     per record walked, and it stops at `limit + 1` matches.
 *
 * Which is cheaper depends on how many records hold the words, which is
 * not known before asking: a rare word costs a handful of rows from the
 * engine and the whole range walking; a word most records hold, with
 * `limit=20`, the other way round. So both are asked for a little, then
 * twice as much, until one is done, and the cost stays within a small
 * factor of the cheaper. "A little" is what the page needs: the first
 * round asks the engine for `limit + 1` candidates and walks three times
 * as many records, so a keystroke that asks for five rows does not pay
 * for sixteen. (Asking the engine about each record walked
 * reads no fewer rows and costs far more time: each question decodes
 * the word's whole list again.)
 *
 * ## A batch of searches
 *
 * An omnibar asks one search per root it may read, every one with the
 * same words. A search word is a prefix, and FTS5 answers a prefix that no
 * prefix list holds (`FtsSchemaOptions.prefixes`) by merging the list of
 * every word it starts into one list in memory, whole, before it hands
 * back the first row: for a date held by 200,000 records, about 12 ms,
 * however small the scope token beside it. Asked once per locator, that
 * merge is paid once per locator.
 *
 * So a `read` resolves each distinct search word once for the whole batch.
 * A word of a length a prefix list holds is asked as a prefix, which the
 * engine reads from that one list as it goes. Any other is looked up in
 * the index's vocabulary (`{table}_vocab`, FTS5's `fts5vocab`): the words
 * the index holds that start with it, and the word itself. When there are
 * at most `EXPANSION` of them, each locator asks for those words by name
 * (`"w2026" OR "w20261"`), which the engine reads as it goes and stops at
 * the page; with more, or when their lists are so short that merging them
 * costs less than setting up the `OR`, it asks the prefix as before. Only a word of ASCII
 * letters and digits is looked up: the tokenizer keeps those as they are,
 * so the words looked up are the words a query would reach. A word that
 * starts no word the index holds answers every locator asking it with no
 * rows, and the engine is not asked.
 *
 * Every locator of the batch then goes the way above, each with its own
 * limit and cursor, and each round of the batch is one statement for the
 * engine's side of every locator still going and one for the walks: a
 * `UNION ALL` of one `SELECT` per locator, `batch` of them at most to a
 * statement. `batch` is the caller's, with no default, because the most
 * terms a compound `SELECT` may hold is the engine's own: 500 in SQLite
 * as it ships, 5 in a Durable Object. A statement over the cap is refused
 * whole, so a node whose `batch` its database does not take is refused at
 * mount (it asks once, with a compound of that many terms), and never
 * left to find out read by read.
 * The rows of every page are read from the node behind in one `read`.
 *
 * ## Ranked
 *
 * `x-order=relevance` is answered with the reference relevance of
 * `rank.ts`, computed here from the words each candidate's row keeps, not
 * with FTS5's `bm25()`, whose weights move with every write to the index.
 * Every candidate the engine hands back is read and scored, so a ranked
 * search costs what the engine's side costs above, all of it, whatever
 * the `limit`.
 *
 * `x-order=recent` is answered when the node has a `timeOf` and the index
 * keeps times (see "Times"), and refused otherwise. A page of it is found
 * both ways, a round at a time, as a page in URI order is: the engine's
 * candidates, each with its time, sorted here once the engine has handed
 * back all of them; and a walk of the time index, latest first, checking
 * each record's words, which stops at `limit + 1` matches. A word few
 * records hold is done by the engine in a handful of rows; a word most
 * hold, which is what one or two letters are, by the walk in about as many
 * rows as the page is long. The first round is what the page needs, as
 * in URI order: `limit + 1` candidates asked of the engine and three
 * times as many records walked. Without a `limit` every match is wanted,
 * and the engine is asked for all of them.
 *
 * ## Rows the node behind no longer holds
 *
 * Fed by a follower, the index takes a delete some time after the node
 * behind took it. A row the index names and the node behind no longer
 * holds is skipped, and the index is asked again after it, so the page
 * still holds `limit` rows when that many follow. A search for URIs reads
 * no rows, so it can still name such a URI until the index takes the
 * delete.
 *
 * ## Refusals
 *
 * A search the node could never answer (no words, an order it does not
 * declare, outside the scope) refuses the whole read. Any other failure
 * is refused in the search's own slot (`refusal.ts`): `engine` when FTS5
 * failed for it, `store` when the node behind failed to give its rows.
 * The batch's shared work keeps a failure to the searches it belongs to: a
 * word whose lookup fails refuses the searches that hold it; when a shared
 * statement fails, each search is asked again alone, since SQLite does not
 * say which part of one statement failed; when the one read of every
 * page's rows fails, each page's rows are read alone.
 *
 * ## The deadline
 *
 * A read takes at most `deadlineMs`, its statements and its rows read
 * together, as on the engines outside the process: at the deadline every
 * search already answered keeps its answer, and every other is refused in
 * its slot with `code: "deadline"`, waiting on `FTS5` or `the node behind`.
 *
 * The seam to SQLite (`SqliteExecutor.query`) is synchronous and takes no
 * signal, and neither the drivers here nor a Durable Object offer a
 * progress handler or an interrupt through it; while a statement runs, no
 * timer fires. So the deadline is kept between statements: before each
 * one the clock is read, and past the deadline no statement is started.
 * The read then overruns its deadline by the statement in flight at most,
 * and a round's statement can cost as much as the rounds before it (they
 * double). The read of the node behind is awaited, and is cut at the
 * deadline itself.
 *
 * ## What a read cost
 *
 * A batch shares its statements, so what one read cost cannot be worked
 * out from the executor's meter by anyone outside. The node counts its
 * own statements read by read and tells `cost` once per read: statements,
 * rounds, the rows they drained, read and wrote, the records the node
 * behind answered for the pages, and per search only what is exactly its
 * own (rows answered, the code it was refused with). See `./cost.ts`.
 */

import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
} from "@bandeira-tech/b3nd-core/types";
import { IDENTIFIER_PATTERN, isValidIdentifier } from "../identifiers.ts";
import type { SqliteExecutor } from "../sqlite/mod.ts";
import { upperBound } from "../template/template.ts";
import { scopeReach } from "./reach.ts";
import {
  checkCost,
  costOf,
  counted,
  emptyTally,
  type SearchCostSink,
  slotCost,
  type Tally,
  tell,
} from "./cost.ts";
import { answerEach, checkDeadline, type Slots } from "./deadline.ts";
import type { SearchRefusal } from "./refusal.ts";
import {
  answerPage,
  askedAfter,
  compareUris,
  isSearch,
  parseSearchLocator,
  type SearchLocator,
  type SearchOrder,
} from "./locator.ts";
import {
  compareRanked,
  rankedAfterCursor,
  refuseOrder,
  relevance,
  timeKey,
} from "./rank.ts";
import {
  matchesWords,
  MAX_WORD,
  SearchError,
  type TextOf,
  type TimeOf,
  words,
} from "./text.ts";

/** Written in front of every word, in the index and in each query. */
export const WORD_MARK = "w";

/**
 * Letters to `text.ts` that SQLite's Unicode tables take for marks: the
 * New Tai Lue vowel signs and two Vedic signs, which Unicode made letters
 * after those tables were cut. The engine would split a word at each of
 * them. Each is written as a character of the Private Use Area instead,
 * which the tokenizer always keeps inside a word and which `text.ts` never
 * keeps in one, so no word of a record can already hold it. (They are not
 * given as `tokenchars`: that puts them in the SQL text, which not every
 * driver passes on whole.)
 */
const UNSEEN = new Map(
  [
    0x19b0,
    0x19b1,
    0x19b2,
    0x19b3,
    0x19b4,
    0x19b5,
    0x19b6,
    0x19b7,
    0x19b8,
    0x19b9,
    0x19ba,
    0x19bb,
    0x19bc,
    0x19bd,
    0x19be,
    0x19bf,
    0x19c0,
    0x19c8,
    0x19c9,
    0x1cf2,
    0x1cf3,
  ].map((point, i) => [
    String.fromCodePoint(point),
    String.fromCodePoint(0xe000 + i),
  ]),
);

/** The tokenizer of the index. */
export const TOKENIZER = "unicode61 remove_diacritics 2";

/**
 * The candidates a search with no `limit` asks of the engine in its first
 * round; each round after asks twice as many as the one before. A search
 * with a `limit` starts from what its page needs instead (`firstRound`).
 */
const FIRST_ROUND = 16;

/**
 * The size of a search's first round: candidates asked of the engine, and
 * a third of the records walked. A page of `limit` rows needs `limit + 1`
 * matches (the one more says whether others follow), so that is what the
 * first round asks for: a search whose records mostly match is done in
 * it, having walked three times that many records, and one that matches
 * few is done when the engine runs out, as before. Asking for 16 whatever
 * the limit read 86 rows a place to answer 5 rows of a word most records
 * hold (measured in a Durable Object); sized from the limit, 36. A word
 * neither dense nor rare is not helped: there both sides double until the
 * engine runs out, and the sum does not depend on where they began.
 */
function firstRound(want: number): number {
  // Never more than the rounds grow to anyway: a `limit` of any size
  // starts here and doubles, and its number is never written into SQL.
  return Number.isFinite(want) ? Math.min(want, FIRST_ROUND_MOST) : FIRST_ROUND;
}

/**
 * The most a first round asks for, whatever the `limit`: a page larger
 * than this is filled by the rounds that follow, each twice the last.
 */
const FIRST_ROUND_MOST = 4096;

/** Records walked per candidate asked of the engine, in each round. */
const WALK_RATIO = 3;

/**
 * The most words a search word is asked as by name; one that starts more
 * is asked as a prefix. An `OR` of 33 words cost about 0.4 ms against an
 * index of 200,000 records, a prefix merged in memory 46 ms (`2026`).
 */
export const EXPANSION = 32;

/**
 * Records a prefix's lists may hold, per word it starts, and still be
 * merged rather than asked by name: an `OR` costs about 12 µs a word to
 * set up, a merge about 0.23 µs a record.
 */
const MERGE_PER_WORD = 64;

/**
 * The most locators one statement may ask about, whatever the engine: the
 * upper end of `FtsSearchOptions.batch`. Each takes one or two bound
 * values, under the 100 a statement may bind on D1 and Durable Objects.
 */
export const BATCH_STATEMENT = 40;

/**
 * True when the database compares text by code point, which the walk in
 * URI order needs. The same question `SqliteStore` asks.
 */
const CODE_POINT_ORDER_SQL =
  `SELECT (char(255) < char(256) AND char(65535) < char(65536)) AS n`;

interface Tables {
  docs: string;
  fts: string;
  layout: string;
  vocab: string;
  /** The index over the times, in an index that keeps them. */
  recent: string;
}

function tables(table: string): Tables {
  if (!isValidIdentifier(table)) {
    throw new Error(
      `ftsSearch: table must match ${IDENTIFIER_PATTERN.source}; got '${table}'`,
    );
  }
  return {
    docs: `${table}_docs`,
    fts: `${table}_fts`,
    layout: `${table}_layout`,
    vocab: `${table}_vocab`,
    recent: `${table}_recent`,
  };
}

/**
 * What an index's rows mean. Raised whenever what is written changes in a
 * way an older index cannot answer for (scope tokens, at 2): an index of
 * another layout is refused, not searched, because it would answer
 * "nothing found" for records it holds.
 */
export const FTS_LAYOUT = 2;

/**
 * The layout of an index that also keeps each record's time (`times:
 * true`): layout 2, and the time in every row of `{table}_docs`. A mark of
 * its own, so that code from before times were kept refuses to write to
 * such an index, where it would leave rows with no time.
 */
export const FTS_LAYOUT_TIMES = 3;

/** How the index's tables are made. */
export interface FtsSchemaOptions {
  /**
   * Lengths of search word, in letters, that the engine keeps a prefix
   * index for (FTS5's `prefix` option). Required: `[]` keeps none.
   *
   * A search word of one of these lengths is read from one list. Any other
   * is asked by the words it starts, by name, when it starts at most
   * `EXPANSION` of them (see "A batch of searches"), and otherwise by
   * merging the list of every word it starts, once per locator: one or two
   * letters start hundreds of words. On the omnibar fixture
   * (`tests/search-omnibar-measure.ts`), 50 locators of one letter took 35
   * to 63 ms p50 with none and 8 ms with `[1, 2, 3]`; the database holding
   * the index grew from 3.19 to 4.13 MB (its FTS5 data from 0.35 to 0.80
   * MB). Answers are the same with or without.
   *
   * Asked of a new index only: tables already there are left as they are.
   * To change it, drop the index's tables, provision again and fill it
   * with `backfillFts`.
   */
  prefixes: number[];
  /**
   * Whether the index keeps each record's time (the node's `timeOf`), which
   * `x-order=recent` orders by. Required: `false` keeps none, and `recent`
   * is then refused. `true` costs one more row written per new record,
   * and one or two per rewrite that moves the time (see "Times"), and the
   * node that writes the index must be given a `timeOf`.
   *
   * Asked of a new index only, as `prefixes` is.
   */
  times: boolean;
}

/** FTS5's `prefix` option: each word is indexed with `WORD_MARK` in front. */
function prefixOption(options: FtsSchemaOptions, who: string): string {
  const prefixes = options?.prefixes;
  if (
    !Array.isArray(prefixes) ||
    prefixes.some((k) => !Number.isInteger(k) || k < 1 || k > MAX_WORD)
  ) {
    throw new Error(
      `${who}: prefixes must be a list of word lengths from 1 to ${MAX_WORD} (or [] for none); got ${
        JSON.stringify(prefixes)
      }`,
    );
  }
  const sizes = [...new Set(prefixes)].sort((a, b) => a - b)
    .map((k) => k + WORD_MARK.length);
  return sizes.length === 0 ? "" : `, prefix='${sizes.join(" ")}'`;
}

/** Whether the index keeps times: `times`, which has no default. */
function timesOption(options: FtsSchemaOptions, who: string): boolean {
  const times = options?.times;
  if (typeof times !== "boolean") {
    throw new Error(
      `${who}: times must be true (the index keeps each record's time, for x-order=recent) or false; got ${
        JSON.stringify(times)
      }`,
    );
  }
  return times;
}

/**
 * The statements that make the index's tables, if they are not there: the
 * two tables and the vocabulary, and with `times` the index over the
 * times, last.
 */
export function ftsSearchSchema(
  table: string,
  options: FtsSchemaOptions,
): string[] {
  const t = tables(table);
  const prefix = prefixOption(options, "ftsSearchSchema");
  const times = timesOption(options, "ftsSearchSchema");
  return [
    `CREATE TABLE IF NOT EXISTS "${t.docs}" (id INTEGER PRIMARY KEY, uri TEXT NOT NULL UNIQUE, words TEXT NOT NULL${
      times ? ", scope TEXT NOT NULL, recency TEXT NOT NULL" : ""
    })`,
    `CREATE VIRTUAL TABLE IF NOT EXISTS "${t.fts}" USING fts5(words, content='', contentless_delete=1, detail=none${prefix}, tokenize='${TOKENIZER}')`,
    `CREATE VIRTUAL TABLE IF NOT EXISTS "${t.vocab}" USING fts5vocab("${t.fts}", 'row')`,
    ...(times
      ? [
        `CREATE INDEX IF NOT EXISTS "${t.recent}" ON "${t.docs}" (scope, recency, uri)`,
      ]
      : []),
  ];
}

/**
 * Make the index's tables. Asked for once, by whoever owns the database.
 * An index made by an older layout is left as it is, unmarked, so it is
 * refused until its tables are dropped and it is filled again by
 * `backfillFts`.
 *
 * An index already there is left as it was made, with times or without:
 * `times` does not change it (its rows hold no time to order by, or hold
 * one a node must go on keeping).
 */
export function provisionFtsSearch(
  executor: SqliteExecutor,
  table: string,
  options: FtsSchemaOptions,
): void {
  const t = tables(table);
  const schema = ftsSearchSchema(table, options);
  const times = timesOption(options, "provisionFtsSearch");
  const had = executor.query(
    `SELECT name FROM sqlite_master WHERE name IN (?, ?)`,
    [t.docs, t.layout],
  ).rows.map((row) => (row as { name: string }).name);
  const fresh = !had.includes(t.docs);
  const older = !fresh && !had.includes(t.layout);
  // The index over the times is made with the table it is over, never
  // added to one made without them.
  for (const sql of fresh || !times ? schema : schema.slice(0, -1)) {
    executor.query(sql);
  }
  if (older) return;
  executor.query(
    `CREATE TABLE IF NOT EXISTS "${t.layout}" (version INTEGER NOT NULL)`,
  );
  // A new index is marked as it was just made, whatever mark tables
  // dropped before it left behind.
  if (fresh) executor.query(`DELETE FROM "${t.layout}"`);
  const marked = executor.query(`SELECT version FROM "${t.layout}"`).rows;
  if (marked.length === 0) {
    executor.query(`INSERT INTO "${t.layout}" (version) VALUES (?)`, [
      fresh && times ? FTS_LAYOUT_TIMES : FTS_LAYOUT,
    ]);
  }
}

/**
 * Refuse an index whose rows mean something else than this code writes.
 * True when the index keeps each record's time (`FTS_LAYOUT_TIMES`).
 */
function checkLayout(
  executor: SqliteExecutor,
  t: Tables,
  who: string,
): boolean {
  let version: unknown;
  try {
    version = (executor.query(`SELECT version FROM "${t.layout}"`).rows[0] as
      | { version?: unknown }
      | undefined)?.version;
  } catch {
    version = undefined;
  }
  if (
    Number(version) !== FTS_LAYOUT && Number(version) !== FTS_LAYOUT_TIMES
  ) {
    throw new Error(
      `${who}: the index in "${t.docs}" has layout ${
        version ?? "none"
      }, this code reads layout ${FTS_LAYOUT} and, with times, ${FTS_LAYOUT_TIMES}; drop its tables, provision again and fill it with backfillFts`,
    );
  }
  return Number(version) === FTS_LAYOUT_TIMES;
}

/**
 * What a search word can be asked as: the lengths FTS5 keeps a prefix
 * list for (with the mark), read from how the table was made. Refuses an
 * index with no vocabulary table, which `provisionFtsSearch` adds to one
 * made before it was part of the schema.
 */
function readVocabulary(
  executor: SqliteExecutor,
  t: Tables,
  who: string,
): { prefixSizes: Set<number> } {
  const made = executor.query(
    `SELECT name, sql FROM sqlite_master WHERE name IN (?, ?)`,
    [t.fts, t.vocab],
  ).rows as { name: string; sql: string | null }[];
  if (!made.some((row) => row.name === t.vocab)) {
    throw new Error(
      `${who}: the index in "${t.docs}" has no vocabulary table "${t.vocab}"; provisionFtsSearch adds it to the tables already there`,
    );
  }
  const sql = made.find((row) => row.name === t.fts)?.sql ?? "";
  const listed = /prefix\s*=\s*'([0-9 ]*)'/i.exec(sql)?.[1] ?? "";
  return {
    prefixSizes: new Set(
      listed.split(" ").filter((k) => k !== "").map(Number),
    ),
  };
}

/** A word as the index holds it. */
export function indexed(word: string): string {
  let out = WORD_MARK;
  for (const point of word) out += UNSEEN.get(point) ?? point;
  return out;
}

/**
 * The MATCH expression of a search: each word as a quoted prefix, all of
 * them required. It is bound as a value, never spliced into SQL, and each
 * word is quoted, so nothing in it is read as FTS5 syntax.
 */
export function matchExpression(terms: string[]): string {
  return terms.map((term) => `"${indexed(term).replaceAll('"', '""')}"*`)
    .join(" AND ");
}

/** Written in front of every scope token; no indexed word starts with it. */
export const SCOPE_MARK = "s";

/**
 * The token that stands for a "/"-ended prefix of URIs. A hash, so that a
 * long prefix is one short token of letters and digits; two prefixes that
 * share one only widen the candidates, which the range check narrows again.
 */
export function scopeToken(prefix: string): string {
  // cyrb53: 53 bits, spread well enough that a clash is rare and harmless.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return SCOPE_MARK + (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** The text up to and with its last "/", or "" when it holds none. */
function directory(uri: string): string {
  return uri.slice(0, uri.lastIndexOf("/") + 1);
}

/**
 * One entry of `scope`: a URI prefix, or a template whose holes are whole
 * segments (`mutable://app/orgs/{org}/{account}/notes/`), which names one
 * prefix per value of its holes.
 */
interface Root {
  entry: string;
  /** The literal text before the first hole: where a listing starts. */
  head: string;
  /** The prefix of this root that `uri` is under, or null. */
  under(uri: string): string | null;
}

const HOLE = /^\{[A-Za-z_][A-Za-z0-9_]*\}$/;

function root(entry: string, who: string): Root {
  if (typeof entry !== "string") {
    throw new Error(`${who}: a scope entry must be a string`);
  }
  if (!entry.includes("{")) {
    return {
      entry,
      head: entry,
      under: (uri) => uri.startsWith(entry) ? entry : null,
    };
  }
  const segments = entry.split("/");
  let pattern = "^";
  segments.forEach((segment, i) => {
    if (i > 0) pattern += "/";
    if (HOLE.test(segment)) pattern += "[^/]+";
    else if (segment.includes("{") || segment.includes("}")) {
      throw new Error(
        `${who}: a hole in a scope template must be a whole segment, like {account}: ${entry}`,
      );
    } else pattern += segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  });
  const regex = new RegExp(pattern);
  return {
    entry,
    head: entry.slice(0, entry.indexOf("{")),
    under: (uri) => regex.exec(uri)?.[0] ?? null,
  };
}

/** The index itself: where it lives, what it holds. */
export interface FtsIndexOptions {
  /** The database the index lives in; it may be the one the records live in. */
  executor: SqliteExecutor;
  /** What a record says, as its protocol reads it. */
  textOf: TextOf;
  /**
   * A record's time, as its protocol reads it, which `x-order=recent`
   * orders by. Required: `null` is no time, and `recent` is refused. With
   * one, `recent` is answered from an index that keeps times
   * (`FtsSchemaOptions.times`) and refused from one that does not; an
   * index that keeps times refuses a node with none.
   */
  timeOf: TimeOf | null;
  /**
   * What the index covers: URI prefixes, or templates whose holes are whole
   * segments (`mutable://app/orgs/{org}/{account}/notes/`). Records under
   * them are indexed. A search is answered only when its literal prefix is
   * under one of them, and refused otherwise, since what is outside was
   * never indexed.
   */
  scope: string[];
  /** Name the index's tables start with (see `ftsSearchSchema`). */
  table: string;
}

export interface FtsSearchOptions extends FtsIndexOptions {
  /**
   * What `receive` does with the index. Required: there is no default.
   *
   *   - `"index"`: pass the outputs to the node behind, then index what it
   *     accepted, in a transaction of this node's own, after the store's
   *     (see "One transaction").
   *   - `"pass"`: pass them to the node behind and write nothing. The
   *     index is kept elsewhere: by `indexed(store)`, inside the store's
   *     own transaction (`./indexed.ts`), or by a follower through another
   *     node. A node that only reads the index says so.
   *
   * `backfillFts` does not read it.
   */
  receive: "index" | "pass";
  /**
   * The most milliseconds a read of `ftsSearch` may take, its statements
   * and its rows together. Required. Past it each search not yet answered
   * is refused in its slot (`code: "deadline"`, `waitingOn` FTS5 or the
   * node behind). A statement already running is not stopped (the seam is
   * synchronous); no statement starts after it. `backfillFts` does not
   * read it.
   */
  deadlineMs: number;
  /**
   * The most searches one statement asks about: a compound `SELECT` of one
   * term per search. Required, from 1 to `BATCH_STATEMENT` (40); there is
   * no default, because the cap is the engine's. SQLite as it ships takes
   * 500 terms, a Durable Object 5, and a statement over the cap is
   * refused whole. A read of more searches than this runs more statements
   * a round, never one the engine refuses. `ftsSearch` asks the database
   * once, at mount, for a compound of `batch` terms, and throws when it is
   * refused. `backfillFts` does not read it.
   */
  batch: number;
  /**
   * Told what each read of `ftsSearch` cost: its statements, the rows they
   * drained, read and wrote, the rows answered, by search where that is
   * exact (`./cost.ts`). Required: `null` tells nobody. It is called once
   * per read, after the answer is built, and cannot break the read.
   * `backfillFts` does not read it.
   */
  cost: SearchCostSink;
}

/** One change to the index: new words for a URI, or none. */
interface Change {
  uri: string;
  words: string[] | null;
  /** The record's time, in an index that keeps times; none without. */
  time?: number | null;
}

/** A record as the index holds it. */
interface Held {
  id: number;
  words: string;
  /** In an index that keeps times: the time, as `recencyOf` writes it. */
  recency?: string;
}

/** The `recency` of a record with no time: after every hex digit. */
const NO_TIME = "z";

const bits = new DataView(new ArrayBuffer(8));

/**
 * A time as the index keeps it: text that orders, code point by code
 * point, as the records do in `x-order=recent`. For a time, the 64 bits
 * of minus the time, turned so that they order as the numbers do (the
 * sign bit set for a number above zero, every bit inverted for one below)
 * and written as sixteen hex digits; for none, `NO_TIME`.
 */
export function recencyOf(time: number | null): string {
  if (time === null) return NO_TIME;
  // One zero: minus zero is zero, in the row and in a cursor alike.
  bits.setFloat64(0, time === 0 ? 0 : -time);
  let high = bits.getUint32(0);
  let low = bits.getUint32(4);
  if (high >= 0x80000000) {
    high = ~high >>> 0;
    low = ~low >>> 0;
  } else high = (high | 0x80000000) >>> 0;
  return high.toString(16).padStart(8, "0") + low.toString(16).padStart(8, "0");
}

/** The time `recencyOf` wrote: the key of a row in `x-order=recent`. */
export function timeOfRecency(recency: string): number | null {
  if (recency === NO_TIME) return null;
  let high = parseInt(recency.slice(0, 8), 16);
  let low = parseInt(recency.slice(8), 16);
  if (high >= 0x80000000) high = (high & 0x7fffffff) >>> 0;
  else {
    high = ~high >>> 0;
    low = ~low >>> 0;
  }
  bits.setUint32(0, high);
  bits.setUint32(4, low);
  const minus = bits.getFloat64(0);
  return minus === 0 ? 0 : -minus;
}

/**
 * The index's two tables, and the one way anything is written to them, so
 * that `receive`, `backfillFts` and `indexed` index a record alike. Not
 * part of the package's surface: `./indexed.ts` writes through it.
 */
export function openIndex(options: FtsIndexOptions, who: string) {
  const { executor, textOf, scope } = options;
  const timeOf = options.timeOf;
  if (!executor) throw new Error(`${who}: executor is required`);
  if (typeof textOf !== "function") {
    throw new Error(`${who}: textOf is required`);
  }
  if (timeOf !== null && typeof timeOf !== "function") {
    throw new Error(
      `${who}: timeOf is required: the protocol's time of a record, or null for none`,
    );
  }
  if (!Array.isArray(scope) || scope.length === 0) {
    throw new Error(`${who}: scope must name at least one URI prefix`);
  }
  const t = tables(options.table);
  const roots = scope.map((entry) => root(entry, who));
  // True when the index keeps times; then this node has a `timeOf`.
  const timed = checkLayout(executor, t, who);
  if (timed && timeOf === null) {
    throw new Error(
      `${who}: the index in "${t.docs}" keeps each record's time (it was made with times: true) and this node has no timeOf; it would index records with no time, and x-order=recent would answer them out of order`,
    );
  }
  /** What is read of a row to know what the index holds for it. */
  const held = timed ? "id, uri, words, recency" : "id, uri, words";

  /**
   * The prefix of the scope a URI is under, cut back to a "/": the
   * shallowest one, when it is under more than one. Null when it is under
   * none.
   */
  function base(uri: string): string | null {
    let out: string | null = null;
    for (const r of roots) {
      const prefix = r.under(uri);
      if (prefix === null) continue;
      const dir = directory(prefix);
      if (out === null || dir.length < out.length) out = dir;
    }
    return out;
  }

  /**
   * The scope tokens of a record: one for each "/"-ended prefix of its URI
   * from the scope's own prefix down, so a search can ask for the records
   * under its literal prefix only.
   */
  function scopeTokens(uri: string): string[] {
    const from = base(uri);
    if (from === null) return [];
    const out: string[] = [];
    let at = from.length > 0 ? from.length : uri.indexOf("/") + 1;
    while (at > 0) {
      out.push(scopeToken(uri.slice(0, at)));
      const next = uri.indexOf("/", at);
      if (next < 0) break;
      at = next + 1;
    }
    return out;
  }

  /** What the index should hold for a record, as `receive` reads it. */
  function changeFor(uri: string, payload: unknown): Change {
    const text = payload === null ? null : textOf(uri, payload);
    const said = text === null ? [] : words(text);
    if (said.length === 0) return { uri, words: null };
    if (!timed) return { uri, words: said };
    return { uri, words: said, time: timeKey(timeOf!, uri, payload) };
  }

  /**
   * Write changes in one transaction. A change that leaves a record's words
   * as they were writes nothing. `held` says what the index already holds
   * for some of the URIs (absent from it: ask; `null`: nothing). `within`
   * is a transaction already open, to write in: then none is opened here.
   */
  function apply(
    changes: Change[],
    known?: Map<string, Held | null>,
    within?: SqliteExecutor,
  ): void {
    const write = (tx: SqliteExecutor) => {
      for (const { uri, words: next, time } of changes) {
        const found = known?.has(uri)
          ? known.get(uri) ?? undefined
          : (tx.query(`SELECT ${held} FROM "${t.docs}" WHERE uri = ?`, [uri])
            .rows as unknown as Held[])[0];
        const joined = next === null ? null : next.join(" ");
        if (found === undefined && joined === null) continue;
        // The time, where the index keeps it, and whether it moved. The
        // column of the time is named in a statement only when it did:
        // naming it rewrites the row's entry in the time index, moved or
        // not.
        const at = timed && joined !== null ? recencyOf(time ?? null) : null;
        const moved = at !== null && found !== undefined &&
          found.recency !== at;
        if (found !== undefined && found.words === joined) {
          // The words stand, so the FTS row does. A time that moved is
          // written alone.
          if (moved) {
            tx.query(`UPDATE "${t.docs}" SET recency = ? WHERE id = ?`, [
              at,
              found.id,
            ]);
          }
          continue;
        }
        if (found !== undefined) {
          tx.query(`DELETE FROM "${t.fts}" WHERE rowid = ?`, [found.id]);
          if (joined === null) {
            tx.query(`DELETE FROM "${t.docs}" WHERE id = ?`, [found.id]);
          } else if (moved) {
            tx.query(
              `UPDATE "${t.docs}" SET words = ?, recency = ? WHERE id = ?`,
              [joined, at, found.id],
            );
          } else {
            tx.query(`UPDATE "${t.docs}" SET words = ? WHERE id = ?`, [
              joined,
              found.id,
            ]);
          }
        } else if (at !== null) {
          tx.query(
            `INSERT INTO "${t.docs}" (uri, words, scope, recency) VALUES (?, ?, ?, ?)`,
            [uri, joined, scopeToken(base(uri) ?? ""), at],
          );
        } else {
          tx.query(`INSERT INTO "${t.docs}" (uri, words) VALUES (?, ?)`, [
            uri,
            joined,
          ]);
        }
        if (next !== null) {
          // The id is taken from the row just written, so no driver has to
          // hand back what an INSERT made.
          tx.query(
            `INSERT INTO "${t.fts}" (rowid, words) SELECT id, ? FROM "${t.docs}" WHERE uri = ?`,
            [[...next.map(indexed), ...scopeTokens(uri)].join(" "), uri],
          );
        }
      }
    };
    if (within === undefined) executor.transaction(write);
    else write(within);
  }

  let codePointOrder: boolean | undefined;
  /**
   * True when the database compares text by code point, which every walk
   * of the index in URI order needs. Asked once; `tally` is the read that
   * asks, which the statement is counted to.
   */
  function ordersByCodePoint(tally?: Tally): boolean {
    if (codePointOrder === undefined) {
      try {
        const ask = () => executor.query(CODE_POINT_ORDER_SQL, []);
        const result = tally === undefined ? ask() : counted(tally, ask);
        const row = result.rows[0] as
          | { n?: unknown }
          | undefined;
        codePointOrder = Number(row?.n) === 1;
      } catch {
        codePointOrder = false;
      }
    }
    return codePointOrder;
  }

  return {
    executor,
    scope,
    roots,
    t,
    timed,
    held,
    covers: (uri: string) => base(uri) !== null,
    base,
    changeFor,
    apply,
    ordersByCodePoint,
  };
}

/** A word of the index, quoted for a MATCH expression. */
function quoted(token: string): string {
  return `"${token.replaceAll('"', '""')}"`;
}

/**
 * Indexed words the tokenizer keeps as they are: ASCII letters and digits
 * (folded to lower case by `text.ts`) behind the mark. Only these are
 * looked up in the vocabulary; see "A batch of searches".
 */
const PLAIN = /^[a-z0-9]+$/;

/** One statement's worth of a batch: a `SELECT` per locator. */
interface Part {
  sql: string;
  args: unknown[];
}

/** A hit of a search: its URI, and its key in a ranked order. */
interface Hit {
  uri: string;
  key: number | null;
}

/** What failed a search, kept to the searches it belongs to. */
class Failed {
  constructor(readonly error: unknown) {}
}

/** Thrown before a statement once the read's deadline has passed. */
class Overdue extends Error {}

/** A search the deadline left without an answer. */
const LATE = Symbol("late");

/**
 * One read's statements. Before each the clock is read, and past the
 * deadline `Overdue` is thrown instead; each one run is counted to the
 * read (`./cost.ts`).
 */
interface Asking {
  query(sql: string, args: unknown[]): Record<string, unknown>[];
  /** What the read has spent so far. */
  tally: Tally;
}

/** One search locator in URI order, as a batch answers it. */
interface Job {
  asked: SearchLocator;
  /** `limit + 1`, or every match. */
  want: number;
  /** The MATCH expression; null: a word starts nothing the index holds. */
  match: string | null;
  /** True when the range starts after the cursor, not at `lower`. */
  after: boolean;
  start: string;
  /** The engine's side: candidates in range, and the last id read. */
  candidates: string[];
  lastId: number;
  /** The walk's side: matches in URI order, and where the walk stands. */
  found: string[];
  from: string;
  strict: boolean;
  round: number;
  /** The answer, once there is one. */
  done: string[] | null;
}

/**
 * `batch` as given, once the database has taken a compound `SELECT` of
 * that many terms. Throws on a `batch` that is none, and on one the
 * database refuses: a batch over the engine's cap would have every read
 * of that many searches run a statement that fails.
 */
function checkBatch(executor: SqliteExecutor, batch: unknown): number {
  if (
    typeof batch !== "number" || !Number.isInteger(batch) || batch < 1 ||
    batch > BATCH_STATEMENT
  ) {
    throw new Error(
      `ftsSearch: batch is required: the most searches one statement asks about, a whole number from 1 to ${BATCH_STATEMENT}, within what the database takes as terms of a compound SELECT (a Durable Object: 5); got ${
        String(batch)
      }`,
    );
  }
  if (batch > 1) {
    try {
      executor.query(
        Array.from({ length: batch }, () => "SELECT 1 AS n").join(
          " UNION ALL ",
        ),
        [],
      );
    } catch (e) {
      throw new Error(
        `ftsSearch: batch is ${batch}, and this database refuses a compound SELECT of ${batch} terms (${
          e instanceof Error ? e.message : String(e)
        }); give the most it takes (a Durable Object: 5)`,
      );
    }
  }
  return batch;
}

/** Wrap a node so it also answers `?search=` locators from an FTS5 index. */
export function ftsSearch(
  inner: ProtocolInterfaceNode,
  options: FtsSearchOptions,
): ProtocolInterfaceNode {
  return gatedFtsSearch(inner, options, () => null);
}

/**
 * `ftsSearch`, for a node that also knows whether its index is whole: one
 * that composes the index with what fills it (`durableSearchNode`, whose
 * follower sweeps). `standing` is asked once per read that holds a search,
 * after every search is checked: the refusal it answers goes in every
 * search's slot and the index is not asked; null, and the searches are
 * answered. A search the node could never answer still refuses the whole
 * read first.
 */
export function gatedFtsSearch(
  inner: ProtocolInterfaceNode,
  options: FtsSearchOptions,
  standing: () => SearchRefusal | null,
): ProtocolInterfaceNode {
  const index = openIndex(options, "ftsSearch");
  const deadlineMs = checkDeadline(options.deadlineMs, "ftsSearch");
  const cost = checkCost(options.cost, "ftsSearch");
  if (options.receive !== "index" && options.receive !== "pass") {
    throw new Error(
      `ftsSearch: receive is required: "index" (this node indexes what the node behind accepted) or "pass" (the index is kept elsewhere); got ${
        String(options.receive)
      }`,
    );
  }
  const indexes = options.receive === "index";
  const { executor, scope, t, covers, changeFor, apply, ordersByCodePoint } =
    index;
  const { prefixSizes } = readVocabulary(executor, t, "ftsSearch");
  const batch = checkBatch(executor, options.batch);
  /** The ranked orders answered: `recent` from an index that keeps times. */
  const orders: SearchOrder[] = index.timed
    ? ["relevance", "recent"]
    : ["relevance"];

  /**
   * What each search word of a batch is asked as, looked up once for the
   * whole batch: a prefix, the words it starts by name, or null when it
   * starts no word the index holds. See "A batch of searches".
   */
  function resolve(
    terms: Iterable<string>,
    ask: Asking,
  ): Map<string, string | null | Failed> {
    const out = new Map<string, string | null | Failed>();
    for (const term of terms) {
      if (out.has(term)) continue;
      try {
        out.set(term, resolveOne(term, ask));
      } catch (e) {
        if (e instanceof Overdue) throw e;
        // A word whose lookup fails fails the searches that hold it.
        out.set(term, new Failed(e));
      }
    }
    return out;
  }

  /** What one search word is asked as; see `resolve`. */
  function resolveOne(term: string, ask: Asking): string | null {
    const token = indexed(term);
    const prefix = `${quoted(token)}*`;
    if (!PLAIN.test(token) || prefixSizes.has(token.length)) {
      return prefix;
    }
    // The words that start with it and are longer: the vocabulary is
    // read from just past the word itself, so a word held by many
    // records is not counted.
    const end = upperBound(token);
    const args: unknown[] = [`${token}\u0001`];
    let range = `term >= ?`;
    if (end !== null) {
      range += ` AND term < ?`;
      args.push(end);
    }
    args.push(EXPANSION);
    const rows = ask.query(
      `SELECT term, doc FROM "${t.vocab}" WHERE ${range} LIMIT ?`,
      args,
    ) as { term: unknown; doc: unknown }[];
    const longer = rows.map((row) => String(row.term));
    if (
      longer.length >= EXPANSION ||
      longer.some((word) => !PLAIN.test(word) || !word.startsWith(token))
    ) {
      return prefix;
    }
    if (longer.length > 0) {
      // A prefix whose lists are short is merged in less time than an
      // `OR` of its words takes to set up, once per locator. The word's
      // own list is not counted: it is read as far as it matters.
      const cheap = MERGE_PER_WORD * (longer.length + 1) -
        rows.reduce((sum, row) => sum + Number(row.doc), 0);
      if (cheap > 0) {
        const own = ask.query(
          `SELECT count(*) AS n FROM (SELECT rowid FROM "${t.fts}" WHERE "${t.fts}" MATCH ? LIMIT ?)`,
          [quoted(token), cheap],
        ) as { n: unknown }[];
        if (Number(own[0]?.n) < cheap) {
          return prefix;
        }
      }
    }
    if (longer.length === 0) {
      // Only the word itself can match: one row says whether any does.
      const held = ask.query(
        `SELECT rowid FROM "${t.fts}" WHERE "${t.fts}" MATCH ? LIMIT 1`,
        [quoted(token)],
      );
      return held.length === 0 ? null : quoted(token);
    }
    return `(${[token, ...longer].map(quoted).join(" OR ")})`;
  }

  /**
   * The MATCH expression of a search: its words as resolved, and the token
   * of its own prefix, cut back to a "/". Every record under that prefix
   * holds the token, since the prefix is under the scope (see `check`).
   * Null when a word starts nothing the index holds; what failed, when the
   * lookup of one of its words failed.
   */
  function matchOf(
    asked: SearchLocator,
    resolved: Map<string, string | null | Failed>,
  ): string | null | Failed {
    const parts: string[] = [];
    for (const term of asked.search.terms) {
      const part = resolved.get(term);
      if (part instanceof Failed) return part;
    }
    for (const term of asked.search.terms) {
      const part = resolved.get(term);
      if (part === null || part === undefined || part instanceof Failed) {
        return null;
      }
      parts.push(part);
    }
    const dir = directory(asked.lower);
    if (dir !== "") parts.push(quoted(scopeToken(dir)));
    return parts.join(" AND ");
  }

  /**
   * Run one `SELECT` per job, `batch` of them to a statement, and hand
   * back each job's rows. Each part selects its job's index first, as
   * `q`.
   */
  function union<R>(
    jobs: Job[],
    part: (job: Job, q: number) => Part,
    ask: Asking,
  ): Map<Job, R[]> {
    const out = new Map<Job, R[]>(jobs.map((job) => [job, []]));
    for (let at = 0; at < jobs.length; at += batch) {
      const chunk = jobs.slice(at, at + batch);
      const parts = chunk.map((job, q) => part(job, q));
      const rows = ask.query(
        parts.map((p) => `SELECT * FROM (${p.sql})`).join(" UNION ALL "),
        parts.flatMap((p) => p.args),
      ) as (R & { q: unknown })[];
      for (const row of rows) out.get(chunk[Number(row.q)])!.push(row);
    }
    return out;
  }

  /**
   * The URIs that match each search, in order, after its cursor: `limit +
   * 1` of them when there is a limit, so the page knows whether more
   * follow. Every search goes both ways a round at a time (see "Finding
   * the page"), and each round is one statement for the engine's side of
   * every search still going and one for their walks. Past the deadline,
   * the searches done keep their URIs and the others are `LATE`.
   */
  function findAll(
    asks: SearchLocator[],
    matches: (string | null)[],
    ask: Asking,
  ): (string[] | typeof LATE)[] {
    const jobs = asks.map((asked, i): Job => {
      const want = asked.limit === undefined ? Infinity : asked.limit + 1;
      const after = asked.cursor !== undefined &&
        compareUris(asked.cursor, asked.lower) >= 0;
      const start = after ? asked.cursor! : asked.lower;
      return {
        asked,
        want,
        match: matches[i],
        after,
        start,
        candidates: [],
        lastId: 0,
        found: [],
        from: start,
        strict: after,
        round: firstRound(want),
        done: matches[i] === null ? [] : null,
      };
    });
    const inRange = (job: Job, uri: string) =>
      (job.after
        ? compareUris(uri, job.start) > 0
        : compareUris(uri, job.start) >= 0) &&
      (job.asked.upper === null || compareUris(uri, job.asked.upper) < 0);
    const keep = (job: Job, uri: string, stored: string) =>
      job.asked.inScope(uri) &&
      matchesWords(stored.split(" "), job.asked.search);

    try {
      for (;;) {
        let live = jobs.filter((job) => job.done === null);
        if (live.length === 0) break;
        ask.tally.rounds++;

        // The engine's side: candidates in id order, each with its URI and
        // words, all of them once the engine runs out.
        const offered = union<{ id: number; uri: string; words: string }>(
          live,
          (job, q) => ({
            sql:
              `SELECT ${q} AS q, "${t.fts}".rowid AS id, d.uri AS uri, d.words AS words FROM "${t.fts}" JOIN "${t.docs}" d ON d.id = "${t.fts}".rowid WHERE "${t.fts}" MATCH ? AND "${t.fts}".rowid > ${job.lastId} ORDER BY "${t.fts}".rowid LIMIT ${job.round}`,
            args: [job.match],
          }),
          ask,
        );
        for (const job of live) {
          const rows = offered.get(job)!;
          for (const { uri, words: stored } of rows) {
            if (inRange(job, uri) && keep(job, uri, stored)) {
              job.candidates.push(uri);
            }
          }
          if (rows.length < job.round) {
            job.candidates.sort(compareUris);
            job.done = Number.isFinite(job.want)
              ? job.candidates.slice(0, job.want)
              : job.candidates;
          } else {
            for (const row of rows) {
              job.lastId = Math.max(job.lastId, Math.trunc(Number(row.id)));
            }
          }
        }

        // The walk's side: the range in URI order, every record's words
        // read. A record walked costs one row. A candidate costs about
        // three: its row in the engine, its row here, and the engine reads
        // again every candidate it handed back before, on its way past
        // them. So the walk takes three times as many, and both sides spend
        // alike.
        live = live.filter((job) => job.done === null);
        if (live.length === 0) break;
        const walked = union<{ uri: string; words: string }>(live, (job, q) => {
          const args: unknown[] = [job.from];
          let range = `uri ${job.strict ? ">" : ">="} ?`;
          if (job.asked.upper !== null) {
            range += ` AND uri < ?`;
            args.push(job.asked.upper);
          }
          return {
            sql:
              `SELECT ${q} AS q, uri, words FROM "${t.docs}" WHERE ${range} ORDER BY uri LIMIT ${
                WALK_RATIO * job.round
              }`,
            args,
          };
        }, ask);
        for (const job of live) {
          const rows = walked.get(job)!.sort((a, b) =>
            compareUris(a.uri, b.uri)
          );
          for (const { uri, words: stored } of rows) {
            if (keep(job, uri, stored)) {
              job.found.push(uri);
              if (job.found.length >= job.want) break;
            }
          }
          if (
            job.found.length >= job.want || rows.length < WALK_RATIO * job.round
          ) {
            job.done = job.found;
            continue;
          }
          job.from = rows[rows.length - 1].uri;
          job.strict = true;
          job.round *= 2;
        }
      }
    } catch (e) {
      if (!(e instanceof Overdue)) throw e;
    }
    return jobs.map((job) => job.done ?? LATE);
  }

  /**
   * The matches of a ranked search after its cursor, in its order, each
   * with its key: `limit + 1` of them when there is a limit. Every
   * candidate the engine has is read, a round at a time.
   */
  function ranked(
    asked: SearchLocator,
    match: string | null,
    ask: Asking,
  ): { uri: string; key: number }[] {
    if (match === null) return [];
    const want = asked.limit === undefined ? Infinity : asked.limit + 1;
    let kept: { uri: string; key: number }[] = [];
    const cut = () => {
      kept.sort((a, b) => compareRanked(a.key, a.uri, b.key, b.uri));
      if (kept.length > want) kept = kept.slice(0, want);
    };
    let lastId = 0;
    for (let round = FIRST_ROUND;; round = Math.min(round * 2, 4096)) {
      ask.tally.rounds++;
      const offered = ask.query(
        `SELECT "${t.fts}".rowid AS id, d.uri AS uri, d.words AS words FROM "${t.fts}" JOIN "${t.docs}" d ON d.id = "${t.fts}".rowid WHERE "${t.fts}" MATCH ? AND "${t.fts}".rowid > ? ORDER BY "${t.fts}".rowid LIMIT ?`,
        [match, lastId, round],
      ) as { id: number; uri: string; words: string }[];
      for (const { uri, words: stored } of offered) {
        if (compareUris(uri, asked.lower) < 0) continue;
        if (asked.upper !== null && compareUris(uri, asked.upper) >= 0) {
          continue;
        }
        if (!asked.inScope(uri)) continue;
        const said = stored.split(" ");
        if (!matchesWords(said, asked.search)) continue;
        const key = relevance(said, asked.search);
        if (rankedAfterCursor(asked, key, uri)) kept.push({ uri, key });
      }
      if (kept.length >= 2 * want) cut();
      if (offered.length < round) break;
      lastId = Number(offered[offered.length - 1].id);
    }
    cut();
    return kept;
  }

  /**
   * The matches of a search in `x-order=recent` after its cursor, latest
   * first, each with its time: `limit + 1` of them when there is a limit.
   * Found both ways, a round at a time (see "Ranked"): the engine's
   * candidates, sorted here once it has handed back all of them, and a
   * walk of the time index under the search's scope entry, which is done
   * at `limit + 1` matches. A record walked costs one row and a candidate
   * about three, as in URI order, so the walk takes three times as many.
   */
  function recent(
    asked: SearchLocator,
    match: string | null,
    ask: Asking,
  ): Hit[] {
    if (match === null) return [];
    const want = asked.limit === undefined ? Infinity : asked.limit + 1;
    const inRange = (uri: string) =>
      compareUris(uri, asked.lower) >= 0 &&
      (asked.upper === null || compareUris(uri, asked.upper) < 0);
    const keep = (uri: string, stored: string) =>
      inRange(uri) && asked.inScope(uri) &&
      matchesWords(stored.split(" "), asked.search);
    type Row = { id: number; uri: string; words: string; recency: string };
    // The engine's side: the candidates after the cursor, the best
    // `limit + 1` of them once there are twice as many, and the last id.
    let candidates: Hit[] = [];
    const cut = () => {
      candidates.sort((a, b) => compareRanked(a.key, a.uri, b.key, b.uri));
      if (candidates.length > want) candidates = candidates.slice(0, want);
    };
    let lastId = 0;
    // The walk's side: matches in order, and the place the walk stands at,
    // which starts as the cursor's. Every record in the search's range is
    // under the scope entry its prefix is under.
    const found: Hit[] = [];
    const under = scopeToken(index.base(asked.lower) ?? "");
    let at = asked.cursor === undefined
      ? null
      : { recency: recencyOf(asked.after ?? null), uri: asked.cursor };
    // The first round is what the page needs, as in URI order
    // (`firstRound`), and each round after asks twice as many.
    for (
      let round = firstRound(want);;
      round = Math.min(round * 2, FIRST_ROUND_MOST)
    ) {
      ask.tally.rounds++;
      const offered = ask.query(
        `SELECT "${t.fts}".rowid AS id, d.uri AS uri, d.words AS words, d.recency AS recency FROM "${t.fts}" JOIN "${t.docs}" d ON d.id = "${t.fts}".rowid WHERE "${t.fts}" MATCH ? AND "${t.fts}".rowid > ? ORDER BY "${t.fts}".rowid LIMIT ?`,
        [match, lastId, round],
      ) as unknown as Row[];
      for (const row of offered) {
        if (!keep(row.uri, row.words)) continue;
        const key = timeOfRecency(row.recency);
        if (rankedAfterCursor(asked, key, row.uri)) {
          candidates.push({ uri: row.uri, key });
        }
      }
      if (offered.length < round) {
        cut();
        return candidates;
      }
      if (candidates.length >= 2 * want) cut();
      lastId = Math.trunc(Number(offered[offered.length - 1].id));
      // Every match is wanted: no walk is done before the engine is.
      if (!Number.isFinite(want)) continue;

      // The range is checked here, not in the statement: a statement that
      // skipped the rows outside it would read them all the same, with no
      // bound on how many a round reads.
      const size = WALK_RATIO * round;
      const walked = ask.query(
        `SELECT uri, words, recency FROM "${t.docs}" INDEXED BY "${t.recent}" WHERE scope = ?${
          at === null ? "" : " AND (recency, uri) > (?, ?)"
        } ORDER BY recency, uri LIMIT ?`,
        at === null ? [under, size] : [under, at.recency, at.uri, size],
      ) as unknown as Row[];
      for (const row of walked) {
        if (!keep(row.uri, row.words)) continue;
        found.push({ uri: row.uri, key: timeOfRecency(row.recency) });
        if (found.length >= want) return found;
      }
      if (walked.length < size) return found;
      const last = walked[walked.length - 1];
      at = { recency: last.recency, uri: last.uri };
    }
  }

  /** A search as asked, or the throw that refuses the whole read. */
  function check(locator: string, tally: Tally): SearchLocator {
    const asked = parseSearchLocator(locator);
    if (
      asked.order === "recent" && !index.timed && options.timeOf !== null
    ) {
      throw new SearchError(
        "ftsSearch does not answer x-order=recent here: this index keeps no time for its records (it was made without times), so it cannot say which is latest; it answers in URI order or x-order=relevance",
      );
    }
    refuseOrder(asked, orders, "ftsSearch");
    if (index.base(asked.lower) === null) {
      throw new SearchError(
        `This index covers ${
          scope.join(", ")
        }; ${locator} names records outside it`,
      );
    }
    if (!ordersByCodePoint(tally)) {
      throw new SearchError(
        "This database does not compare text by code point, so it cannot walk URIs in the order a search answers in",
      );
    }
    return asked;
  }

  /**
   * The hits of each search, in its order, `limit + 1` when it has a
   * limit; or what failed it. The words are resolved once for the batch,
   * and the searches in URI order are found together; a failure is kept
   * to the searches it belongs to (see `inURIOrder`).
   */
  function hitsOf(
    asks: SearchLocator[],
    ask: Asking,
  ): (Hit[] | Failed | typeof LATE)[] {
    const resolved = resolve(
      asks.flatMap((asked) => asked.search.terms),
      ask,
    );
    const out: (Hit[] | Failed | typeof LATE)[] = new Array(asks.length);
    const matches = asks.map((asked) => matchOf(asked, resolved));
    const plain: number[] = [];
    asks.forEach((asked, i) => {
      const match = matches[i];
      if (match instanceof Failed) out[i] = match;
      else if (asked.order === null) plain.push(i);
      else {
        try {
          out[i] = asked.order === "recent"
            ? recent(asked, match, ask)
            : ranked(asked, match, ask);
        } catch (e) {
          out[i] = e instanceof Overdue ? LATE : new Failed(e);
        }
      }
    });
    const found = inURIOrder(
      plain.map((i) => asks[i]),
      plain.map((i) => matches[i] as string | null),
      ask,
    );
    plain.forEach((i, k) => out[i] = found[k]);
    return out;
  }

  /**
   * `findAll` over every search at once. When its shared statements fail,
   * each search is asked again alone, so the failure refuses only the
   * searches whose own statements fail: one statement holds them all, and
   * SQLite does not say which part of it failed.
   */
  function inURIOrder(
    asks: SearchLocator[],
    matches: (string | null)[],
    ask: Asking,
  ): (Hit[] | Failed | typeof LATE)[] {
    const hits = (uris: string[] | typeof LATE): Hit[] | typeof LATE =>
      uris === LATE ? LATE : uris.map((uri) => ({ uri, key: null }));
    if (asks.length === 0) return [];
    try {
      return findAll(asks, matches, ask).map(hits);
    } catch (e) {
      if (asks.length === 1) return [new Failed(e)];
    }
    return asks.map((asked, i) => {
      try {
        return hits(findAll([asked], [matches[i]], ask)[0]);
      } catch (e) {
        return new Failed(e);
      }
    });
  }

  /**
   * Answer a batch of checked searches, each in its own slot: its page, or
   * its refusal (`engine`: FTS5 failed for it; `store`: the node behind
   * failed to give its rows; `deadline`: the read's deadline passed first).
   * The rows of every page are one read of the node behind; when that read
   * fails, each page's rows are read alone.
   *
   * A row the index names and the node behind no longer holds is a delete
   * the index has not followed yet: it is skipped, and the index is asked
   * again after it for as many rows as were skipped, so the page holds
   * `limit` rows whenever that many follow, and its cursor is its last row.
   * The searches that skipped rows are asked again together.
   *
   * The clock is read before every statement and before every read of the
   * node behind: past the deadline nothing more is started, the searches
   * answered keep their answers and the rest are refused (`expire`).
   */
  async function answer(
    asks: SearchLocator[],
    slots: Slots,
    tally: Tally,
  ): Promise<void> {
    const ask: Asking = {
      tally,
      query(sql, args) {
        if (slots.overdue()) throw new Overdue();
        return counted(tally, () => executor.query(sql, args)).rows;
      },
    };
    /** Count the records the node behind answered for the pages. */
    const fetched = (read: Output[]): Output[] => {
      for (const [, payload] of read) {
        if (payload !== undefined && payload !== null) tally.recordsRead++;
      }
      return read;
    };
    interface Item {
      i: number;
      /** The search as asked this round: after the rows kept so far. */
      at: SearchLocator;
      rows: Output[];
      keys: (number | null)[];
    }
    let round: Item[] = asks.map((at, i) => ({ i, at, rows: [], keys: [] }));
    while (round.length > 0) {
      let found: (Hit[] | Failed | typeof LATE)[];
      try {
        found = hitsOf(round.map((item) => item.at), ask);
      } catch (e) {
        if (!(e instanceof Overdue)) throw e;
        return slots.expire("FTS5");
      }
      const pages: { item: Item; page: Hit[]; more: boolean }[] = [];
      let late = false;
      round.forEach((item, k) => {
        const hits = found[k];
        if (hits === LATE) {
          late = true;
          return;
        }
        if (hits instanceof Failed) {
          return slots.fail([item.i], "engine", "FTS5", hits.error);
        }
        const limit = item.at.limit ?? hits.length;
        const page = hits.slice(0, limit);
        const more = hits.length > limit;
        if (item.at.rows === "uris") {
          slots.answer(
            item.i,
            answerPage(
              item.at,
              page.map((h) => h.uri),
              more,
              page.map((h) => h.key),
            ),
          );
        } else pages.push({ item, page, more });
      });
      // What is answered stays answered; nothing more is asked past the
      // deadline.
      if (late || slots.overdue()) return slots.expire("FTS5");

      // The rows of every page, in one read; each page alone if it fails.
      const rowsOf = new Map<string, unknown>();
      const wanted = [
        ...new Set(pages.flatMap(({ page }) => page.map((h) => h.uri))),
      ];
      let together = true;
      if (wanted.length > 0) {
        try {
          const read = fetched(
            await slots.wait("the node behind", () => inner.read(wanted)),
          );
          for (const [uri, payload] of read) rowsOf.set(uri, payload);
        } catch {
          together = false;
        }
      }
      const next: Item[] = [];
      for (const { item, page, more } of pages) {
        let records: Output[];
        if (together) records = page.map((h) => [h.uri, rowsOf.get(h.uri)]);
        else {
          if (slots.overdue()) return slots.expire("the node behind");
          try {
            records = page.length === 0 ? [] : fetched(
              await slots.wait(
                "the node behind",
                () => inner.read(page.map((h) => h.uri)),
              ),
            );
          } catch (e) {
            slots.fail([item.i], "store", "the node behind", e);
            continue;
          }
        }
        let skipped = 0;
        records.forEach(([uri, payload], k) => {
          if (payload === undefined || payload === null) skipped++;
          else {
            item.rows.push([uri, payload]);
            item.keys.push(page[k].key);
          }
        });
        if (skipped > 0 && more) {
          next.push({
            ...item,
            at: askedAfter(item.at, page[page.length - 1], skipped),
          });
        } else {
          slots.answer(
            item.i,
            answerPage(asks[item.i], item.rows, more, item.keys),
          );
        }
      }
      round = next;
    }
  }

  return {
    async receive(outputs): Promise<ReceiveResult[]> {
      const results = await inner.receive(outputs);
      // `receive: "pass"`: the index is kept elsewhere; nothing to write.
      if (!indexes) return results;
      const changes: Change[] = [];
      outputs.forEach(([uri, payload], i) => {
        if (!results[i]?.accepted || !covers(uri)) return;
        changes.push(changeFor(uri, payload));
      });
      // The node behind has kept these records. If the index cannot follow,
      // say so loudly: a quiet failure would leave searches answering what
      // the records said before.
      if (changes.length > 0) apply(changes);
      return results;
    },

    async read<T = unknown>(locators: string[]): Promise<Output<T>[]> {
      const began = performance.now();
      const tally = emptyTally();
      const at: number[] = [];
      locators.forEach((locator, i) => {
        if (isSearch(locator)) at.push(i);
      });
      /** The searches' payloads, once the read has its answer. */
      let answered: unknown[] | null = null;
      try {
        const passed = locators.filter((_, i) => !at.includes(i));
        // A wrong search refuses the whole read, before anything is asked;
        // each other search is answered in its own slot, or refused there,
        // within the deadline.
        const asks = at.map((i) => check(locators[i], tally));
        // An index its node knows is not whole answers nothing: every
        // search is refused, never answered from part of it.
        const refusal = asks.length === 0 ? null : standing();
        const answers: unknown[] = asks.length === 0
          ? []
          : refusal !== null
          ? asks.map(() => refusal)
          : await answerEach(
            "ftsSearch",
            asks.length,
            deadlineMs,
            (slots) => answer(asks, slots, tally),
          );
        const through = passed.length > 0 ? await inner.read<T>(passed) : [];
        let p = 0;
        let s = 0;
        const out = locators.map((locator, i): Output<T> =>
          at.includes(i) ? [locator, answers[s++] as T] : through[p++]
        );
        answered = answers;
        return out;
      } finally {
        // After the answer is built, or the throw is on its way: the
        // listener can change neither.
        if (cost !== null) {
          const payloads = answered;
          tell(
            cost,
            costOf(
              locators.length,
              tally,
              payloads === null
                ? null
                : at.map((i, s) => slotCost(i, locators[i], payloads[s])),
              at.length,
              performance.now() - began,
            ),
            locators,
          );
        }
      }
    },
    observe: (locators, signal) => inner.observe(locators, signal),

    async status() {
      const status = await inner.status();
      return {
        ...status,
        details: {
          ...(status.details ?? {}),
          search: `read takes ?search= under ${
            scope.join(", ")
          }, answered from an FTS5 index, in URI order or x-order=${
            orders.join(" or x-order=")
          }${
            options.timeOf !== null && !index.timed
              ? "; x-order=recent is refused, since the index was made without times: drop its tables, provision again with times: true and fill it with backfillFts"
              : ""
          }; receive ${
            indexes
              ? "indexes what the node behind accepted"
              : "writes no index"
          }`,
        },
      };
    },
  };
}

/** Records listed from the node behind, and indexed, per transaction. */
const BACKFILL_PAGE = 100;

export interface BackfillRun {
  /** Go on after this URI: the mark a run before this one returned. */
  from?: string;
  /**
   * Stop at the first page boundary after this many records have been
   * listed. Without it, the run goes to the end.
   */
  budget?: number;
}

export interface BackfillResult {
  /** The last URI done, to go on from; null once the whole scope is done. */
  mark: string | null;
  /** Records listed from the node behind in this run. */
  records: number;
}

/**
 * Bring the index in step with what the node behind holds under `scope`,
 * for records written before the index was there, or past it.
 *
 *     let mark: string | null = null;
 *     do {
 *       ({ mark } = await backfillFts(inner, options, { from: mark ?? undefined, budget: 500 }));
 *     } while (mark !== null);
 *
 * It lists the scope through `inner`, a page at a time in code-point order,
 * and indexes each record as `receive` does: the same `textOf`, nothing
 * written for words the index already holds. Beside each page it reads
 * what the index holds over the same stretch of URIs, so a record the
 * index has and the node behind no longer has is taken out too. Run again
 * over a scope in step, it writes nothing.
 *
 * A run stops after about `budget` records and returns the last URI it
 * did; a later run given that mark goes on from there, so a Durable
 * Object can do it from an alarm, a budget at a time. Records written
 * through the wrapper meanwhile are indexed by `receive` as usual.
 */
export async function backfillFts(
  inner: ProtocolInterfaceNode,
  options: FtsIndexOptions,
  run: BackfillRun = {},
): Promise<BackfillResult> {
  const index = openIndex(options, "backfillFts");
  const { executor, roots, t } = index;
  const budget = run.budget ?? Infinity;
  if (budget !== Infinity && (!Number.isInteger(budget) || budget < 1)) {
    throw new Error(
      `backfillFts: budget must be a whole number above 0: ${budget}`,
    );
  }
  if (!index.ordersByCodePoint()) {
    throw new Error(
      "backfillFts: this database does not compare text by code point, so it cannot walk URIs in order",
    );
  }
  // Each prefix once, none inside another, in order: then every record in
  // scope is under exactly one of them, and they follow one another. A
  // template is listed from its literal head, through the glob of its
  // holes (`orgs/{org}/{account}/notes/` as `orgs/` and `*/*/notes/**`),
  // and what is listed is indexed only where the scope covers it.
  for (const { head } of roots) {
    if (/[*?#]/.test(head)) {
      throw new Error(
        `backfillFts: ${head} holds a character a listing reads as a wildcard, so it cannot be listed as itself`,
      );
    }
  }
  const reaches = scopeReach(roots.map((r) => r.entry));

  let mark = run.from ?? null;
  let records = 0;
  for (const { prefix, glob } of reaches) {
    let after: string | null = null;
    if (mark !== null) {
      if (mark.startsWith(prefix)) after = mark;
      else if (compareUris(mark, prefix) > 0) continue;
    }
    const end = upperBound(prefix);
    for (;;) {
      if (records >= budget) return { mark, records };
      const params = new URLSearchParams({
        fn: "find",
        limit: String(Math.min(BACKFILL_PAGE, budget - records)),
      });
      if (after !== null) params.set("cursor", after);
      const listing = `${prefix}${glob}?${params}`;
      const [[, answer]] = await inner.read([listing]);
      if (!Array.isArray(answer) || answer.length === 0) {
        throw new Error(
          `backfillFts: ${listing} was not answered with a page`,
        );
      }
      const slot = answer[answer.length - 1] as [string, { next?: unknown }];
      const rows = (answer.slice(0, -1) as Output[]).filter(([uri]) =>
        uri.startsWith(prefix) &&
        (after === null || compareUris(uri, after) > 0)
      );
      const done = rows.length === 0 || slot?.[1]?.next === null;

      // What the index holds over the stretch this page covers: from where
      // the page starts to its last row, or to the end of the prefix.
      const args: unknown[] = [after ?? prefix];
      let range = `uri ${after === null ? ">=" : ">"} ?`;
      if (!done) {
        range += ` AND uri <= ?`;
        args.push(rows[rows.length - 1][0]);
      } else if (end !== null) {
        range += ` AND uri < ?`;
        args.push(end);
      }
      const heldRows = executor.query(
        `SELECT ${index.held} FROM "${t.docs}" WHERE ${range}`,
        args,
      ).rows as unknown as (Held & { uri: string })[];
      const held = new Map<string, Held | null>();
      for (const row of heldRows) held.set(row.uri, row);

      const changes: Change[] = [];
      const listed = new Set<string>();
      for (const [uri, payload] of rows) {
        listed.add(uri);
        if (!held.has(uri)) held.set(uri, null);
        changes.push(
          index.covers(uri)
            ? index.changeFor(uri, payload)
            : { uri, words: null },
        );
      }
      for (const { uri } of heldRows) {
        if (!listed.has(uri)) changes.push({ uri, words: null });
      }
      index.apply(changes, held);

      records += rows.length;
      if (rows.length > 0) {
        mark = rows[rows.length - 1][0];
        after = mark;
      }
      if (done) break;
    }
  }
  return { mark: null, records };
}
