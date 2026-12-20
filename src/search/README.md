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
is paged: `[<this locator with cursor=…>, { next }]`.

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

## Who knows a record's text

The protocol, never the store. A store keeps payloads it does not read. A
protocol says what a record's text is with a `TextOf`
(`(uri, payload) => string | null`), and every strategy requires one; none
assumes it. `jsonText` takes the strings and numbers of a JSON payload. `null`
means a search cannot reach the record (a sealed payload): such a record is
never found, which is not the same as it not being there.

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
  whole-segment holes; a search wider than one scope entry is refused.
  `backfillFts` fills an index from what the node already holds, a budget at a
  time. An index made by another layout is refused, not searched.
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
  checked again there, so a row is never a stale copy. `refresh` is the caller's
  choice: `"wait_for"` reads its own writes and costs up to the refresh interval
  per write; `false` is fast and answers late. A lone surrogate in a URI is
  refused (Elasticsearch would store it as U+FFFD).
  `backfillElasticsearchSearch` repairs what the index missed. It has no auth
  and holds every record's words: the rig reaches it, nothing public does.
- **graph** (`neo4jSearch`, `neo4j.ts`): a projection beside the store, not in
  front of it. The URI tree is the graph (`(:Folder)-[:HOLDS]->(:Folder|:Doc)`)
  and each doc says its words (`(:Doc)-[:SAYS]->(:Word)`), folded by `text.ts`
  before Neo4j sees them. It answers which URIs match and reads rows from the
  store it is given. A batch of search locators, one per root a door admitted,
  is one Cypher statement per round. Neo4j compares strings by UTF-16 unit, so
  docs are ordered by `orderKey(uri)`, a spelling with no surrogates whose order
  is code-point order. `backfillNeo4j` repairs a write the store kept and the
  graph missed. It has no auth and holds every record's words: the rig reaches
  it, nothing public does.

Every way that indexes on `receive` (FTS5, postings, Elasticsearch, Neo4j) can
be fed by the writer, which then waits for the index, or by `followStore`
(`follow.ts`), which follows the store's changes and hands them to the index
seconds later, and says how far behind it is (`lag()`). See
[`OPERATING.md`](OPERATING.md#search-nodes-beside-the-store).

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

- `relevance`: one number, `relevance(words, search)` in `rank.ts`:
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

| node                  | relevance                                                                                                                    | recent                                                            | reads per ranked page                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------- |
| `searchable` (scan)   | `relevance` over `words(textOf(…))`: the reference                                                                           | `timeOf` of each row read, with `timeOf` given                    | the whole region, even behind `ordered: true`                 |
| `ftsSearch`           | `relevance` over the words its side table keeps, scored here; FTS5's `bm25()` is not used                                    | refused: the index keeps no time                                  | every candidate FTS5 hands back for the words and scope token |
| `elasticsearchSearch` | the same number in the engine: a `constant_score` of 4096 per whole word, plus a `brevity` field kept at write time; no BM25 | a `time` field (double) kept from `timeOf`, then docs without one | every doc matching the scope filter and word prefixes         |
| `neo4jSearch`         | the same number in Cypher, from the doc's `words` list                                                                       | a `time` property kept from `timeOf`, then docs without one       | every match, from the rarest word or a walk of the range      |
| `postingSearch`       | refused                                                                                                                      | refused                                                           | (postings are read in URI order only)                         |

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

## Doors

A search answers inside its locator's literal prefix and nowhere else:
`literalScope(locator)` is that prefix (the text before the first hole or
wildcard; the query string never widens it). A door judges a search the way it
should judge any read, by asking whether that prefix lies under a root it
admits. A hole in the owner's place (`orgs/o/{account}/notes/{id}`) leaves the
org as the prefix, which a door that admits only her root refuses. A door that
reads the owner out of the third segment would have to guess what `{account}`
is; a door that reads the literal prefix does not.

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
  about where a search reaches: one graph holds every owner's words, so the
  door's check of each locator's literal prefix is the only wall.

A paged search's cursor is the URI of the last row it returned, inside the same
prefix, so a door that checks cursors as URIs under the root admits it. A ranked
cursor is the same URI; the key it carries (`x-after`) is a number.

A search that finds nothing answers an empty page. A search refused (outside an
index's scope, no words, too many words) throws `SearchError`, which carries
`code: "INVALID_URI"` and goes back over b3nd-move as a `400`. The two read
differently on purpose: a caller learns its locator was wrong. A node that wants
a miss and a wall to read the same, so that a refusal says nothing about what
lies behind it, maps that refusal to an empty answer at its own door.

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
  and keeping an FTS5 index, doors, Durable Objects, what to watch.
- [`PROTOCOLS.md`](PROTOCOLS.md): saying what a protocol's text is, and testing
  it.
