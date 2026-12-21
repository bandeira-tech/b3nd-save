# Search as a locator

Status: proposal on `feat/search`, built on the URI Template spike. Exported as
`@bandeira-tech/b3nd-save/search` on this branch only; nothing is released.

## The ask

Finding records by what they say should be one read, carried in the address:

```
mutable://app/orgs/acme/{account}/notes/{id}?search=dent%20tue&limit=20
```

The part before `?` names the records, as a template with holes left in it or as
a glob listing (`…/**?fn=find`). `search` keeps the ones whose text matches.
`limit` and `cursor` page through them in ascending code-point order of URI,
each page ending in the cursor slot every listing here already ends in when it
is paged: `[<this locator with cursor=…>, { next }]`. The slot's locator is the
search as it was asked: the same path (the template or the glob, never the
literal prefix it was resolved to), the same `search`, and the `x-search.index`
it was answered under (the one the reader named; the default's name when the
reader named none and the node answered under a default index). So the next page
is asked by reading the slot's locator as it is. `searchConformance` holds every
engine to it.

What travels is the matches, not the region.

## What a match is (`text.ts`)

A record matches when every word of the search starts some word of the record's
text. Words are runs of letters and digits, compared without case, accents or
compatibility forms (`José` is found by `jose`, `ﬁle` by `file`). A search with
no words is refused, not answered with everything. So is one of more than eight
words.

This is the one definition. Every way of answering below must give exactly the
records it gives, which `conformance.ts` checks: a random corpus, written then
partly rewritten, searched under random templates with random pages.

### The one definition, for a client

A client that marks what a search found, or matches records only it can read,
has to fold and split exactly as the node does, or it marks the wrong letters.
It does not mirror the rule by hand. `text.ts` is exported on its own, and it is
the code every node here calls:

```ts
import {
  fold,
  matches,
  matchRanges,
  MAX_TERMS,
  MAX_WORD,
  parseSearch,
  relevance,
  SEARCH_PARAM,
  words,
} from "@bandeira-tech/b3nd-save/search/text";

matchRanges("José Conceição, dentista", "dent conc");
// [{ start: 5, end: 9 }, { start: 16, end: 20 }]: "Conc", "dent"
```

| export                                                 | what it is                                                                                   |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `fold(text)`                                           | the text without case, accents and compatibility forms                                       |
| `words(text)`                                          | the splitter: the distinct folded words, each cut to `MAX_WORD` code points, in order        |
| `parseSearch(value)`                                   | the value of `?search=` as its words; refuses none and more than `MAX_TERMS` (`SearchError`) |
| `matchesWords(words, search)`, `matches(text, search)` | the rule: every search word starts a word of the text                                        |
| `relevance(words, search)`                             | the key of `x-order=relevance`, with `RELEVANCE_WHOLE` and `RELEVANCE_WORDS`                 |
| `matchRanges(text, search)`                            | where the search's words are in the text as written, for marking it                          |
| `MAX_TERMS`, `MAX_WORD`, `SEARCH_PARAM`                | 8 words a search, 64 code points a word, `"search"`                                          |
| `jsonText`, `TextOf`, `TimeOf`, `SearchError`          | as in `@bandeira-tech/b3nd-save/search`                                                      |

The module imports nothing: no store, nothing of Deno or Node, only what a
browser's JavaScript has. `light.test.ts` walks its module graph
(`deno info --json`) and fails when it reaches any file but `text.ts`, and runs
the words the conformance check draws from through it, each with the fold it
must give.

`matchRanges` gives one range per word of the text that a search word starts,
from the word's first character to the last one the search word reaches;
`text.slice(start, end)` is what to mark. It folds and splits the whole text as
`fold` and `words` do and maps each letter back to the characters it was written
as, so `jose` marks "José" and `sao` marks "São". It says where the words are,
not that the record matches: a title may hold one of two search words and the
body the other.

A range is exact to the written character. It is wider than the letters matched
only where a written character cannot be split:

- a character that folds to several letters is taken whole (`f` marks the
  ligature "ﬁ", `k` marks "㎏");
- characters that fold into one letter are taken together (conjoining Hangul
  jamo, which fold into one syllable);
- a combining mark written after the last letter reached goes with it (the
  accent of an "é" written as `e` and U+0301);
- one character that is two words ("½" is `1` and `2`) gives one range.

It answers `null`, never a wrong range, if a text cannot be traced back to its
characters. No such text is known: the test goes through every assigned code
point, and compares 6,000 random texts of awkward characters (ligatures, marks,
both sigmas, jamo, surrogate halves) with ranges worked out from `fold` alone.

Words are cut at 64 code points, in a record and in a search alike. An id that
is a run of letters and digits longer than that is found by its first 64, and
two ids that differ only after them are one word. A separator starts a new word:
`u-` and 64 hex characters is the word `u` and a word of exactly 64, nothing
cut.

## Who knows a record's text

The protocol, never the store. A store keeps payloads it does not read. A
protocol says what a record's text is with a `TextOf`
(`(uri, payload) => string | null`), and every strategy requires one; none
assumes it. `jsonText` takes the strings and numbers of a JSON payload. `null`
means a search cannot reach the record (a sealed payload): such a record is
never found, which is not the same as it not being there.

An app can also say what it expects indexed as data, in an index declaration,
and a reader can name the declaration it expects; see
[`DECLARATIONS.md`](DECLARATIONS.md). A node takes declarations while it runs,
as apps are installed: each gets an index of its own, refused while it fills,
served once its fill completes, refused again once retired.

## Who answers

`search` is not a read param of `src/url.ts`, on purpose. A store that does not
search refuses the locator (`Unknown read param: search`) rather than ignoring
the param and answering the whole listing. A search is answered only by a node
that was put there to answer it, in front of the node that keeps the records.
Each of these answers searches and nothing else, all held to the same check
(`conformance.ts`):

- **scan** (`searchable`, `scan.ts`): walk what the locator names inside the
  node that holds it and keep what matches. Nothing new is written. Only matches
  cross the wire, but every record in scope is still read where it is kept,
  unless the word is dense and a `limit` stops the walk early. Behind a node
  that lists in code-point order (`ordered: true`) the walk starts at the cursor
  and stops at `limit + 1` matches.
- **engine** (`ftsSearch`, `fts5.ts`): an SQLite FTS5 index beside the store, in
  the same database (D1, Durable Objects, any SQLite with FTS5). It holds words
  already folded by `text.ts`, so the engine and the contract agree, and every
  candidate is checked against `text.ts` before it is answered. Each record also
  carries a token per `/`-ended prefix of its URI, and a search asks for its own
  prefix's token, so a node shared by many members reads only the asking
  member's matches. `scope` names what is indexed, as prefixes or templates with
  whole-segment holes; a search wider than one scope entry is refused. A batch
  of search locators shares its work: each search word is looked up once in the
  index's vocabulary and asked by name, and each round is one statement for
  every `batch` locators (`batch` is required: the most terms the engine takes
  in one compound `SELECT`, 5 in a Durable Object). `deadlineMs` is required,
  and is kept between statements (the SQLite seam is synchronous: a statement
  running is not stopped, none starts past it). Who writes the index is said at
  the mount (`receive`): this node, after the store has kept the records; or the
  store itself, in the same transaction as the records (`indexed`); or a
  follower. `backfillFts` fills an index from what the node already holds, a
  budget at a time, reading only what its scope's templates can name. An index
  made by another layout is refused, not searched. Made with `times: true`, it
  also keeps each record's time (`timeOf`) and answers `x-order=recent` by
  walking an index kept latest first.
- **postings** (`indexing` + `postingSearch`, `postings.ts`,
  `posting-search.ts`): an index kept as plain outputs under a root of its own,
  read by seeking through posting lists over ordered keys. It runs on any store
  that lists in order, and a client that alone can read a record's text can
  write its postings under blinded words. Its reads are the cheapest of the
  three. Its writes depend on the layout: with whole-word lists and the leaf
  only (`heads: []`, `words: true`) a six-word note writes about 7 outputs and
  rare, no-match and mistyped searches still read 0 to 7 rows; with word heads
  `[1, 2, 3]` too, short prefixes get cheap and a save writes about 22 outputs.
  Each output is a store row, and the SQLite store keeps a second index on `uri`
  that triples what a row costs to write (dropped for new tables on
  `perf/sqlite-one-index`).
- **elasticsearch** (`elasticsearchSearch`, `elasticsearch.ts`): a projection
  beside the store. One document per URI (id: a hash of it) with the record's
  words as keywords, folded by `text.ts` (no Elasticsearch analyzer is used),
  and a keyword per "/"-ended ancestor for the scope. Each search word is a
  `prefix` query on the words; the scope is a `term` filter; pages follow
  `search_after` on `uri`, whose keyword order is code-point order. A batch of
  search locators is one `_msearch` per round. Rows are read from the store and
  checked again there, so a row is never a stale copy. `covers` says which URIs
  the index holds; a write to any other sends nothing. `page` (hits per search
  per round) and `deadlineMs` are required. `refresh` is the caller's choice:
  `"wait_for"` reads its own writes and costs up to the refresh interval per
  write; `false` is fast and answers late. A lone surrogate in a URI is refused
  (Elasticsearch would store it as U+FFFD). `backfillElasticsearchSearch`
  repairs what the index missed. It has no auth and holds every record's words:
  the rig reaches it, nothing public does.
- **graph** (`neo4jSearch`, `neo4j.ts`): a projection beside the store, not in
  front of it. The URI tree is the graph (`(:Folder)-[:HOLDS]->(:Folder|:Doc)`)
  and each doc says its words (`(:Doc)-[:SAYS]->(:Word)`), folded by `text.ts`
  before Neo4j sees them. Every node of an index carries its `space` (one per
  declaration), so one Neo4j holds many indexes that answer apart. It answers
  which URIs match and reads rows from the store it is given. A batch of search
  locators, one per root a door admitted, is one Cypher statement per round, in
  which each word's edges are read once for every locator that goes from them.
  Neo4j compares strings by UTF-16 unit, so docs are ordered by `orderKey(uri)`,
  a spelling with no surrogates whose order is code-point order. `page` and
  `deadlineMs` are required. `backfillNeo4j` repairs a write the store kept and
  the graph missed. It has no auth and holds every record's words: the rig
  reaches it, nothing public does.

Every way that indexes on `receive` (FTS5, postings, Elasticsearch, Neo4j) can
be fed by the writer, which then waits for the index, or by `followStore`
(`follow.ts`), which follows the store's changes and hands them to the index
seconds later, and says how far behind it is (`lag()`). See
[`OPERATING.md`](OPERATING.md#search-nodes-beside-the-store).

Behind a follower, the store takes a delete before the index does. A row the
index still names and the store no longer holds is skipped by every node that
reads rows, and the page is filled from what follows, so its cursor is still its
last row. A search for URIs reads no rows, so it can still name that URI until
the delete is followed.

## Ranked orders (`rank.ts`)

URI order is the floor: every way of answering gives it, and a search without
`x-order` is answered in it. A node may also declare ranked orders, asked for
with one more param:

```
mutable://app/orgs/acme/u1/notes/{id}?search=dent&x-order=relevance&limit=20
mutable://app/orgs/acme/u1/notes/{id}?search=dent&x-order=recent&limit=20
```

A ranked answer holds exactly the rows the floor would, in another order. The
contract promises the set; the order is each order's definition below. `x-order`
takes `relevance` or `recent` and refuses any other value. A node that does not
answer an order refuses it (`SearchError`, `400`), and never answers it in URI
order. `x-order` is taken out of what a scan asks of the node behind, so a store
never sees it.

### The key of a row

Each row has a key, and rows come by key, largest first, then by URI ascending.
A key is a function of the row's own record and the search, and of nothing else.

- `relevance`: one number, `relevance(words, search)` in `text.ts`:
  `4096 × (search words the record says whole) + 4095 − min(its distinct words, 4095)`.
  A record that says the word asked ranks above one whose words only start with
  it (`dent` finds "dent" before "dentist"). Of two that say as many whole, the
  one that says fewer things comes first, which is BM25's length weighting
  without its corpus statistics. Every node that offers it computes this number,
  so each node answers the same order.
- `recent`: the protocol's time, a `TimeOf` (`(uri, payload) => number | null`,
  beside `TextOf`). Latest first. A record whose time is `null` comes after all
  that have one, by URI. No time is assumed: a node answers `recent` only when
  it is given a `TimeOf`, and a store's own write time is never read (see
  [`PROTOCOLS.md`](PROTOCOLS.md#a-protocols-time)).

### What each node computes

| node                  | relevance                                                                                                                    | recent                                                            | reads per ranked page                                             |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------- |
| `searchable` (scan)   | `relevance` over `words(textOf(…))`: the reference                                                                           | `timeOf` of each row read, with `timeOf` given                    | the whole region, even behind `ordered: true`                     |
| `ftsSearch`           | `relevance` over the words its side table keeps, scored here; FTS5's `bm25()` is not used                                    | the time kept from `timeOf` in an index made with `times: true`   | relevance: every candidate; recent: a walk that stops at the page |
| `elasticsearchSearch` | the same number in the engine: a `constant_score` of 4096 per whole word, plus a `brevity` field kept at write time; no BM25 | a `time` field (double) kept from `timeOf`, then docs without one | every doc matching the scope filter and word prefixes             |
| `neo4jSearch`         | the same number in Cypher, from the doc's `words` list                                                                       | a `time` property kept from `timeOf`, then docs without one       | every match, from the rarest word or a walk of the range          |
| `postingSearch`       | refused                                                                                                                      | refused                                                           | (postings are read in URI order only)                             |

No engine's own relevance is used, because none is a function of the record
alone. BM25 (Elasticsearch, FTS5's `bm25()`) weighs a word by how many records
hold it and a record by the average length of the others, so a write anywhere
moves every row's score, and a cursor by score then skips or repeats rows nobody
touched. `searchConformance` shows it: a subject ranked by idf fails it.

### Pages under writes

A ranked page with a `limit` ends in the usual slot, whose locator carries
`cursor=<last uri>&x-after=<its key>` (`none` for a row with no time). `cursor`
is still a URI under the search's prefix, so a door that checks cursors as URIs
admits it; `x-after` is a number. The next page holds the rows after that place
in the order, as the node finds them when asked. Nothing is kept between pages,
and nothing expires.

Take the pages of one paging, from the first to the one whose slot says
`next: null`. A row is steady when, before the first page was read, it was in
scope and matched, and nothing wrote or deleted its URI until the last page was
read. Then:

- every steady row is answered exactly once;
- every other row answered was written or deleted during the paging. Such a row
  may be missing, and may be answered once for each key it held while the paging
  ran: a rewrite that moves it past the cursor can answer it twice.

This holds because a steady row's key does not move. A node that answers late
(Elasticsearch with `refresh: false`) counts a write as made when it sees it.
`searchConformance` checks it with `orders`: some pagings write new records,
rewrites and deletes between pages, and every steady row must come once, every
other row must have been written, and for `recent` the steady rows keep their
order.

### Another order later

An unknown `x-order` is refused by every node, so a value added later can never
be mistaken for URI order by a node that predates it. An order fits when each
row's key is a function of its record and of what the locator carries. "Nearest
in time to a moment, before or after it", which events want (their own date, not
a write time), fits: its key is the distance from that moment, smallest first.
The moment must travel in the locator (a param beside `x-order`, kept by every
cursor), never come from the clock of the node that answers, or a cursor would
mean something else on the next page.

## Measured

On a fixture of 16,302 records in one SQLite Durable Object, run locally: one
tenant's 5,000 records among 40 others' plus shared aggregates. Without search,
a client finds a record by reading both of the tenant's regions whole and
filtering: 8,305 rows and about 3.8 MB of URIs and payloads, whatever was asked.

Rows read per search, over the same scope (the tenant's two regions):

| search                      | scan  | FTS5, one broad scope | FTS5, scope tokens | postings |
| --------------------------- | ----- | --------------------- | ------------------ | -------- |
| absent (no record has it)   | 5,301 | 0                     | 0                  | 2        |
| rare (4 matches)            | 5,301 | 752                   | 12                 | 21       |
| dense, `limit=20`           | 3,363 | 6,961                 | 124                | 75       |
| medium, `limit=20`          | 2,148 | 5,205                 | 354                | 83       |
| rows written per new record | 3     | 6                     | 6                  | 69       |
| storage against no index    | ×1    | ×1.47                 | ×1.47              | ×31      |

A new record costs 3 rows without search (the record and its indexes in the
store); scan adds none, FTS5 adds 3, and postings write 69 in all. The broad
scope column is FTS5 with one scope entry for the whole node and no scope
tokens: the engine hands back every tenant's candidates, which is the cost of
sharing one index among tenants. Scope tokens live in the same FTS row, so they
add no rows written, and the index measured the same size with them as without
(16.4 MB, ×1.47).

Every answer in every column was exact. With `limit=20` a scan's page was at
most 11.8 KB on the wire; the other columns were counted in rows, not bytes.
Filling an FTS5 index from the fixture with `backfillFts` at a budget of 500
took 33 runs of at most 36 ms each. For a node on SQLite with FTS5, the engine
with scope tokens is the one to use; scan is the floor any node can offer.

The same fixture showed why b3nd-move needed nested frames. A listing's rows
travelled over HTTP as one JSON slot, so each payload's bytes went out as
`{"0":123,…}`: the 3.8 MB the full read returns became 31.4 MB on the wire.
b3nd-move `fix/listing-bytes-over-http` carries them as bytes to a client that
asks for nested frames.

The graph was measured apart, against Neo4j 5.26 Community in a local container
over its HTTP Query API (`tests/search-neo4j-measure.ts`): 10,000 records of
about 29 distinct words each under 41 owners, one owner holding 2,000. Searches
under that owner, 100 runs each:

| search                                 | matches here / all | db hits | p50 ms | p95 ms |
| -------------------------------------- | ------------------ | ------- | ------ | ------ |
| absent                                 | 0 / 0              | 1       | 5.6    | 11.4   |
| rare                                   | 3 / 3              | 18      | 4.5    | 10.4   |
| dense, `limit=20`                      | 1,905 / 9,480      | 69      | 5.3    | 10.0   |
| rare here, dense elsewhere             | 2 / 3,994          | 8,771   | 11.8   | 21.9   |
| ten owners in one read, `limit=5` each | (a batch)          | 2,754   | 3.9    | 9.0    |
| the same ten, one read each            |                    | 2,754   | 26.1   | 57.6   |

Asking for rows as well (`format=records`, read from a memory store) moved no
figure by more than noise. Writing cost 0.8 to 1.0 ms per record, 500 at a time,
and the graph took 17 MiB of store files against 3.1 MiB of payloads. A word
rare under one owner and common under the others is the graph's weak case: it
keeps no word list per owner, so after a walk of `page` docs it reads the word's
every edge. The scope tokens of FTS5 are what answer that case.

The Elasticsearch node was measured the same way, against Elasticsearch 8.15
single-node in a local container (`tests/search-es-measure.ts`): 10,000 records
under many owners, one holding 2,000; 100 runs each. The index is sorted on
`uri`, so a page in URI order stops early.

| search                     | matches here / all | docs iterated | p50 ms | p95 ms |
| -------------------------- | ------------------ | ------------- | ------ | ------ |
| absent                     | 0 / 0              | 5             | 0.76   | 1.14   |
| rare                       | 3 / 20             | 23            | 0.84   | 2.97   |
| dense, `limit=20`          | 1,740 / 8,685      | 138           | 0.90   | 1.27   |
| rare here, dense elsewhere | 3 / 3,262          | 21            | 0.79   | 3.19   |

Each search filters on the locator's scope as a keyword term before it matches
words, so the case the graph finds hard costs no more than a rare word. Without
the index sort the dense search iterated 7,356 docs instead of 138. The index
took 4.1 MB (about 414 bytes a record). Writing 500 records at a time cost 2.1
ms a record with `refresh: "wait_for"` and 0.07 ms with `refresh: false`; one
record at a time with `"wait_for"` waits out the refresh interval, about a
second. The two containers shared one virtual machine, so p95 is noisy, and the
timings are a local network hop, not a deployed one.

### Ranked orders, measured

The same two fixtures, each search asked in URI order and in both ranked orders,
URIs only, same `limit`. Each record carries an `updatedAt` that is its time and
not its text. The roles: absent (no record says it), rare (3 of the owner's
records), dense (most of the owner's records, `limit=20`), and rare here, dense
elsewhere (3 or fewer of the owner's records, thousands of the others').

Elasticsearch 8.15, 10,000 records, the owner holding 2,000, 100 runs each:

| search                     | matches here | order     | docs iterated | engine searches | p50 ms | p95 ms |
| -------------------------- | ------------ | --------- | ------------- | --------------- | ------ | ------ |
| absent                     | 0            | URI       | 4             | 1               | 0.56   | 0.61   |
|                            |              | relevance | 4             | 1               | 0.65   | 0.76   |
|                            |              | recent    | 4             | 2               | 1.10   | 1.25   |
| rare                       | 3            | URI       | 22            | 1               | 0.59   | 0.67   |
|                            |              | relevance | 22            | 1               | 0.67   | 0.79   |
|                            |              | recent    | 22            | 2               | 1.14   | 1.28   |
| dense, `limit=20`          | 1,740        | URI       | 136           | 1               | 0.68   | 0.78   |
|                            |              | relevance | 7,354         | 1               | 0.89   | 1.07   |
|                            |              | recent    | 7,354         | 1               | 1.00   | 1.21   |
| rare here, dense elsewhere | 3            | URI       | 20            | 1               | 0.60   | 0.69   |
|                            |              | relevance | 20            | 1               | 0.64   | 0.74   |
|                            |              | recent    | 20            | 2               | 1.13   | 1.23   |

Ranking gives up the index sort: a dense page iterates every match (7,354 docs
against 136), yet stays under a millisecond and a half. `recent` asks twice when
the docs with a time run out before the page fills (then those without one). A
first cut that scored relevance with a `script_score` counting each doc's words
took 13.8 ms p50 on the dense search; keeping `brevity` at write time made it
0.89 ms.

Neo4j 5 Community, 10,000 records of about 29 distinct words, the owner holding
2,000, 60 runs each:

| search                     | matches here / all | order     | db hits | p50 ms | p95 ms |
| -------------------------- | ------------------ | --------- | ------- | ------ | ------ |
| absent                     | 0 / 0              | URI       | 1       | 6.0    | 14.8   |
|                            |                    | relevance | 1       | 1.6    | 3.7    |
|                            |                    | recent    | 1       | 2.7    | 6.2    |
| rare                       | 3 / 3              | URI       | 18      | 2.1    | 4.1    |
|                            |                    | relevance | 30      | 2.0    | 3.2    |
|                            |                    | recent    | 24      | 1.5    | 3.1    |
| dense, `limit=20`          | 1,905 / 9,480      | URI       | 69      | 1.4    | 2.9    |
|                            |                    | relevance | 13,529  | 12.4   | 20.0   |
|                            |                    | recent    | 9,719   | 6.5    | 10.9   |
| rare here, dense elsewhere | 2 / 3,994          | URI       | 8,771   | 6.6    | 11.4   |
|                            |                    | relevance | 4,014   | 4.4    | 8.8    |
|                            |                    | recent    | 4,010   | 4.3    | 7.3    |

The graph pays for ranking on dense words: every match is read and scored before
the first row is answered (200 times the db hits, 9 times the time). On the
graph's weak case a ranked search is cheaper than URI order: it walks the
owner's 2,000 docs once, where URI order walks a page and then reads the word's
every edge. The absent row's spread is noise: it costs one db hit in every
order.

Wall times are a local container on one virtual machine; compare rows within a
table, not across them.

FTS5 was measured inside a Durable Object, in rows read
([`../durable/README.md`](../durable/README.md#by-order)): 40,000 records in 20
places, one read with a locator per place, `limit=5`. A keystroke of one letter
read 2,084 rows in URI order, 81,635 by `relevance` and 1,711 by `recent`; of
two letters, 6,458, 42,912 and 2,474. `relevance` reads every candidate, as on
the other engines. `recent` does not: the index keeps each record's time in an
index of its own, latest first under each scope entry, and a page is found by
walking it until it is full, or by the engine when few records hold the word.
Keeping the time costs one row written per new record.

### Omnibar

An omnibar sends one `read` per keystroke, holding one search locator per grant
the user's key holds, each with `limit=5`. `tests/search-omnibar-measure.ts`
measures every way of answering on one fixture. The 16,302-record fixture above
is not in this repository, so this one is built to its description: 16,302
records under one org. One tenant holds 5,000 records (2,000 notes, 3,000
events) and 3,000 sibling leaves of its events that no search reads. Each of 40
other members holds 200 (80 notes, 60 events, 60 sibling leaves), and a shared
folder holds 302. Words are drawn as in the other measures, with a person's name
in every note and event and a date in each.

- **Batches.** One locator is the tenant's notes. Five add the tenant's events,
  the shared folder, a glob over the whole org, and one other member's notes.
  Twenty and fifty add other members' notes and events.
- **Typing.** Each keystroke adds a letter, in four roles: a name (`G` …
  `Gesum`), a topic then a name (`s` … `stos Ga`), a date (`2` … `2026-03`), and
  a word that 3 of the tenant's notes say and about half of everyone else's
  notes say (`q` … `quorvex`: rare here, dense elsewhere).
- **Runs.** Each run types the whole sequence, one read per keystroke: 30 runs
  after 3 to warm. Rows are asked for (`format=records` on the templates). Every
  answer was checked against `matches` before it was timed.
- **Where it ran.** Scan, FTS5 and postings ran in the measuring process over an
  in-memory SQLite store, as inside a Durable Object. Elasticsearch 8.15 and
  Neo4j 5.26 ran in local containers on one virtual machine, over HTTP on the
  loopback address, and read their rows from the same SQLite store. The
  Elasticsearch cluster was shared with other agents' runs, so its p95 may carry
  their load.

p50 / p95 ms per keystroke, typing a name. `*` marks a p95 above 50 ms, a line
proposed for an omnibar, not a requirement anyone set. FTS5 is shown without
prefix lists and with `prefixes: [1, 2, 3]` (see
[OPERATING](OPERATING.md#short-searches)); postings use heads 1, 2, 3 and
whole-word lists, under one partition per org.

| way of answering            | locators | `G`         | `Ge`        | `Ges`       | `Gesu`      | `Gesum`     |
| --------------------------- | -------- | ----------- | ----------- | ----------- | ----------- | ----------- |
| scan                        | 1        | 0.2 / 0.2   | 0.6 / 0.6   | 3.4 / 3.6   | 5.0 / 5.5   | 4.9 / 5.2   |
| scan                        | 5        | 0.9 / 1.0   | 3.1 / 3.3   | 14.7 / 15.9 | 18.9 / 20.5 | 18.9 / 20.8 |
| scan                        | 20       | 4.6 / 5.4   | 9.9 / 11.3  | 23.6 / 27.1 | 28.2 / 31.9 | 27.7 / 31.0 |
| scan                        | 50       | 10.9 / 11.5 | 21.7 / 23.2 | 39.7 / 42.5 | 44.3 / 48.6 | 44.2 / 46.0 |
| FTS5                        | 1        | 0.7 / 0.8   | 0.3 / 0.4   | 0.3 / 0.4   | 0.1 / 0.2   | 0.1 / 0.2   |
| FTS5                        | 5        | 3.7 / 3.9   | 1.9 / 2.2   | 2.0 / 2.1   | 1.3 / 1.4   | 1.3 / 1.4   |
| FTS5                        | 20       | 14.8 / 19.3 | 4.8 / 7.4   | 3.0 / 4.1   | 2.2 / 3.2   | 2.2 / 2.8   |
| FTS5                        | 50       | 35.4 / 36.3 | 10.3 / 10.8 | 4.7 / 5.2   | 3.7 / 4.2   | 3.7 / 4.1   |
| FTS5, `prefixes: [1, 2, 3]` | 1        | 0.2 / 0.2   | 0.2 / 0.3   | 0.3 / 0.7   | 0.2 / 0.4   | 0.2 / 0.3   |
| FTS5, `prefixes: [1, 2, 3]` | 5        | 0.8 / 0.9   | 1.2 / 1.3   | 1.8 / 2.0   | 1.3 / 1.4   | 1.3 / 1.6   |
| FTS5, `prefixes: [1, 2, 3]` | 20       | 3.0 / 3.8   | 2.5 / 3.1   | 2.6 / 3.1   | 2.2 / 2.6   | 2.2 / 2.7   |
| FTS5, `prefixes: [1, 2, 3]` | 50       | 8.0 / 9.0   | 5.9 / 6.7   | 4.3 / 4.9   | 4.1 / 4.7   | 4.1 / 4.4   |
| postings                    | 1        | 0.2 / 0.3   | 0.2 / 0.3   | 0.2 / 0.3   | 0.3 / 0.4   | 0.3 / 0.4   |
| postings                    | 5        | 1.0 / 1.2   | 1.0 / 1.8   | 0.8 / 0.9   | 1.0 / 1.0   | 0.9 / 1.0   |
| postings                    | 20       | 5.2 / 6.7   | 3.9 / 4.8   | 2.1 / 3.7   | 2.2 / 2.8   | 2.2 / 4.0   |
| postings                    | 50       | 12.2 / 16.8 | 8.9 / 13.9  | 4.4 / 7.9   | 4.2 / 5.7   | 4.0 / 5.8   |
| Elasticsearch               | 1        | 0.9 / 1.2   | 0.9 / 1.3   | 0.9 / 3.7   | 0.9 / 1.1   | 0.9 / 1.1   |
| Elasticsearch               | 5        | 1.3 / 1.8   | 1.4 / 1.7   | 1.2 / 1.5   | 1.1 / 1.7   | 1.1 / 1.8   |
| Elasticsearch               | 20       | 4.0 / 5.8   | 3.3 / 4.5   | 2.2 / 3.0   | 2.0 / 2.7   | 2.0 / 2.6   |
| Elasticsearch               | 50       | 9.4 / 11.0  | 7.2 / 10.6  | 4.3 / 9.0   | 3.7 / 5.2   | 3.5 / 4.4   |
| Neo4j                       | 1        | 2.3 / 3.4   | 1.9 / 2.4   | 1.7 / 2.6   | 1.8 / 2.9   | 1.7 / 2.4   |
| Neo4j                       | 5        | 1.9 / 2.7   | 3.7 / 6.3   | 1.7 / 2.6   | 1.6 / 2.5   | 1.5 / 2.2   |
| Neo4j                       | 20       | 3.8 / 5.1   | 6.0 / 8.9   | 3.6 / 4.4   | 3.1 / 4.6   | 2.9 / 3.8   |
| Neo4j                       | 50       | 6.0 / 7.3   | 8.8 / 10.8  | 6.6 / 8.4   | 5.2 / 6.1   | 5.3 / 6.1   |

At 50 locators, the costliest keystroke of each other role: p50 / p95 ms, rows
answered, and what was examined. For scan, FTS5 and postings that is SQLite rows
read; for Elasticsearch, docs its queries iterated (profile API); for Neo4j, db
hits (`PROFILE`).

| way of answering            | 1 letter (`s`)                | dense word (`2026`)           | two words (`stos Ga`)      | rare here, dense elsewhere (`quorvex`) |
| --------------------------- | ----------------------------- | ----------------------------- | -------------------------- | -------------------------------------- |
| scan                        | 9.9 / 10.6; 250; 1,434        | 9.0 / 10.1; 245; 968          | 68.5 / 76.2\*; 17; 14,702  | 73.5 / 78.3\*; 123; 15,666             |
| FTS5                        | 63.2 / 65.7\*; 250; 2,795     | 42.8 / 45.3; 245; 3,765       | 14.5 / 15.0; 17; 104       | 16.8 / 19.7; 123; 6,216                |
| FTS5, `prefixes: [1, 2, 3]` | 8.0 / 9.1; 250; 2,795         | 42.7 / 45.2; 245; 3,765       | 4.3 / 4.8; 17; 104         | 16.7 / 18.0; 123; 6,216                |
| postings                    | 10.7 / 15.7; 250; 1,132       | 12.1 / 14.3; 245; 1,128       | 40.3 / 54.0\*; 17; 3,618   | 6.4 / 8.3; 123; 562                    |
| Elasticsearch               | 10.8 / 12.9; 250; 350 docs    | 7.2 / 9.4; 245; 689 docs      | 4.4 / 7.3; 17; 69 docs     | 5.2 / 9.1; 123; 420 docs               |
| Neo4j                       | 6.3 / 7.9; 250; 5,451 db hits | 24.7 / 32.1; 245; 44,878 hits | 6.4 / 8.8; 17; 14,057 hits | 11.7 / 16.8; 123; 20,772 hits          |

Over every keystroke and batch size measured, these crossed 50 ms p95:

- **scan**: the rare-here word from 5 locators up (60.0 to 73.5 ms p50), and
  `stos Ga` at 20 and 50. A word few records in a region hold has the scan read
  the whole region: 15,666 rows for `quorvex` at 50 locators.
- **FTS5 without prefix lists**: one letter (`s`, and the `0` of `2026-0`) and
  the dates at 50 locators. With `prefixes: [1, 2, 3]` nothing crossed it; the
  costliest keystroke was a dense 4-letter word, `2026` (42.7 / 45.2 ms at 50),
  which the prefix lists do not reach.
- **postings**: `stos G` and `stos Ga` at 50 locators (59.4 and 54.0 ms p95). A
  4-letter word is longer than its longest head, and the whole-word lists are
  read only for a search over a whole partition, so under one member's folder it
  is read from its 3-letter head list and checked against leaves.
- **Elasticsearch and Neo4j**: nothing. Elasticsearch's costliest keystroke was
  8.3 / 13.4 ms, Neo4j's 30.0 / 44.3 ms (`2` at 20 locators).

Neo4j's costliest case here is a dense word under a small folder, not the
rare-here word. The shared folder holds 302 docs and none is dated. The walk
passes 256 of them without a match and then goes on from the words, which reads
every edge of `2026`: 44,878 db hits for 50 locators.

Two changes came out of this measure, each checked by `searchConformance`.

- **Neo4j** (`neo4j.ts`). Its plan is cached per size of the batch, and for a
  batch of one the planner met `USING INDEX` with a scan of every word; the
  seeks now say `USING INDEX SEEK`. Each term's edge count is now read once per
  round for the whole batch, where it was read once per locator. Before and
  after, db hits and p50 / p95 ms:

  | keystroke                                      | before               | after               |
  | ---------------------------------------------- | -------------------- | ------------------- |
  | `Gesum`, 1 locator                             | 15,660; 7.6 / 10.1   | 185; 1.7 / 2.4      |
  | `quorvex`, 1 locator (rare here)               | 35,028; 9.9 / 16.9   | 3,973; 4.5 / 6.1    |
  | `G`, 50 locators                               | 83,372; 16.9 / 19.1  | 4,041; 6.0 / 7.3    |
  | `s`, 50 locators                               | 167,592; 30.7 / 37.9 | 5,451; 6.3 / 7.9    |
  | `stos G`, 50 locators                          | 96,590; 19.7 / 27.3  | 15,152; 6.9 / 9.8   |
  | `2`, 5 locators (the dense word, small folder) | 51,092; 21.5 / 29.2  | 57,861; 24.6 / 41.8 |

  The last row is the dense word under a small folder, which this change does
  not reach. Its second round asks about one locator, and profiled alone after
  the change that round read 49,369 db hits once and 59,963 another time: the
  plan Neo4j keeps for it varies. On the graph's own measure above (10,000
  records), single searches read the same db hits as before, and the ten owners
  in one read 2,277 instead of 2,754.
- **FTS5** (`fts5.ts`). `provisionFtsSearch` takes `prefixes`, the search-word
  lengths FTS5 keeps a prefix list for. It is required, and `[]` keeps none. At
  50 locators, `s` went from 63.2 / 65.7 ms to 8.0 / 9.1, and `G` from 35.4 /
  36.3 to 8.0 / 9.0. The database holding the index grew from 3.19 to 4.13 MB.

#### Every member as large as the tenant

The same measure with `--org=typical` gives each of the 41 members what the
tenant holds: 328,302 records, 205,302 of them searchable. It ran after both
changes above, with 15 runs per sequence after 3 to warm. Scan and postings were
not run at this size. p50 / p95 ms:

| way of answering            | locators | `G`             | `Gesum`       | `s`             | `stos Ga`       | `2026`          | `quorvex`           |
| --------------------------- | -------- | --------------- | ------------- | --------------- | --------------- | --------------- | ------------------- |
| FTS5                        | 1        | 8.5 / 8.7       | 0.3 / 0.4     | 15.0 / 15.3     | 3.6 / 4.0       | 12.3 / 12.8     | 2.5 / 2.7           |
| FTS5                        | 5        | 42.8 / 44.5     | 4.8 / 7.5     | 93.7 / 96.7\*   | 36.8 / 48.3     | 89.0 / 108.6\*  | 44.7 / 52.9\*       |
| FTS5                        | 50       | 428.1 / 435.0\* | 23.9 / 24.8   | 861.1 / 984.7\* | 212.7 / 256.5\* | 666.6 / 763.5\* | 162.6 / 170.5\*     |
| FTS5, `prefixes: [1, 2, 3]` | 1        | 0.2 / 0.2       | 0.3 / 0.3     | 0.2 / 0.2       | 0.3 / 0.4       | 12.2 / 13.1     | 2.5 / 2.6           |
| FTS5, `prefixes: [1, 2, 3]` | 5        | 1.1 / 1.1       | 4.6 / 4.8     | 1.3 / 1.3       | 5.6 / 5.7       | 87.9 / 104.0\*  | 44.9 / 50.9\*       |
| FTS5, `prefixes: [1, 2, 3]` | 50       | 8.4 / 10.7      | 24.1 / 28.8   | 9.3 / 12.4      | 20.4 / 23.9     | 667.5 / 683.8\* | 163.6 / 199.9\*     |
| Elasticsearch               | 1        | 0.9 / 1.5       | 0.9 / 1.4     | 0.8 / 0.9       | 0.8 / 1.0       | 0.7 / 0.9       | 0.7 / 0.8           |
| Elasticsearch               | 5        | 1.4 / 1.6       | 1.3 / 1.4     | 1.4 / 1.6       | 1.3 / 1.5       | 1.3 / 1.7       | 0.9 / 1.1           |
| Elasticsearch               | 50       | 10.9 / 11.8     | 6.5 / 7.6     | 15.5 / 30.3     | 6.7 / 9.5       | 6.7 / 8.8       | 4.4 / 10.2          |
| Neo4j                       | 1        | 5.8 / 7.4       | 5.1 / 7.6     | 9.1 / 9.4       | 6.9 / 8.1       | 1.1 / 1.3       | 38.7 / 43.5         |
| Neo4j                       | 5        | 4.9 / 6.9       | 8.3 / 11.0    | 8.5 / 10.7      | 11.5 / 16.1     | 365.6 / 427.8\* | 149.4 / 172.0\*     |
| Neo4j                       | 50       | 9.9 / 14.5      | 60.8 / 76.7\* | 13.1 / 14.5     | 80.2 / 94.7\*   | 380.1 / 465.8\* | 1,000.2 / 1,019.2\* |

- **Elasticsearch** grew least: its highest p50 was `s` at 50 locators, 15.5 /
  30.3 ms, and the rare-here word iterated 420 docs at 50 locators, as on the
  smaller fixture. One keystroke had a p95 of 160.8 ms (`stos G` at 20 locators,
  p50 4.6), on the shared cluster.
- **FTS5** with prefix lists kept one- to three-letter words cheap. A word of
  four letters or more was still merged once per locator, and here such words
  are held by tens of thousands of records or more: `2026` took 667.5 ms p50 at
  50 locators, and `quorvex` 163.6. (Answered since by the batch work below.)
- **Neo4j**'s weak case grew with the batch. A locator whose folder does not
  hold a word that is dense elsewhere (another member's events, for `quorvex`)
  walked 256 docs, then read every edge of the word, and each such locator read
  them again: 2,184,204 db hits and 1,000.2 ms p50 for `quorvex` at 50 locators,
  and 822,478 db hits for `2026`. (Answered since by the batch work below.)

#### A batch that shares its work

The search arena (`bench/search-arena`) measured the same thing end to end: one
b3nd node's p95 grew with how many places a person reaches, because FTS5
answered a batch locator by locator and Neo4j read a word's edges once per
locator whose folder lacked it. What changed:

- **FTS5** (`fts5.ts`, "A batch of searches"). A word no prefix list holds was
  merged whole in memory once per locator before the first row came back (about
  12 ms for `2026` at the typical size, however small the scope beside it). Now
  each search word is looked up once per batch in the index's vocabulary
  (`{table}_vocab`, an `fts5vocab` table), and asked by name when it starts at
  most 32 words, which the engine reads lazily and stops at the page. Each round
  of the batch is one statement for every locator's engine side and one for
  their walks (`UNION ALL`), and the rows of every page are one read of the node
  behind. The index's own statements per keystroke went from two per locator
  (about 100 at 50 locators) to 2 to 6; the rest of the statements counted are
  the store's reads of the rows answered. (That was measured on SQLite as it
  ships, which takes a compound of that many terms. A Durable Object takes 5,
  and there a batch statement of more was refused and every search asked alone;
  `batch` is now a required knob, and a round is two statements for every
  `batch` locators. See
  [`../durable/README.md`](../durable/README.md#a-batch-that-fits-the-engine).)
- **Neo4j** (`neo4j.ts`). Each word's edges are read once per round for every
  locator that goes from them, and each doc reached is handed only to the
  locators of its own folder (a `dir` kept on each doc), so a batch of 50 reads
  a word once, not 25 times. A locator whose walk gave way weighs its share of
  that read against the docs left in its range, counted up to 16 pages: fewer,
  and it walks the rest (`rest`); a range longer than that walks twice as far
  each round before it turns to the words.

FTS5 with `prefixes: [1, 2, 3]`, before → after, p50 / p95 ms. The two ran in
one process over one index, keystroke by keystroke in turn (`2026` and `quorvex`
are the words no prefix list holds):

| org size | locators | `G`                       | `Gesum`                   | `stos Ga`                 | `2026`                          | `quorvex`                    |
| -------- | -------- | ------------------------- | ------------------------- | ------------------------- | ------------------------------- | ---------------------------- |
| 16,302   | 1        | 0.2 / 0.5 → 0.2 / 0.6     | 0.2 / 0.4 → 0.2 / 0.7     | 0.2 / 3.9 → 0.3 / 2.8     | 1.3 / 2.3 → 0.4 / 1.0           | 0.2 / 0.7 → 0.2 / 0.5        |
| 16,302   | 5        | 1.2 / 2.3 → 1.2 / 3.7     | 1.8 / 3.8 → 1.9 / 5.0     | 1.2 / 2.2 → 1.3 / 1.6     | 7.4 / 12.7 → 1.9 / 2.2          | 11.8 / 28.9 → 10.5 / 40.6    |
| 16,302   | 20       | 5.5 / 28.2 → 5.6 / 20.4   | 4.2 / 8.0 → 3.5 / 10.0    | 3.0 / 5.2 → 3.1 / 5.1     | 25.1 / 26.6 → 6.2 / 18.6        | 14.1 / 23.9 → 11.7 / 20.1    |
| 16,302   | 50       | 10.7 / 23.6 → 10.8 / 20.3 | 5.4 / 12.3 → 4.4 / 11.5   | 6.1 / 11.9 → 5.8 / 10.8   | 59.3 / 106.1 → 14.2 / 27.0      | 21.9 / 39.1 → 15.5 / 20.0    |
| 328,302  | 1        | 0.3 / 0.7 → 0.4 / 0.8     | 0.4 / 0.6 → 0.3 / 0.8     | 0.4 / 8.3 → 0.6 / 0.7     | 13.8 / 14.8 → 0.3 / 0.6         | 2.8 / 3.5 → 0.2 / 0.3        |
| 328,302  | 5        | 1.3 / 4.2 → 1.4 / 4.5     | 5.6 / 6.3 → 4.1 / 5.0     | 7.0 / 9.2 → 7.3 / 8.5     | 98.0 / 129.5 → 1.9 / 2.7        | 48.7 / 78.6 → 19.9 / 25.1    |
| 328,302  | 20       | 3.9 / 4.1 → 4.1 / 5.4     | 12.4 / 13.2 → 7.7 / 17.3  | 11.3 / 12.1 → 11.3 / 41.9 | 321.8 / 393.7 → 4.6 / 61.1      | 101.7 / 129.7 → 25.2 / 32.5  |
| 328,302  | 50       | 11.1 / 13.4 → 11.6 / 12.8 | 31.5 / 36.8 → 17.8 / 20.2 | 25.3 / 40.0 → 25.2 / 55.5 | 1,064.7 / 1,339.7 → 14.5 / 24.7 | 249.8 / 495.9 → 34.3 / 104.7 |

Without prefix lists, on the 16,302-record fixture at 50 locators: `2026` 54.2 /
88.4 → 13.4 / 37.5, `quorvex` 20.6 / 44.6 → 14.3 / 27.1, `Gesum` 4.7 / 9.8 → 3.9
/ 7.8; one- and two-letter words start more than 32 words each and are asked as
before (`G` 44.6 → 44.3 p50, `s` 79.6 → 80.2). Prefix lists are still what makes
them cheap. Every answer was checked against `matches` before it was timed, and
the rows read were the same within the vocabulary lookups (up to 32 rows per
word). A short prefix whose words are few and rare is merged as before: asked by
name it was slower (`stos Ga` at 50 locators, 5.4 → 15.5 ms p50, before that
rule).

Most of what `quorvex` costs at 5 locators and more is the whole-org glob, which
walks the tenant's 3,000 events and 3,000 notes in URI order to find its 6 rows
(16,400 rows read, before and after).

The machine was loaded throughout (8 cores, load average 10 to 18: the arena's
run, other agents' tests and containers), so p95 is noisy; the before and after
of each cell ran under the same load.

Neo4j at the typical size (328,302 records), db hits and p50 / p95 ms, before →
after. Before ran with the graph and constraints of `c7323b5`; after on a graph
with spaces, filled the same way:

| keystroke | locators | db hits before → after | round trips | p50 / p95 ms before → after       |
| --------- | -------- | ---------------------- | ----------- | --------------------------------- |
| `G`       | 50       | 5,421 → 5,421          | 1 → 1       | 28.5 / 193.7 → 13.3 / 16.7        |
| `Gesum`   | 5        | 17,998 → 10,899        | 2 → 2       | 17.3 / 24.6 → 11.8 / 14.7         |
| `Gesum`   | 50       | 180,071 → 45,622       | 2 → 2       | 158.0 / 335.1 → 32.5 / 36.3       |
| `stos Ga` | 50       | 203,841 → 48,571       | 2 → 2       | 181.0 / 1,127.9 → 35.7 / 54.0     |
| `2026`    | 1        | 22 → 22                | 1 → 1       | 1.8 / 2.7 → 3.0 / 10.2            |
| `2026`    | 5        | 821,623 → 5,951        | 2 → 2       | 703.2 / 1,061.8 → 5.0 / 8.1       |
| `2026`    | 50       | 822,478 → 6,806        | 2 → 2       | 1,300.5 / 7,553.9 → 18.3 / 50.6   |
| `quorvex` | 1        | 80,879 → 6,013         | 2 → 2       | 55.4 / 86.9 → 6.9 / 37.4          |
| `quorvex` | 5        | 323,534 → 44,638       | 2 → 6       | 282.5 / 2,535.7 → 25.7 / 75.4     |
| `quorvex` | 20       | 970,699 → 116,891      | 2 → 6       | 1,800.2 / 13,105.9 → 83.8 / 206.0 |
| `quorvex` | 50       | 2,184,204 → 197,316    | 2 → 6       | 1,000.2 / 1,019.2 → 98.2 / 152.2  |

- `2026` is a dense word under a small folder: the shared folder has 46 docs
  left after its first walk, so it walks them (`rest`) instead of reading the
  word's 200,000 edges.
- `quorvex` at 50: after one walk, 26 locators go from the word in one shared
  read (each folder's 1,744 to 2,744 docs left are more than its share, 40,047
  edges over 26); that round, with the count of each folder's docs left, is
  153,510 of the 197,316 db hits. The whole-org glob takes the 6 round trips: it
  is not one folder, so it does not share, and it walks twice as far each round
  until it has its page.
- One- and two-word names (`Gesum`, `stos Ga`) at 50 locators read their word
  once for the batch where they read it per locator.
- Before at 50 locators for `quorvex` is the figure measured above (the same
  script and fixture). Measured again here it ran the Neo4j container out of
  memory (killed, exit 137) on a virtual machine that other runs shared; the
  container was then started again with a 2 GB heap and a 1 GB page cache, and
  every after figure ran on that. Wall times are noisy under that load; db hits
  are not.

#### Plans compiled inside the deadline

At 5× the arena still saw Neo4j refuse searches at the 2 s deadline (4 partial
and 6 blank of 211 keystrokes). To find out why, its 5× load was replayed in one
process against a Neo4j of its own (2 GB heap, 1 GB page cache): 147,700 records
over five apps, a follower per declaration, eight typists' settled keystrokes
(one in six, as the arena gives each architecture), a write every 250 ms per
app, 120 s, each run on a container made empty and filled by the followers'
sweep. The replay is not in this repo.

Profiled again on their own, the refused reads were cheap: 2 to 5,263 db hits a
statement. Their first statement took 0.2 to 0.9 s and the same one asked again
took 22 to 40 ms. The time went to compiling the statement. `EXPLAIN` of the
search statement on a cleared plan cache took 0.3 to 0.7 s, and asking again 11
to 29 ms. Neo4j caches a plan per size class of each list parameter (`$asks` of
1, of 2 to 10, of 11 to 100; `$terms` the same), so each first batch of a new
pair of sizes compiled again, and every index's statement waited for it. Eight
cold compiles asked at once took 2.6 s each: Neo4j compiles once and makes the
others wait.

The fix puts a round's lists in one map, `$round`, which Neo4j does not size:
one compile serves every batch. Three runs each, before and after taking turns,
load average 11.6 to 16.9 on 8 cores (other agents' work on the machine):

|                                   | before (`7141750`)    | after   |
| --------------------------------- | --------------------- | ------- |
| reads refused after the first 2 s | 2, 1, 2 (of 130 each) | 0, 0, 0 |
| reads refused in the first 2 s    | 8, 2, 8               | 8, 0, 8 |
| p95 from 2 s on, median of runs   | 781 ms                | 241 ms  |
| p95 of complete reads, median     | 752 ms                | 246 ms  |
| p50, median of runs               | 58 ms                 | 43 ms   |

Each read refused after the first second, before, was the first of a new size:
the first search of two words (`mumbrecun vo`, `boouverboun st`) or the first
batch of 100 locators (`bubou`), all its statements waiting 1 to 2 s together.

What is left is the one compile at the start: the first reads after Neo4j starts
all wait for it. `warmNeo4jSearch(executor, space)` asks each statement once for
no locator. On a cleared plan cache, three times each, the first read (6 roots,
one word) took 761 to 2,606 ms without it and 18 to 29 ms after it (the warm-up
itself 1.2 to 1.4 s); a batch of 14 roots and two words, and one of a single
root, then took 15 to 96 ms either way. In the replay, three runs each without
and with it after the fill, taking turns on a quieter machine (load average 5.4
to 7.9): the 8 reads of the first second took up to 1.5 to 2.0 s without it, and
one run refused 7 of them; with it they took up to 175 to 400 ms and none was
refused. p95 went from 1,278 to 170 ms (median of runs); the warm-up itself took
0.8 to 2.6 s. An operator calls it when a fill is done and after each Neo4j
start (see [`OPERATING.md`](OPERATING.md#ranked-orders-and-mounting-neo4j)).

### Filling a new declaration

The arena's fifth app took 1.3 s to be findable on FTS5, 9.6 s on Elasticsearch
and 11.3 s on Neo4j at its default scale, and 6.8, 63.6 and 67.3 s at 5×: each
fill listed every record under the follower's prefix, Elasticsearch took a
delete for every record the declaration did not cover (and kept a tombstone for
each), and Neo4j, one graph for every declaration, swept all of it again.

Now a fill reads the declaration's reach (`coversReach`): each template from its
literal prefix, through a glob of its holes, which the SQLite store answers with
a `LIKE` on the URI column (or, for a glob over the 50 bytes a Durable Object's
`LIKE` takes, with exact tests and a match of its own). A URI the index does not
cover sends nothing to the engine, unless the index held it. Neo4j keeps a space
per declaration, so a new one fills its own and leaves the others alone.

`tests/search-fill-measure.ts`: five apps under
`mutable://app/orgs/{org}/{space}/{app}/{id}`, a fifth of the records each, so
all five share the literal prefix `mutable://app/orgs/`. Four are declared and
filled, then the fifth is, 500 records a run. Before is `feat/search` at
`c7323b5`, after is this code:

| records | engine        | fill ms before → after | records listed   | sent to the engine                                                    |
| ------- | ------------- | ---------------------- | ---------------- | --------------------------------------------------------------------- |
| 50,000  | FTS5          | 1,575 → 820            | 50,000 → 10,000  | 20,000 rows written, both                                             |
| 50,000  | Elasticsearch | 7,608 → 2,617          | 50,000 → 10,000  | 10,000 index + 40,000 delete → 10,000 index; deleted docs 40,000 → 0  |
| 50,000  | Neo4j         | 10,861 → 5,016         | 50,000 → 10,000  | 50,000 rows (the whole graph again) → 10,000 (its own space)          |
| 250,000 | FTS5          | 16,236 → 11,624        | 250,000 → 50,000 | 100,000 rows written, both                                            |
| 250,000 | Elasticsearch | 73,511 → 8,663         | 250,000 → 50,000 | 50,000 index + 200,000 delete → 50,000 index; deleted docs 74,600 → 0 |

FTS5's fill is mostly its own writes, which do not change. Its scope was already
read from the literal head of each entry, so with the apps laid out app first
(`mutable://app/{app}/{org}/{space}/{id}`) it listed 10,000 records before and
after (1,188 and 1,358 ms); the glob is what narrows a shared prefix. The FTS5
runs at 250,000 ran side by side, the rest one after the other, under the load
described above. Elasticsearch was the shared cluster.

## Doors

A search answers inside its locator's literal prefix and nowhere else:
`literalScope(locator)` is that prefix (the text before the first hole or
wildcard; the query string never widens it). A door judges a search the way it
should judge any read, by asking whether that prefix lies under a root it
admits. A hole in the owner's place (`orgs/o/{account}/notes/{id}`) leaves the
org as the prefix, which a door that admits only her root refuses. A door that
reads the owner out of the third segment would have to guess what `{account}`
is; a door that reads the literal prefix does not.

A door needs `literalScope`, and the index a search names (`indexAsked`,
`parseIndexKey`, `isSearch`, `withIndex`), not the code that answers searches.
They are exported on their own, as `@bandeira-tech/b3nd-save/search/door`
(`door.ts`), which imports `text.ts` and nothing else: no store, nothing of Deno
or Node. The same test walks its module graph.

A door that answers a slot itself, and a client that reads one, need what a
refused slot holds: `isSearchRefusal`, `searchRefusal` and the codes
(`SEARCH_REFUSAL_CODES`, `SearchRefusalCode`, `EngineRefusalCode`,
`SearchRefusal`). They are `@bandeira-tech/b3nd-save/search/refusal`
(`refusal.ts`), which imports nothing at all; the same test walks its module
graph too.

`literalScope` narrows what a search reads; it does not decide who may read it.
Who may read what stays the door's job. What each wrapper refuses on its own:

- `ftsSearch` refuses a search whose literal prefix is not under one of its
  `scope` entries. With a scope of `mutable://app/orgs/{org}/{account}/notes/`,
  a search with a hole in the account place has the prefix
  `mutable://app/orgs/o/`, which no entry covers, so it is refused. With a scope
  of `mutable://app/`, the same search is answered, across every account. The
  refusal follows from what was indexed, not from who is asking.
- `searchable` refuses nothing about where a search reaches. It reads through
  the node behind, which answers what that node answers.
- `postingSearch` passes a search its layout does not cover to the node behind,
  where a store refuses it as an unknown param.
- `neo4jSearch` refuses every locator that is not a search, and refuses nothing
  about where a search reaches: one space holds every owner's words, so the
  door's check of each locator's literal prefix is the only wall.

A follower that tails a store's journal ([`../JOURNAL.md`](../JOURNAL.md)) reads
it with a plain listing of the journal's prefix, so the right to tail is the
right to list that prefix, and a door needs no rule of its own for it. A journal
kept per owner, beside the owner's scope, is admitted with the owner's root and
no wider.

A paged search's cursor is the URI of the last row it returned, inside the same
prefix, so a door that checks cursors as URIs under the root admits it. A ranked
cursor is the same URI; the key it carries (`x-after`) is a number.

A search that finds nothing answers an empty page. A search the caller got wrong
(outside an index's scope, no words, too many words) throws `SearchError`, which
carries `code: "INVALID_URI"`, and refuses the whole read: b3nd-core calls those
programmer errors. The two read differently on purpose: a caller learns its
locator was wrong. A node that wants a miss and a wall to read the same, so that
a refusal says nothing about what lies behind it, maps that refusal to an empty
answer at its own door.

A search the node cannot answer now is refused in its own slot instead, and the
other locators of the read answer: an engine that failed (`engine`), the store
that failed to give rows (`store`), a deadline passed (`deadline`), an index not
served or still filling (`unserved`, `filling`). The slot holds
`{ refused: { code, message, waitingOn? } }`, which is never an array, where an
answer always is; `isSearchRefusal(payload)` tells them apart. A node that talks
to an engine outside the process (`elasticsearchSearch`, `neo4jSearch`) takes a
required `deadlineMs`, and aborts the engine's request in flight when it passes.
`ftsSearch` takes one too, and keeps it between SQLite statements, which cannot
be stopped once started. One more code, `spent`, is a door's and not a node's:
what a door that meters searches answers when the asker's allowance is used up.
It is provisional. See [PROTOCOLS](PROTOCOLS.md#a-searchs-answer-or-its-refusal)
for the convention and [OPERATING](OPERATING.md#a-stalled-engine) for what each
node refuses.

## Where an index lives

Not under any root a client lists. Every listing of such a root (a region's
pages, its count, an export) would list the index too. That is wider than the
scope being indexed: an app whose screen lists `apps/app-a/` must not keep the
index of `apps/app-a/events/` under `apps/app-a/.search/`. Postings go under a
root of their own inside the same walls (`<org>/.search/app-a/events`,
`<account>/.search/notes`), and a node that writes them refuses a configuration
that puts them inside a scope it indexes; staying out of the other listed
regions is the protocol's to choose.

## What a protocol's text is

`jsonText` is offered, never assumed, and it is not a recommendation. Measured
on a real app it also takes ids and timestamps, so a one-letter search found
every note. An app says what its records' text is, and returns `""` or `null`
for the leaves that are not records (a status sibling, a link, an aggregate that
repeats its children's text and would match every search).

## More

- [`OPERATING.md`](OPERATING.md): choosing a way to answer, mounting it, filling
  and keeping an FTS5 index, following the store (by observe or by its journal),
  doors, Durable Objects, what to watch.
- [`../JOURNAL.md`](../JOURNAL.md): the change journal a follower resumes from,
  kept as ordinary outputs and read with ordinary listings; which stores can
  carry it, and restart cost measured.
- [`PROTOCOLS.md`](PROTOCOLS.md): saying what a protocol's text is, and testing
  it.
- [`DECLARATIONS.md`](DECLARATIONS.md): an app declares as data what it expects
  indexed, and a reader names that index on the search
  (`x-search.index=name@version`) or is refused; several declarations over the
  same records, sealed records, new versions, declarations added and retired
  while the node runs, and content hashes that keep a version from being
  rewritten.
