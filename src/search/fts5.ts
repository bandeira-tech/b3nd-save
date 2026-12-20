/**
 * @module
 * Searches answered with SQLite's own full-text index, FTS5, which D1 and
 * Durable Object SQLite carry. It is a node in front of the node that keeps
 * the records:
 *
 *     provisionFtsSearch(executor, "notes_search");
 *     const node = ftsSearch(inner, {
 *       executor,
 *       textOf: jsonText,
 *       scope: ["mutable://app/orgs/"],
 *       table: "notes_search",
 *     });
 *     await node.read(["mutable://app/orgs/acme/{account}/notes/{id}?search=dent&limit=20"]);
 *
 * `receive` passes everything to the node behind, then indexes what it
 * accepted under `scope`. The text comes from `textOf`, the protocol's
 * word on what a record says; nothing here reads a payload any other way.
 * A record whose text is null, or holds no words, is taken out of the
 * index, and so is a deleted one (`[uri, null]`). `read` answers search
 * locators and passes every other locator through.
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
 * The URI does not live in the FTS table as an `UNINDEXED` column. Nothing
 * can find a row of an FTS table by such a column without reading all of
 * them, so every rewrite and every delete read the whole index (10,000 rows
 * for 10,000 records, measured on Durable Object SQLite). The side table
 * costs one more row written per record and makes those lookups one row.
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
 * factor of the cheaper. (Asking the engine about each record walked
 * reads no fewer rows and costs far more time: each question decodes
 * the word's whole list again.)
 */

import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
} from "@bandeira-tech/b3nd-core/types";
import { IDENTIFIER_PATTERN, isValidIdentifier } from "../identifiers.ts";
import type { SqliteExecutor } from "../sqlite/mod.ts";
import {
  answerPage,
  compareUris,
  isSearch,
  parseSearchLocator,
  type SearchLocator,
} from "./locator.ts";
import { matchesWords, SearchError, type TextOf, words } from "./text.ts";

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
 * The first walk and the first ask of the engine take this many rows at
 * least; each round after takes twice as many as the one before.
 */
const FIRST_ROUND = 16;

/** Records walked per candidate asked of the engine, in each round. */
const WALK_RATIO = 3;

/**
 * True when the database compares text by code point, which the walk in
 * URI order needs. The same question `SqliteStore` asks.
 */
const CODE_POINT_ORDER_SQL =
  `SELECT (char(255) < char(256) AND char(65535) < char(65536)) AS n`;

interface Tables {
  docs: string;
  fts: string;
}

function tables(table: string): Tables {
  if (!isValidIdentifier(table)) {
    throw new Error(
      `ftsSearch: table must match ${IDENTIFIER_PATTERN.source}; got '${table}'`,
    );
  }
  return { docs: `${table}_docs`, fts: `${table}_fts` };
}

/** The statements that make the index's two tables, if they are not there. */
export function ftsSearchSchema(table: string): string[] {
  const t = tables(table);
  return [
    `CREATE TABLE IF NOT EXISTS "${t.docs}" (id INTEGER PRIMARY KEY, uri TEXT NOT NULL UNIQUE, words TEXT NOT NULL)`,
    `CREATE VIRTUAL TABLE IF NOT EXISTS "${t.fts}" USING fts5(words, content='', contentless_delete=1, detail=none, tokenize='${TOKENIZER}')`,
  ];
}

/** Make the index's tables. Asked for once, by whoever owns the database. */
export function provisionFtsSearch(
  executor: SqliteExecutor,
  table: string,
): void {
  for (const sql of ftsSearchSchema(table)) executor.query(sql);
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

export interface FtsSearchOptions {
  /** The database the index lives in; it may be the one the records live in. */
  executor: SqliteExecutor;
  /** What a record says, as its protocol reads it. */
  textOf: TextOf;
  /**
   * URI prefixes the index covers. Records under them are indexed; a search
   * is answered only when everything it names is under one of them, and
   * refused otherwise, since what is outside was never indexed.
   */
  scope: string[];
  /** Name the index's tables start with (see `ftsSearchSchema`). */
  table: string;
}

/** One change to the index: new words for a URI, or none. */
interface Change {
  uri: string;
  words: string[] | null;
}

/** Wrap a node so it also answers `?search=` locators from an FTS5 index. */
export function ftsSearch(
  inner: ProtocolInterfaceNode,
  options: FtsSearchOptions,
): ProtocolInterfaceNode {
  const { executor, textOf, scope } = options;
  if (!executor) throw new Error("ftsSearch: executor is required");
  if (typeof textOf !== "function") {
    throw new Error("ftsSearch: textOf is required");
  }
  if (!Array.isArray(scope) || scope.length === 0) {
    throw new Error("ftsSearch: scope must name at least one URI prefix");
  }
  const t = tables(options.table);
  const covers = (uri: string) =>
    scope.some((prefix) => uri.startsWith(prefix));

  function apply(changes: Change[]): void {
    executor.transaction((tx) => {
      for (const { uri, words: next } of changes) {
        const found = tx.query(
          `SELECT id, words FROM "${t.docs}" WHERE uri = ?`,
          [uri],
        ).rows[0] as { id: number; words: string } | undefined;
        const joined = next === null ? null : next.join(" ");
        if (found !== undefined && found.words === joined) continue;
        if (found !== undefined) {
          tx.query(`DELETE FROM "${t.fts}" WHERE rowid = ?`, [found.id]);
          if (joined === null) {
            tx.query(`DELETE FROM "${t.docs}" WHERE id = ?`, [found.id]);
          } else {
            tx.query(`UPDATE "${t.docs}" SET words = ? WHERE id = ?`, [
              joined,
              found.id,
            ]);
          }
        } else if (joined !== null) {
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
            [next.map(indexed).join(" "), uri],
          );
        }
      }
    });
  }

  let codePointOrder: boolean | undefined;
  function ordersByCodePoint(): boolean {
    if (codePointOrder === undefined) {
      try {
        const row = executor.query(CODE_POINT_ORDER_SQL, []).rows[0] as
          | { n?: unknown }
          | undefined;
        codePointOrder = Number(row?.n) === 1;
      } catch {
        codePointOrder = false;
      }
    }
    return codePointOrder;
  }

  /**
   * The URIs that match, in order, after the cursor: `limit + 1` of them
   * when there is a limit, so the page knows whether more follow.
   */
  function find(asked: SearchLocator): string[] {
    const want = asked.limit === undefined ? Infinity : asked.limit + 1;
    const match = matchExpression(asked.search.terms);
    const after = asked.cursor !== undefined &&
      compareUris(asked.cursor, asked.lower) >= 0;
    const start = after ? asked.cursor! : asked.lower;
    const inRange = (uri: string) =>
      (after ? compareUris(uri, start) > 0 : compareUris(uri, start) >= 0) &&
      (asked.upper === null || compareUris(uri, asked.upper) < 0);
    const keep = (uri: string, stored: string) =>
      asked.inScope(uri) && matchesWords(stored.split(" "), asked.search);

    // The engine's side: candidates in id order, each with its URI and
    // words, all of them once the engine runs out.
    const candidates: string[] = [];
    let lastId = 0;
    // The walk's side: the range in URI order, every record's words read.
    const found: string[] = [];
    let from = start;
    let strict = after;

    let round = Math.max(FIRST_ROUND, Number.isFinite(want) ? want : 0);
    for (;;) {
      const offered = executor.query(
        `SELECT "${t.fts}".rowid AS id, d.uri AS uri, d.words AS words FROM "${t.fts}" JOIN "${t.docs}" d ON d.id = "${t.fts}".rowid WHERE "${t.fts}" MATCH ? AND "${t.fts}".rowid > ? ORDER BY "${t.fts}".rowid LIMIT ?`,
        [match, lastId, round],
      ).rows as { id: number; uri: string; words: string }[];
      for (const { uri, words: stored } of offered) {
        if (inRange(uri) && keep(uri, stored)) candidates.push(uri);
      }
      if (offered.length < round) {
        candidates.sort(compareUris);
        return Number.isFinite(want) ? candidates.slice(0, want) : candidates;
      }
      lastId = Number(offered[offered.length - 1].id);

      // A record walked costs one row. A candidate costs about three: its
      // row in the engine, its row here, and the engine reads again every
      // candidate it handed back before, on its way past them. So the walk
      // takes three times as many, and both sides spend alike.
      const args: unknown[] = [from];
      let range = `uri ${strict ? ">" : ">="} ?`;
      if (asked.upper !== null) {
        range += ` AND uri < ?`;
        args.push(asked.upper);
      }
      args.push(WALK_RATIO * round);
      const walked = executor.query(
        `SELECT uri, words FROM "${t.docs}" WHERE ${range} ORDER BY uri LIMIT ?`,
        args,
      ).rows as { uri: string; words: string }[];
      for (const { uri, words: stored } of walked) {
        if (keep(uri, stored)) {
          found.push(uri);
          if (found.length >= want) return found;
        }
      }
      if (walked.length < WALK_RATIO * round) return found;
      from = walked[walked.length - 1].uri;
      strict = true;
      round *= 2;
    }
  }

  async function answer(locator: string): Promise<unknown> {
    const asked = parseSearchLocator(locator);
    if (!scope.some((prefix) => asked.lower.startsWith(prefix))) {
      throw new SearchError(
        `This index covers ${
          scope.join(", ")
        }; ${locator} names records outside it`,
      );
    }
    if (!ordersByCodePoint()) {
      throw new SearchError(
        "This database does not compare text by code point, so it cannot walk URIs in the order a search answers in",
      );
    }
    const uris = find(asked);
    const limit = asked.limit ?? uris.length;
    const page = uris.slice(0, limit);
    const more = uris.length > limit;
    if (asked.rows === "uris") return answerPage(asked, page, more);
    const records = page.length === 0 ? [] : await inner.read(page);
    for (const [uri, payload] of records) {
      if (payload === undefined || payload === null) {
        throw new SearchError(
          `${uri} is in the search index and not in the node behind it; the index is out of step`,
        );
      }
    }
    return answerPage(asked, records as Output[], more);
  }

  return {
    async receive(outputs): Promise<ReceiveResult[]> {
      const results = await inner.receive(outputs);
      const changes: Change[] = [];
      outputs.forEach(([uri, payload], i) => {
        if (!results[i]?.accepted || !covers(uri)) return;
        const text = payload === null ? null : textOf(uri, payload);
        const said = text === null ? [] : words(text);
        changes.push({ uri, words: said.length === 0 ? null : said });
      });
      // The node behind has kept these records. If the index cannot follow,
      // say so loudly: a quiet failure would leave searches answering what
      // the records said before.
      if (changes.length > 0) apply(changes);
      return results;
    },

    async read<T = unknown>(locators: string[]): Promise<Output<T>[]> {
      const passed = locators.filter((locator) => !isSearch(locator));
      const answers: unknown[] = [];
      for (const locator of locators) {
        if (isSearch(locator)) answers.push(await answer(locator));
      }
      const through = passed.length > 0 ? await inner.read<T>(passed) : [];
      let p = 0;
      let s = 0;
      return locators.map((locator): Output<T> =>
        isSearch(locator) ? [locator, answers[s++] as T] : through[p++]
      );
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
          }, answered from an FTS5 index`,
        },
      };
    },
  };
}
