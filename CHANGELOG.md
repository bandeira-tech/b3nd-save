# Changelog

## Unreleased

### Added — what an app may count on from any node

- `./node/conformance`: `nodeConformance(subject, clauses)` asks a node, through
  `receive`, `read` and `observe` alone, which of `NODE_CLAUSES` it holds, and
  `unmet(report, needs)` names what an app needs and it lacks. Every backend's
  profile is pinned in `src/node/conformance.test.ts` and tabled in
  `src/node/README.md`.

### Fixed — what that check found

- **`SaveClient`: outputs on one URI in one `receive` apply in order.** Writes
  went to the store before deletes, so `[uri, null], [uri, next]` left the
  record deleted, on every backend.
- **A failure is not a miss.** Elasticsearch, IndexedDB and the filesystem
  answered a failed read, listing or count as `undefined`, `[]` or `0`; SQLite,
  IPFS and S3's custom entities did so for a single record. They throw now, as
  SQLite's listings have since 0.14.0. An entity not provisioned still reads as
  empty. A filesystem delete that fails is reported as failed.
- **Elasticsearch: a URI is its own name.** `#…` was dropped, so `a#b` and `a`
  were one record, and names not ASCII were listed percent-encoded, under URIs
  nobody wrote. **Records whose names hold such characters are stored under a
  new `_id`**: written before, they must be written again to be found.
- **S3: a listing names a record with `_` as written.** Its first `_` came back
  as `://`.
- **Memory: a record is the store's own.** Changing the bytes handed to `write`
  or got from `read` changed the record.

### Changed — search: a declared time and `x-order=recent` agree at mount

A declaration that names a `time` is served with `x-order=recent`; one that
names none refuses it. The two could disagree: a declaration with a time mounted
on an index provisioned without times refused `recent` read by read.

- `declaredSearch` asks the layer of each declaration that names a `time` one
  search in `x-order=recent`, at mount and at `declare`. A layer that refuses
  the order refuses the mount, and the error says what to do (give the layer the
  declaration's `timeOf`; drop an index made without times, provision it with
  `times: true` and fill it). **Breaking for a mount that disagreed**: it threw
  at read time, and now throws when the node is built. The one search is a read
  of the layer: the layer's own `cost` listener is told of it, the node's is
  not, and over an engine that does not answer it takes the layer's deadline.
- `durableSearchNode` given a `timeOf` over an index made without times throws
  when it is built, naming the tables to drop. It used to answer in URI order
  and refuse `recent`.
- `ftsSearch` on its own is as it was: given a `timeOf` over an index made
  without times it answers in URI order and by `relevance`, and refuses
  `recent`.
- `rank.ts` exports `refusesOrder(error, order)`: whether a thrown value is a
  node's refusal of that order.

### Added — search conformance: the cursor slot's shape

`searchConformance` checks the locator of every cursor slot: the path as it was
asked (the template or the glob), `search`, and `x-search.index` (the index the
reader named; with the new option `index`, the default a subject answers unnamed
searches under; none otherwise). Every engine here builds the slot with
`answerPage` and passed unchanged.

### Added — search: `./search/refusal`, the refusal without the stores

`@bandeira-tech/b3nd-save/search/refusal` (`refusal.ts`): `isSearchRefusal`,
`searchRefusal`, `SEARCH_REFUSAL_CODES` and the refusal's types, for a client
that reads a search slot and a door that answers one. It imports nothing;
`light.test.ts` walks its module graph. `./search` exports them still.

### Changed — search: the first round of `x-order=recent` is sized from `limit`

On FTS5, `recent` asked the engine for 16 candidates and walked 48 records per
search whatever the `limit`; it now starts from `limit + 1` and three times as
many, as URI order does, and its statements are counted in what a read cost. In
a Durable Object, 20 places, `limit=5`, scope given as the places: 755 rows a
keystroke of one letter where it read 1,711. With one scope entry above every
place it can read up to a tenth more on two letters (see
`src/durable/README.md`, "By order").

### Measured — writes landing during searches, and the Durable Object figures again

`tests/durable-measure.ts --phases=amid`: four typists searching twenty places
while one note is saved again every 500 ms, for each way of keeping the index,
in `workerd`. Searches do not move (p50 by 0 to 2 ms). A save is findable by the
next read with `index: "inline"`; following, after 11 to 57 ms at the median and
537 ms at worst (40,000 records, no prefix lists). The rows, bytes, times and
cold-wake figures of `src/durable/README.md` were measured again after the
changes above, at a load average of 3 to 9. The measure's `--wait-while` no
longer counts the measure itself, and takes `--wait-minutes` and
`--wait-except`.

### Fixed — the `workerd` test harness waited forever on a wrapper script

`tests/durable/workerd.ts`, handed `node_modules/.bin/workerd` (a Node script
that starts the binary as a child) as `B3ND_WORKERD`, had its first request
accepted and never answered: the suite waited 16 minutes at no CPU. It now
refuses a path that names a script (or no file) before it starts anything,
saying what to pass, and every request has a bound (`requestMs`, required), so a
runtime that stops answering fails the test that asked. `src/durable/README.md`
says that the `workerd` checks are skipped unless `B3ND_WORKERD` is set, so the
pre-push hook does not cover the engine's own behaviour.

### Added — an index written in the store's own transaction, and an explicit choice of who writes it

How an FTS5 index is kept is now said at every mount. See
`src/search/OPERATING.md#on-a-node-you-already-have` and
`src/durable/README.md#the-node`.

- `indexed(store, options)` (`@bandeira-tech/b3nd-save/search`): a store around
  a store, as `journalled` is. Its write is the store's write and the index's in
  one transaction, the store's own, so a batch's records, whatever else the
  batch holds, and their words land together or not at all, and a write is found
  by the next search. `SqliteStore` gains `writeWith` and `deleteWith`, the seam
  it writes through. `payload` (what of a stored record `textOf` reads) is
  required.
- **Breaking (on these branches only):** `FtsSearchOptions.receive` is required:
  `"index"` (this node indexes what the node behind accepted, in a transaction
  of its own, as before) or `"pass"` (it only reads; the index is written by
  `indexed`, or by a follower). `FtsIndexOptions` is the part of the options an
  index itself needs; `backfillFts` takes it.
- **Breaking (on these branches only):** `durableSearchNode` takes a required
  `index`: `"inline"` (records and index in one transaction; `journal` and
  `follow` are `null`; 6 rows written per new record) or `"follow"` (the journal
  and follower it had; 10 rows). `DurableSearchNode.follower` is `null` with
  `"inline"`.
- Mounting on a node that is already there, over any `SqliteExecutor`: the write
  side where the store is made, the read side around the node. Checked in
  `workerd` over an executor whose transaction is `transactionSync` and nothing
  more (`tests/durable/mount.ts`), with rows that are not the app's records in
  the same batch, a tombstone rewrite, and a declaration with a named decoder.
- Measured in `workerd`, rows written per record: inline 6 new, 4 rewritten, 3
  rewritten to no text, 3 deleted; following 10, 8, 7, 7.

### Fixed — a batch of more than 5 searches ran a refused statement in a Durable Object

Durable Object SQLite takes at most 5 terms in a compound `SELECT`. `ftsSearch`
joined up to 40 searches in one, so there every read of more than 5 locators ran
a statement the engine refused, then asked each search alone: right answers, one
refused statement and two statements per locator instead of two per five. See
`src/durable/README.md#a-batch-that-fits-the-engine`.

- **Breaking (on these branches only):** `FtsSearchOptions.batch` is required,
  with no default: the most searches one statement asks about, 1 to 40
  (`BATCH_STATEMENT`). `ftsSearch` asks the database for a compound of that many
  terms when it is mounted and throws when it is refused. `durableSearchNode`
  sets it to `DURABLE_COMPOUND_SELECT` (5).
- `SearchCost.statementsRefused`: statements the engine refused in a read.
- In `workerd`, 20 locators: 42 statements (1 refused) → 9; 40 locators: 82 →
  17. Rows read are the same. The suite now runs every check over a storage that
  records refused statements, and asserts there are none.

### Changed — an FTS5 search's first round is sized from `limit`

Each locator's first round asked the engine for 16 candidates and walked 48
records whatever the `limit`, so a one-letter keystroke with `limit=5` read
about 86 rows a place. It now asks for `limit + 1` and walks three times as many
(6 and 18 for `limit=5`); a search with no `limit` starts at 16, as before.
Answers are the same (`searchConformance` passes unchanged). Measured in
`workerd`, rows read per keystroke over 2, 5 and 20 places at two sizes: one
letter 35 to 47 % fewer, four letters 6 to 14 % fewer, two letters unchanged (7
to 10 % fewer on the small fixture, within 2 % either way on the large one: a
word neither dense nor rare has both sides double until the engine runs out).
See `src/durable/README.md`. `tests/durable-measure.ts` gains `--phases=rows`
and `--modes=`.

### Added — `spent`, a provisional refusal code for doors

When an asker's search allowance is used up, a door needs something honest for
the slot: a read trimmed or an empty page is a quiet partial answer.
`searchRefusal("spent", message, <when the allowance resets>)` is that answer.
`isSearchRefusal` recognises it. It is **provisional**: the convention's owner
has still to confirm that the code exists and what it is called. Only a door
emits it (no search node does; `EngineRefusalCode` is every code but this one),
and it is never a wall: it states what the service will do for this asker now,
nothing about who may see what, and must never be used for authorization. See
`src/search/PROTOCOLS.md`.

### Added — what one read of a search cost

A door in front of a search node charges the key that asked, and the executor's
meter cannot say whose a statement was: a batch shares its statements. See
`src/search/OPERATING.md#charging-a-read` and `src/search/cost.ts`.

- **Breaking (on these branches only):** `ftsSearch`, `durableSearchNode` and
  `declaredSearch` take a required `cost`: a function told what each read cost,
  or `null` to tell nobody. It is called once per read, answered or thrown,
  after the answer is built and before `read` settles, with the array `read` was
  given, so a door finds whom to charge. A throw or a rejection of the listener
  is dropped; it runs outside the read's deadline.
- The report (`SearchCost`): locators, searches, statements, rounds, rows
  drained, rows read and written (by the driver's count, `null` where it gives
  none, never estimated), records read from the node behind, rows answered,
  elapsed ms, refusals by code, and per search only what is exactly its own
  (rows answered, the code it was refused with).
- `SqliteExecutorResult` gains optional `rowsRead` and `rowsWritten`, the
  driver's own count for a statement; `durableExecutor` fills them from the
  cursor.
- `declaredSearch`'s `layer` is handed the listener to give its strategy; the
  layers' counts of one read are summed into one report.
- Checked in `workerd`: a read's `rowsRead` plus one row per record of its pages
  is what the object's meter counted for it.

### Fixed — long addresses inside a Durable Object

Durable Object SQLite refuses a `LIKE` or `GLOB` pattern over 50 bytes. See
`src/durable/README.md#long-addresses`.

- `SqliteStore`: a listing's glob whose `LIKE` body is over 50 bytes is never
  sent as a pattern (`src/sqlite/like.ts`). The statement asks for the glob's
  literal text with `instr` and the store matches the rows itself, with the
  meaning `LIKE` gives the pattern, paging in URI order. Before, a fill over a
  template with a long literal segment after a hole
  (`…/{org}/u-<64 hex>/notes/{id}`) was refused there as a pattern too complex.
  A shorter glob is one `LIKE`, as before. `status()` no longer makes a `LIKE`
  from the table prefix.
- `durableSearchNode`: a search asked while the follower sweeps is refused in
  its slot (`filling`; `engine`, waiting on `the index's fill`, when the sweep
  is failing) instead of answered from a part-filled index. Before, a sweep
  whose listing was refused never ended and every search answered `[]`.
- Checked in `workerd` and, over a stand-in that refuses what a Durable Object
  refuses, on every run of the unit suite: search conformance in both index
  modes, the journal, `backfillFts` over a template scope, a declaration's fill
  and a `backfillReach` listing, with literal prefixes of 70, 100 and 120 bytes
  and a literal segment of 66 characters after a hole.

### Added — search: `x-order=recent` on FTS5

`ftsSearch` answers `x-order=recent` (latest first by the protocol's `TimeOf`,
records with no time last, ties by URI; paged with `cursor=<uri>&x-after=<key>`)
from an index that keeps times. See `src/search/OPERATING.md`, "Latest first".

- **`timeOf` is required** on `FtsSearchOptions` (`ftsSearch`, `backfillFts`):
  the protocol's `TimeOf`, or `null` for none. **`times` is required** on
  `FtsSchemaOptions` (`ftsSearchSchema`, `provisionFtsSearch`): `true` makes the
  index keep each record's time, `false` keeps none. Neither has a default.
- The time is kept in the record's row of `{table}_docs` (`scope`, `recency`)
  and in one index over it (`{table}_recent`). A page is found by the engine's
  candidates or by a walk of that index, whichever is done first, so `recent`
  reads about what URI order reads: 1,711 rows a keystroke of one letter over 20
  places at 40,000 records, where `relevance` reads 81,635.
- Rows written on Durable Object SQLite: one more per new record, one more per
  rewrite that moves words and time, two per rewrite that moves the time alone,
  none otherwise.
- Each record's time is filed under the scope entry it is in. Give `scope` as
  the prefixes searches start at.
- An index made before, or with `times: false`, is left as it is: it answers in
  URI order and by `relevance`, and refuses `recent` (never answers it in
  another order) until it is dropped, provisioned with `times: true` and filled
  by `backfillFts`. An index that keeps times is marked `FTS_LAYOUT_TIMES` (3)
  and refuses a node with no `timeOf`.
- `durableSearchNode` takes `search.timeOf` (required; `null` for none).
- `searchConformance` passes with `orders: ["relevance", "recent"]` through
  `ftsSearch`, through `declaredSearch`, behind a follower, and through
  `durableSearchNode` in `workerd`.

```ts
// Before
provisionFtsSearch(executor, "t_search", { prefixes: [] });
ftsSearch(records, { executor, textOf, scope, table, deadlineMs });

// After: no time kept, as before
provisionFtsSearch(executor, "t_search", { prefixes: [], times: false });
ftsSearch(records, {
  executor,
  textOf,
  timeOf: null,
  scope,
  table,
  deadlineMs,
});

// After: x-order=recent
provisionFtsSearch(executor, "t_search", { prefixes: [], times: true });
ftsSearch(records, { executor, textOf, timeOf, scope, table, deadlineMs });
```

### Added — search: the definition and the door, without the stores

Two subpaths that import no store and nothing of Deno or Node, for a client and
for a door in front of a search node. See `src/search/README.md`.

- `@bandeira-tech/b3nd-save/search/text` (`text.ts`): `fold`, `words`,
  `parseSearch`, `matches`, `matchesWords`, `relevance` (with `RELEVANCE_WHOLE`,
  `RELEVANCE_WORDS`; moved from `rank.ts`, which exports them still),
  `MAX_TERMS`, `MAX_WORD`, `SEARCH_PARAM`, and `matchRanges(text, search)`:
  where a search's words are in a text as written, for marking it. Exact to the
  written character; `null`, never a wrong range, for a text that cannot be
  traced.
- `@bandeira-tech/b3nd-save/search/door` (`door.ts`): `literalScope`,
  `isSearch`, `indexAsked`, `withIndex`, `parseIndexKey`, `INDEX_PARAM`, moved
  from `locator.ts`, `declared.ts` and `declaration.ts`, which export them
  still.
- `light.test.ts` walks each one's module graph and asserts the files reached.

### Added — a b3nd node inside a SQLite-backed Durable Object

New subpath `@bandeira-tech/b3nd-save/durable`. See `src/durable/README.md`.

- `durableExecutor(storage, meter)`: the `SqliteExecutor` seam over
  `ctx.storage.sql`. A transaction is `transactionSync`; one asked for inside
  one joins it. Each statement's cursor counts (`rowsRead`, `rowsWritten`, what
  a Durable Object is billed by) go to `meter` (required: `null` counts
  nothing).
- `durableSearchNode(options)`: records (`SqliteStore`), a journal, `observe`
  from the journal nudged by the writer's emitter, a follower that keeps an FTS5
  index and saves its position in the object, and `read` answering `?search=`.
  Every knob is required.
- Checked in `workerd`
  (`B3ND_WORKERD=<binary> deno test -A
  src/durable/durable.test.ts`):
  `searchConformance` with and without prefix lists, `observeConformance` over
  the journal in the object, and over the object's RPC stub from a Worker.
- `tests/durable-measure.ts`: rows per keystroke, rows per write, CPU, memory,
  cold wake and deadlines in `workerd`, against one unpaged `fn=find` per place.

### Fixed — a journalled SQLite write of a large batch failed in a Durable Object

`SqliteStore.writeJournalled` wrote a batch's entries in statements of up to
30,000 bound values; Durable Object and D1 SQLite refuse more than 100 ("too
many SQL variables"), so any batch of more than about 30 records failed there.
Entries and trims now go in statements of at most 100 values.

### Added — observe, resumable, and four ways to supply it

`observe` is how a client learns that what it sent has settled, and how a
follower keeps an index in step. It can now resume, inside the grammar, and a
follower no longer knows what supplies it. See `src/OBSERVE.md`.

- The locator `<prefix>**?cursor=<token>` resumes a stream after `<token>`
  (`cursor` is the read parameter `url.ts` already has); `?cursor=` asks for
  "now". In a yielded batch, `<prefix>**?cursor=…` is a resume point and the
  bare `<prefix>**` a gap. A supplier that cannot resume refuses a cursor;
  `SaveClient`'s emitter does. Asking for the next batch acknowledges the last
  (new subpath `@bandeira-tech/b3nd-save/observe`: `parseObserveLocator`,
  `resumePoint`, `elementOf`, `withObserve`, `observeNudge`, `waiter`).
- Suppliers: `observeJournal` (journal, resumable,
  `@bandeira-tech/b3nd-save/journal`), `observeBySweep` (a listing every
  interval, for stores with no transaction across keys), `observePgChanges` and
  `provisionPgChanges` (a Postgres logical replication slot through a `pgoutput`
  publication of `uri`). Nudges that wake a supplier early: `observeNudge`,
  `dataVersionNudge` (SQLite), `pgListenNudge` (Postgres `NOTIFY`).
- `observeConformance` (`@bandeira-tech/b3nd-save/observe/conformance`) holds
  any supplier to its declared guarantee (`live`, `heartbeat`, `resumable`): no
  change missed across stops and resumes, a gap where it cannot account.
- `PostgresStore` carries a journal (`writeJournalled`: an advisory lock per
  journal, entries in one `INSERT`), and takes `{ notify }` to `NOTIFY` in the
  journalled write's transaction.
- SQLite `writeJournalled` writes a batch's entries in one statement and trims
  in another: 1.08x plain at 160,000 records, against 1.48x one row at a time
  (same-process A/B, median of 3 rounds); at 16,000 the two cannot be told apart
  (1.51x, 1.55x).
- `tests/observe-measure.ts`: every supplier at 16,000 and 160,000 records.

Breaking, for the prototype on this branch: `followStore` loses `source`,
`mark`/`saveMark` and `journal`; it takes `position: FollowPosition | null`
(`{ resume, sweeping, sweepMark }`) and `savePosition`, and observes `store`.
Attach a journal with `withObserve(node, observeJournal(…))`. `lag()` drops
`source` and `cursor` for `resumable` and `resume`; `sweepCause` is `start`,
`resumed`, `gap` or `resubscribed`.

### Added — a change journal, and a follower that resumes from it

A search follower could only learn of changes through `observe`: one
`SaveClient`, one process, no replay. So it swept the whole prefix on every
start and never saw another process's writes. A store can now keep a journal of
its changes in b3nd's own grammar, and a follower reads it from a cursor.

- `journalled(store, { journals, entry, retain })` (new subpath
  `@bandeira-tech/b3nd-save/journal`): for every write or delete under a
  journal's `scope`, the store also writes an ordinary output at `<prefix><seq>`
  (16 digits, so listing order is sequence order), in the same unit as the
  change. `entry(change)` makes its record from
  `{ seq, uri, op: "write" | "delete" }`; the store encodes nothing. A `{hole}`
  in a scope fills the same hole in the prefix, so one journal per owner sits
  inside the owner's walls. Each journal keeps its newest `retain` entries: the
  call that writes entry `n` deletes entry `n - retain`. A write or delete under
  a journal's prefix is refused. Every knob is required.
- A store carries a journal by implementing `JournalMedium.writeJournalled`,
  which promises one unit, gap-free numbers, and commit order equal to number
  order. `SqliteStore` (one transaction; holds across connections and processes,
  with `BEGIN IMMEDIATE` and `busy_timeout` in the executor) and `MemoryStore`
  (one synchronous section) implement it. `journalled` refuses any other store.
- `tailJournal(node, { prefix, after, limit })` is a read with a cursor,
  `<prefix>?fn=ls&sortBy=uri&cursor=…&limit=…` (`tailLocator`); it says whether
  the page follows on from `after` or the journal let entries go. `journalHead`,
  `journalStart`, `seqKey`, `seqOf`, `headLocator` beside it.
- (Superseded above by `observeJournal`.) `followStore` took `source: "journal"`
  with `journal: { prefix, changeOf, poll }`, `position` and `savePosition`. It
  tails from the saved cursor and sweeps only the first time, to finish a sweep
  it was stopped in (from the mark to the end, once), when its cursor is older
  than the journal's oldest entry, or when the journal is behind its cursor.
  `lag()` adds `source`, `cursor`, `sweeps` and `sweepCause`.
- Measured with FTS5 on a SQLite file, 100 changes while stopped: a restart read
  282 rows from the journal at 16,000 and at 160,000 records (22 ms, 133 ms),
  against 32,005 and 320,581 rows sweeping (86 ms, 1,611 ms). Journalling cost
  1.96x the write time at 16,000 records, 1.39x at 160,000.
  `tests/journal-measure.ts`.
- `src/JOURNAL.md`: why it stays inside the grammar, which stores can carry it,
  retention, deletes, and doors (the right to tail is the right to list).

Breaking, for the prototype on this branch: `followStore` requires `source`;
existing callers pass `source: "observe"`.

### Changed — search: the last defaults and unbounded waits

- **`deadlineMs` is required on `ftsSearch`** (in `FtsSearchOptions`), as on
  `elasticsearchSearch` and `neo4jSearch`, with the same refusals: searches
  answered keep their answers, the rest are refused with `code: "deadline"`,
  `waitingOn` `FTS5` or `the node behind`. The SQLite seam is synchronous and
  offers no progress handler or interrupt, so the deadline is kept between
  statements: the clock is read before each one and none starts past it, so a
  read overruns by the statement in flight at most. The read of rows from the
  node behind is cut at the deadline itself. A batch keeps what it found in
  early rounds when a dense search is cut. `backfillFts` does not read it.
  `Slots` (`deadline.ts`) gains `overdue()` and `expire(what)` for work a timer
  cannot interrupt.
- **`page` is required** on `searchable` (records asked of the node behind per
  read) and `postingSearch` (keys asked per question), as it already was on
  `elasticsearchSearch` and `neo4jSearch`. Both defaulted to 256; a missing or
  meaningless `page` (not a whole number from 1) now throws when the node is
  made.
- **`neo4jSearch`'s `status()` is bounded by `deadlineMs`.** Its probe
  (`RETURN 1`) had no deadline, so a stalled Neo4j hung every health check. Past
  the deadline it answers `unhealthy`
  (`Neo4j did not answer within the deadline of … ms`) and aborts the probe's
  signal. `within(deadlineMs, work)` in `deadline.ts` is the bound.
- **`elasticsearchSearch`: a failed `_msearch` response refuses its own search
  only.** A response whose hits could not be read (a hit without its sort
  values) threw the whole read; a response with partial hits (`timed_out`, or a
  failed shard in `_shards`) was answered as if whole; a non-2xx `status` with
  no `error` was read as hits. Each now refuses its own search (`engine`, the
  reason in `message`) and the other searches of the `_msearch` answer or go on.
  A request that fails as a whole still refuses every search it held.
  `backfillElasticsearchSearch` throws on such a response.
  `ElasticsearchSearchResponse` gains `status`, `timed_out` and `_shards`.

### Fixed — search: Neo4j compiles a search's plan once, not per batch size

The search arena saw Neo4j refuse searches at their 2 s deadline at 5×. A replay
of that load found the graph reading a few thousand db hits for them; the time
went to compiling the statement (0.4 to 2.6 s). Neo4j caches a plan per size
class of each list parameter, so a first batch of 20 roots, or a first search of
two words, compiled it again inside a read's deadline.

- `neo4jSearch` passes a round's lists (`asks`, `terms`, `byDir`, `wide`) inside
  one map parameter, `round`, which Neo4j does not size: one plan serves batches
  of every size, compiled once while Neo4j runs.
- `warmNeo4jSearch(executor, space)` asks each search statement once for no
  locator, so Neo4j compiles them before readers come. An operator calls it when
  a fill is done and after each Neo4j start; without it the first searches wait
  for the compile.

### Changed — search: batches share their work, fills read what they cover

What the search arena measured: FTS5 answered an omnibar's batch locator by
locator, Neo4j read a word's edges once per locator that went from them, a
declaration's fill read every record in the store, and Neo4j held every
declaration in one graph.

- `ftsSearch` answers a batch with shared work. Each search word is looked up
  once per batch in the index's vocabulary (`{table}_vocab`, FTS5's `fts5vocab`,
  which `provisionFtsSearch` now makes) and asked by name when it starts at most
  `EXPANSION` words, so FTS5 no longer merges a prefix's lists in memory once
  per locator. Each round is one statement for every locator, and the rows of
  every page are one read of the node behind. An index provisioned before is
  refused until `provisionFtsSearch` runs again.
- `neo4jSearch` reads each word's edges once per round for every locator that
  goes from them, handing each doc to the locators of its folder (`dir`, kept on
  each doc). A locator whose walk gave way weighs its share of that read against
  the docs left in its range: it walks the rest when they are fewer, and a long
  range walks twice as far each round before it turns to the words. Walks order
  by `space`, then `key`, the order of the index they seek.
- `neo4jSearch` takes `space` (required): every doc, word and folder carries it,
  so one Neo4j holds an index per declaration, and `dropNeo4jSpace` takes one
  out. The constraints are now per space; `provisionNeo4jSearch` drops the old
  ones. A graph written before holds docs no search reads: wipe it and fill
  again.
- `elasticsearchSearch` and `neo4jSearch` take `covers` (required): a write to a
  URI outside it sends nothing to the engine. Their backfills take a `glob`
  below the prefix, send nothing for what they list and do not cover unless the
  index held it, and Neo4j's writes only what changed.
- `coversReach(covers)` and `scopeReach(scope)` name what a fill lists: each
  template from its literal prefix, through a glob of its holes. `backfillReach`
  walks several of them with one mark, as a follower's runs. `backfillFts` reads
  its scope that way.
- **Refusals in a shared batch.** A failure is refused only in the slots it
  belongs to (`engine`, `store`, `deadline`). FTS5: a word whose vocabulary
  lookup fails refuses the searches that hold it; a shared statement that fails
  is asked again for each search alone, since SQLite does not say which part
  failed; a failed read of every page's rows is read again page by page. Neo4j:
  a round's statement holds every search still going and the shared word reads
  with them, and Neo4j does not say whose part failed, so on a failure each
  search goes on alone and is refused only if its own statement fails, inside
  the same deadline. The deadline covers the shared rounds.
- `searchConformance` also asks batches (`batches`, 12 by default): several
  searches in one read, each paged on its own.

### Changed — search: one locator's failure is that locator's

b3nd-core's `read` answers one slot per locator and leaves what a slot holds to
the client: "anything else … is encoded in the payload per the client's
convention" (`ProtocolRead`). Search now has that convention.

- **A refusal payload.** A search the node cannot answer now is answered in its
  own slot with `{ refused: { code, message, waitingOn? } }`, never an array,
  where an answer always is. Codes: `deadline`, `engine`, `store`, `unserved`,
  `filling`. `isSearchRefusal`, `searchRefusal`, `SearchRefusal`,
  `SearchRefusalCode` and `SEARCH_REFUSAL_CODES` are exported. Documented in
  `PROTOCOLS.md`.
- **What still throws.** A locator the node could never answer as configured:
  the caller's grammar (`SearchError`, `INVALID_URI`: no words, an undeclared
  `x-order`, a malformed `name@version`, `unnamed: "refuse"`, outside an FTS5
  scope, rows with no store) and the operator's mistakes. A plain locator's
  failure throws as before. A refusal is a search slot's convention only.
- **Every node, and `declaredSearch`.** `neo4jSearch` (plain and ranked
  statements apart; URIs answered before rows are read), `elasticsearchSearch`
  (an error in one `_msearch` response refuses that search alone; URIs answered
  before the round's store read), `ftsSearch`, `postingSearch` and `searchable`
  refuse a failing search in its slot. `declaredSearch` refuses an index filling
  (`filling`) or not served, never or retired (`unserved`), in its slot, where
  it threw `SearchError` for the whole read; it reads each layer apart, and a
  layer that throws has its own searches refused (`engine`) unless what it threw
  is `INVALID_URI`.
- **The deadline refuses slots, not the read.** At `deadlineMs`, searches
  already answered keep their answers and the rest are refused with
  `code: "deadline"` and `waitingOn`. `SearchDeadlineError`, added on this
  branch and never released, is gone.
- `searchable` sends the locators it passes through in a read of their own,
  beside the searches' first round, where it sent them in the same read.
- Over b3nd-move HTTP (0.21.0, checked) a refusal is that slot's JSON payload in
  a `200`.
- Not covered: behind a b3nd-core `Rig`, a route whose node throws (cannot be
  reached) still rejects the whole read (`Promise.all`); that is a core change.

### Changed — search: a deadline on engine reads, deleted rows skipped

Measured in the search arena: with Neo4j paused, a read of many locators hung
until the client's 10 s timeout; and FTS5 and Neo4j refused a whole read when a
row they found had been deleted from the store and not yet followed.

- **`deadlineMs` is required** on `neo4jSearch` and `elasticsearchSearch`: the
  most a read may take, its engine rounds and its store read together. Past it
  the read is refused with `SearchDeadlineError` (exported), whose message and
  `waitingOn` name what it waited on (`Neo4j`, `Elasticsearch (index …)`, or
  `the store`). It has no `code`: a node failing, not a refused locator.
- The request in flight is aborted: `Neo4jExecutor.run` and
  `ElasticsearchSearchExecutor.msearch` take a third argument,
  `{ signal?: AbortSignal }`, that fires at the deadline. An executor that
  ignores it is not waited for, and no further round is asked.
- **The whole read is refused, not one locator.** b3nd-core's `read` answers one
  `Output` per locator and has no per-locator failure (`ProtocolRead`: a failure
  throws; `Rig.read`: "every Output is a success"). So one engine's stall or
  throw still fails every locator of the read it was asked in, within the
  deadline now rather than without end. A failure that stays one locator's waits
  on a per-locator error shape in the grammar.
- **`page` is required** on `neo4jSearch` and `elasticsearchSearch`; it
  defaulted to 256. Elasticsearch refuses a `page` above 10,000 rather than
  lowering it.
- **A row the index names and the store no longer holds is skipped** by
  `ftsSearch` and `neo4jSearch`, as `elasticsearchSearch` already did, instead
  of refusing the read as "out of step". The node asks again after it, so a page
  holds `limit` rows when that many follow and its cursor is its last row. A
  search for URIs reads no rows, so it can still name such a URI until the
  delete is followed.
- `postingSearch` skipped such a row but did not ask again: a page whose every
  row was gone ended the paging (`next: null`) with rows still to come. It now
  fills the page as the others do.

Breaking, for the prototype on this branch: every `neo4jSearch` and
`elasticsearchSearch` call needs `page` and `deadlineMs`.

### Added — search: index declarations taken while the node runs

A node that serves many tenants gets index declarations as apps are installed,
so `declaredSearch` now takes them while it runs, not only at mount.

- `declare(d)` adds one. Its index is built by `layer`, put on top of the stack
  and **filling**: writes reach it at once, and a search naming it is refused
  (`SearchError`, `400`) with how far the fill stands, never answered from a
  part-filled index. There is no answer-with-state mode: an unpaged answer has
  no slot to carry it, and a flag a reader can miss is a quiet partial answer.
- `fill(key, run)` runs one step of the fill, `run(from)` being the strategy's
  backfill bound by the operator. The step that answers `mark: null` serves the
  index. While a step runs, writes to URIs the declaration covers wait for it,
  and it waits for writes already going: without that, a step could index a
  record's old text over a write's new text (the conformance check under
  concurrent writes catches it).
- `retire(key)` takes an index out of the stack at once; a reader still naming
  it is refused and told it is retired. It resolves once nothing that began
  before is still using the index.
- `indexes()`, and `status()` (`details.filling`, `details.retired` beside
  `details.indexes`), show each index's state, hash, mark and records.
- **A version is never rewritten.** `declarationHash(d)` is the SHA-256 of the
  declaration's canonical JSON. The node records it in a `ledger` (required:
  `{ recorded(key), record(key, hash) }`) the first time it serves a key, and
  refuses that key with another hash from then on, at mount or at `declare`.

Breaking, for the prototype on this branch: `declaredSearch` is async, takes
`ledger`, and accepts `declarations: []`.

### Added — search: ranked orders, an extension a node declares

A search may ask for `x-order=relevance` or `x-order=recent`. The answer holds
exactly the rows URI order would, in another order; without `x-order` nothing
changes. Any other value is refused, and a node refuses an order it does not
answer (`SearchError`, `400`), so a ranked ask is never answered in URI order.

- Keys depend on the row's record only (`rank.ts`). `relevance` is one number
  every node computes alike:
  `4096 × search words said whole + 4095 − min(distinct
  words, 4095)`. No
  engine's own scoring is used: BM25's corpus statistics move every row's score
  on every write, which a cursor cannot survive. `recent` is the protocol's
  `TimeOf` (`(uri, payload) => number | null`, new, beside `TextOf`), latest
  first, no time last; nodes answer it only when given a `timeOf`, with no
  default and no fallback to a write time.
- A ranked page's cursor is `cursor=<last uri>&x-after=<its key>`. Under
  concurrent writes, a row nobody wrote during the paging is answered exactly
  once; a row written or deleted meanwhile may be missing, or answered once per
  key it held.
- `searchable` (reference, both orders), `elasticsearchSearch` (both; `brevity`
  and `time` fields join the mapping), `neo4jSearch` (both; a `time` property),
  `ftsSearch` (relevance; `recent` refused), `postingSearch` (refuses both).
- `searchConformance` takes `orders` and hands the factory a `TimeOf` too: each
  undeclared order must be refused; ranked pagings must answer the floor's rows
  once each, `recent` in time order, with writes landing between pages.

### Added — search: `?search=` on templates and globs (`./search`)

Finding records by what they say is now one read, carried in the address:
`mutable://app/orgs/o/u1/notes/{id}?search=dent%20tue&limit=20`, or the same on
a glob listing (`…/notes/*?fn=ls&search=…`). Only the matches cross the wire, a
page at a time, in code-point order of URI, each page ending in the usual cursor
slot. A template answers URIs (`format=records` for rows); a listing answers
rows (`format=uris` for URIs).

A record matches when every word of the search starts some word of its text,
compared without case, accents or compatibility forms (`text.ts`). A search with
no words, or more than eight, is refused. What a record's text is comes from its
protocol, as a `TextOf`, which every way of answering requires; `jsonText` (the
strings and numbers of a JSON payload) is offered, never assumed.

`search` is not a read param of `./url`, so a store still refuses it
(`Unknown read param: search`, `INVALID_URI`) instead of answering a whole
region. It is answered by a node put in front of the store, or by a search node
beside it:

- `searchable`: scans the region the locator names, inside the node that holds
  it. Writes nothing. Behind a store that lists in code-point order
  (`ordered: true`) it starts at the cursor and stops at `limit + 1` matches.
- `ftsSearch`: an SQLite FTS5 index beside the store, in the same database (any
  SQLite with FTS5; Durable Objects). Three index rows per new record. A scope
  token per `/`-ended prefix keeps a search to its own prefix, so a node shared
  by many accounts reads only the asker's candidates.
  `provisionFtsSearch(executor, table, { prefixes })` makes its tables;
  `prefixes` (required, `[]` for none) names the search-word lengths FTS5 keeps
  a prefix index for, which makes one- to three-letter searches cheap.
  `backfillFts` fills it from what the store holds, a budget at a time. An index
  written by another layout (`FTS_LAYOUT`) is refused, not searched.
- `indexing` + `postingSearch`: postings kept as plain outputs under a root of
  their own, read by seeking. Any store that lists in order; a client can write
  them under blinded words. Cheapest to read, dearest to write.
- `elasticsearchSearch`: a search node beside the store, over an Elasticsearch
  index (injected executor: `createIndex`, `bulk`, `msearch`). Words are folded
  by `text.ts`, not by an analyzer, so it answers the same rows. A batch of
  searches is one `_msearch` per round. `refresh` is required: read your own
  writes (`"wait_for"`) or write fast (`false`). `provisionElasticsearchSearch`,
  `backfillElasticsearchSearch`.
- `neo4jSearch`: a search node beside the store, over a Neo4j graph of the URI
  tree and its words (injected executor: `run(cypher, params)`). Ordered by
  `orderKey(uri)`, because Neo4j compares strings by UTF-16 unit. A batch of
  searches is one statement per round. `provisionNeo4jSearch`, `backfillNeo4j`.

A search node answers which URIs match and reads rows from the store it is
given, so a row is never a stale copy. It has no auth: only the rig should reach
it. A write it missed is found again after a backfill
(`{ prefix, from, budget }`, resumable by the mark it returns).

- `followStore`: keeps any of these indexes in step by following the store
  instead of indexing on the write path, so writes return as soon as the store
  keeps them and searches answer seconds later. It subscribes to the store's
  `observe` under a prefix, sweeps the prefix with the strategy's backfill from
  its saved mark round to that mark, then hands each change it saw to the search
  node, a `[uri, null]` for a URI that no longer reads. Every knob is the
  caller's: prefix, target, backfill, mark and `saveMark`, batch, retry. `lag()`
  reports changes seen and not yet indexed, the age of the oldest, and how far a
  sweep has got; a change it never observed is not counted. A store here is
  observed only through the `SaveClient` its writers write through.
  `alreadyKept(store, prefix)` lets `ftsSearch` and `indexing` take a follower's
  changes without writing records back to the store. `backfillPostings` fills
  and repairs postings for one index, so postings have a backfill too.

Every one is held to `searchConformance`, a seeded check that writes a random
corpus, rewrites and deletes part of it, and asks random searches over random
templates, globs and pages against the definition in `text.ts`. A door judges a
search by `literalScope(locator)`, the text before its first hole or wildcard,
so a hole in the owner's place cannot widen what it reaches.

Fixed on the way, in the template module the search reads through:

- `nodeKeys` missed a key equal to the prefix it was asked under; it now asks
  for that key in the same read.
- A template without a scheme (`orgs/o/u1/notes/{id}`) was refused; it is now
  routed by its first segment, as the glob grammar routes it (`spellsOutRoute`).

See `src/search/README.md` (what and why, with measurements),
`src/search/OPERATING.md` (running one) and `src/search/PROTOCOLS.md` (a
protocol's text).

### Fixed — a paged listing from the memory store skipped and repeated rows

Stores without an engine to order a listing (memory, and whatever else goes
through `applyReadParams` or the dispatcher's own cursor filter) answered rows
in the order they were written, then cut the next page at "after the cursor" by
`localeCompare`. The two orders disagree, so a page could skip a row and repeat
another: five records written c, a, d, b, e and paged two at a time came back as
c, a, c, d, e. A listing now comes back in one order, URIs by code point
ascending (descending with `sortOrder=desc`), and every cursor is compared in
that order (`compareCodePoints`, `./order.ts`). It is the order SQLite already
answers in, so the stores now agree. `sortBy=uri` and `sortBy=leaf` use it too
in place of `localeCompare`, so `Z` sorts before `a` and `u1` before `u_9`, and
the order no longer depends on the runtime's locale.

### Added — `LocatorError`, a coded error for locators the grammar rejects

`parseUrl` threw a plain `Error` for an unknown read parameter, a wildcard
without `?fn=`, or a value out of range. Over HTTP that reached the caller as a
`500`, although the caller caused it. The seven throw sites now raise
`LocatorError` (exported from `./errors`), as do the dispatcher's refusals of an
unsupported function, an unsupported format and a cursor combined with a page.
It carries `code: "INVALID_URI"`, the string value of b3nd-core's
`ErrorCode.INVALID_URI`. A transport can read the code and answer `400` without
importing this package; b3nd-move does from its next release. Messages are
unchanged, and `LocatorError` is still an `Error`.

### Fixed — `SqliteStore` compares a listing prefix exactly, not as a `LIKE` pattern

`ls`, `find` and `count` matched their prefix with `uri LIKE ? || '%'`. Two
things followed. `LIKE` folds ASCII case in SQLite, so a listing under
`…/Alice/` also returned what was under `…/alice/`. And `LIKE` caps the length
of its pattern: on Cloudflare Durable Object SQLite the cap is about 50 bytes,
so every listing with a longer prefix was refused ("LIKE or GLOB pattern too
complex"). The prefix is now compared with `substr(uri, 1, length(?)) = ?`, and
the direct-children test with `instr`. A `?pattern=` is still a `LIKE`, applied
to the part below the prefix only. Results for prefixes that differ from stored
URIs only by case change: they no longer match. The Postgres store is unchanged;
its `LIKE` is case-sensitive and has no such cap.

### Breaking — a paged listing keeps its rows and its cursor through `SaveClient`

**Code that finds the cursor slot by its empty payload must change.** In 0.14.0
the last row of a listing with `limit=` reached the caller as
`[cursorUri, undefined]`; it is now `[cursorUri, { next }]`, as the store always
answered. A test such as `payload == null && uri.includes("?fn=")` no longer
sees it and takes it for a record. Know the slot by the request instead: when
`limit=` was asked, the last row is the slot. That reads both versions, so it
can ship first.

A listing asked for with `limit=` ends in a cursor slot,
`[cursorUri, { next }]`. `SaveClient.read` did not expect it. With `format=uris`
the page was no longer a list of strings, so it was handed to the mapper as one
record, and `mapToBytes` answered a miss for the whole page. With records, the
rows came back and the slot kept its URI, but the slot was mapped as a row and
its `{ next }` came back undefined: the page could be followed by the slot's
URI, with nothing to say whether it was the last. The slot is now set aside
while the rows are mapped and put back after them, with its URI and its `next`
passed through the mapper's URI mapping. Whether a slot is there is decided from
the request (`limit=` was asked), not guessed from the answer, since a record
may itself be `{ next }`.

### Changed — a `SqliteStore` listing walks only its own part of the table

The exact prefix test cannot use an index, so a listing read from the prefix to
the end of the table. A range on the primary key now stands beside the test:
`uri >= <prefix> AND uri < <the prefix with its last code point incremented>`,
which is where the rows under a prefix start and stop. Two things narrow the
same range. The literal text a `?pattern=` begins with extends the prefix, up to
its first wildcard or ASCII letter (`LIKE` folds ASCII case; a range does not).
A keyset cursor replaces an end of the range instead of being a second
comparison on the same column, so each page seeks to the cursor and does not
re-read the rows before it. Answers are unchanged; a comparison against the
unbounded walk over 1,500 random listings is in `bounded-walk.test.ts`.

The range is only right where the database orders text by code point. SQLite
does in a UTF-8 database and does not in a UTF-16 one, where the upper bound
drops rows. The store asks once, with one `SELECT` that compares two pairs of
characters, and keeps the walk bounded from below only when the answer is no or
the question is refused. `./sqlite/range.ts` holds the arithmetic as pure
functions.

### Fixed — `fn=count` answers a number through `mapToBytes`

`SaveClient.read` handed every non-listing result to `mapper.fromStore` as a
record. A count is a number, so `mapToBytes` read `(n).payload` and answered a
miss: every bytes node advertised `count` in `status().fns` and returned nothing
for it, in process and over every transport. The read path now translates the
URI and passes a numeric payload through. `passThroughRecord` was unaffected.

## 0.14.0 — SQLite `ls`/`find`/`count` raise on executor errors instead of answering empty

### Behavior change — `SqliteStore._ls` / `_count` no longer swallow executor failures

`SqliteStore._ls` ended `catch { return [] }` and `_count` ended
`catch { return 0 }`. Any executor error — a substrate limit, a driver failure,
a refused query — reached the caller as a legitimate empty listing or a count of
zero, indistinguishable from an enumerated region with no rows. In production
this reported a member's populated region as empty (`b3nd`'s own Durable Object
SQLite caps a LIKE/GLOB pattern at 50 bytes; the refused walk answered `[]`).

The contract now: **an executor error raises out of `ls`, `find` and `count`;
only a real enumeration answers empty.** Callers that want empty-on-error own
that policy above the store, where "empty" and "refused" are still
distinguishable. `_readOne` is deliberately unchanged: point reads on
unprovisioned entities keep the documented convention of surfacing as misses.

Pinned by the refusal-contract tests in `src/sqlite/store.test.ts`.

## 0.13.0 — `fn=find` recursive walk, bidirectional `SaveMapper`, cursor-as-trailing-slot

Three breaking changes land together. All ten backends are updated; no data
migration required.

### Breaking — `SaveMapper` becomes a bidirectional codec (commit `328a0fd`)

`SaveMapper` was previously a one-way function `(uri, payload) => EntityRecord`.
It is now an object with two methods:

```ts
interface SaveMapper<TIn = unknown, TOut = TIn> {
  toStore(
    wireUri: string,
    payload?: TIn,
  ): MaybeAsync<{ uri: string; record?: EntityRecord }>;
  fromStore(
    storeUri: string,
    record?: EntityRecord,
  ): MaybeAsync<{ uri: string; payload?: TOut } | null>;
}
```

- **`toStore`** runs on every request going into the store (write, read,
  delete). URI translation and record encoding both live here.
- **`fromStore`** runs on every result coming back out. Returning `null` drops a
  foreign entry (a store URI the mapper does not recognise).

The store never sees wire URIs and never coerces bytes — URI shape choices and
encoding live entirely in the mapper.

**Migration:** replace any `(uri, payload) => record` mapper function with an
object implementing both methods. The two built-in mappers (`passThroughRecord`,
`mapToBytes`) are already updated and cover the common cases.

### Breaking — `fn=ls` and `fn=find` with `limit=` always append a cursor slot

When `limit` is set on a `fn=ls` or `fn=find` request, dispatch now appends ONE
extra `Output` at the tail of the result unconditionally:

```
[cursorUri, { next: "<opaque>" | null }]
```

`next: null` signals the last page (or an empty result); otherwise `next` is the
opaque cursor token for re-issue. The cursor URI is the original locator with
`cursor=<opaque>` set — callers re-issue it as-is via `read([slot.uri])` to walk
the next page.

**Migration:** any code that reads `fn=ls&limit=` results must strip or handle
the trailing slot. The slot is always the last element and its payload is
`{ next: string | null }`.

### New — `fn=find` recursive walk across all ten backends

Every backend now implements a `find` handler. The v2 URL grammar embeds glob
tokens directly in the URI path:

```
mutable://users/**?fn=find          # all descendants under users/
mutable://users/**?fn=find&limit=10 # first page, cursor slot appended
mutable://users/a*?fn=ls            # direct children starting with "a" (ls, not find)
```

Glob tokens:

- `?` — exactly one non-`/` character
- `*` — zero or more non-`/` characters (single segment)
- `**` — zero or more path segments (any depth); **`fn=find` only**

A URI with wildcards requires an explicit `?fn=`. `?fn=ls` rejects `**`;
`?fn=find` requires `**`. Stores that do not advertise `"find"` in
`status().fns` throw on `fn=find` — no silent fall-back through `ls` (§3.5).

| Backend       | `fn=find` implementation                                      |
| ------------- | ------------------------------------------------------------- |
| Memory        | in-process glob filter over the full record map               |
| PostgreSQL    | `LIKE` prefix scan with recursive path match                  |
| SQLite        | same                                                          |
| MongoDB       | `$regex` with `.*` body (deep walk, no segment anchor)        |
| Elasticsearch | Lucene `regexp` on `path.keyword` + native `_count` push-down |
| S3            | `listObjects` prefix scan + JS glob filter                    |
| Filesystem    | `FsExecutor.walkFiles` (recursive `Deno.walk`) + glob filter  |
| IPFS          | full bucket scan + JS glob filter                             |
| LocalStorage  | full prefix scan + JS glob filter                             |
| IndexedDB     | `IDBKeyRange` prefix scan + JS glob filter                    |

`?fn=count` with a `**` glob routes through `find` (or a push-down `COUNT` for
backends that set `pushDownCount: true`) — never silently shallow-counts.

### Dual-accept transition — `?pattern=` is now deprecated

The legacy `?pattern=<glob>` query param still parses and still works, but logs
a one-time deprecation warning per process. Use URI-embedded glob instead.
Removal scheduled one minor version out. Combining URI-embedded glob and
`?pattern=` in the same URL throws.

### New export — `walkViaLs`

`@bandeira-tech/b3nd-save/walk-via-ls` exports a `walkViaLs` helper for callers
that want an in-process recursive walk built on repeated `ls` calls. Useful for
stores that do not implement `find` natively.

---

## 0.12.1 — Push `?sortBy=<field>` down to the query engine

Completes the push-down matrix. The four backends with a real query engine now
translate `sortBy=<field>` directly into their native sort clause:

| Backend       | Push-down                                                |
| ------------- | -------------------------------------------------------- |
| Postgres      | `ORDER BY "<field>" ASC\|DESC`                           |
| SQLite        | same                                                     |
| Mongo         | `options.sort = { [field]: 1 \| -1 }`                    |
| Elasticsearch | `body.sort = [{ "<field>[.keyword]": "asc" \| "desc" }]` |

Each backend gates on `meta.declared.has(sortBy)` so unknown field names fall
through to no-sort instead of SQL-injecting or emitting a backend error.
`sortBy="uri"` continues to sort on the implicit URI / path column.

Elasticsearch picks the sort target based on the field's declared canonical tag
— text-ish (string, base64 bytes, decimal bigint, ISO timestamp) hit `.keyword`
since ES 8+ disables `fielddata` on `text` by default; numeric / boolean fields
sort directly; `json` fields aren't sortable in ES and dispatch's post-sort
handles them as a fallback contract.

Behaviour is unchanged from the caller's perspective — dispatch already handled
`sortBy=<field>` via post-sort in 0.12.0. This is the perf optimisation that
lets indexed backends use their native sort path instead of buffering the full
result into JS first.

### Full push-down coverage — now complete

| Backend                                   | Pattern              | Cursor               | sortBy=<field>     |
| ----------------------------------------- | -------------------- | -------------------- | ------------------ |
| Postgres                                  | SQL `LIKE … ESCAPE`  | `AND uri >/< $N`     | `ORDER BY`         |
| SQLite                                    | same                 | `AND uri >/< ?`      | `ORDER BY`         |
| Mongo                                     | `$regex` on `uri`    | `$gt`/`$lt`          | `$sort`            |
| Elasticsearch                             | Lucene `regexp`      | `bool.must` `range`  | `sort: [...]`      |
| Memory                                    | in-memory            | in-memory            | in-memory          |
| fs / ipfs / s3 / localstorage / indexeddb | dispatch post-filter | dispatch post-filter | dispatch post-sort |

762 unit tests on main.

## 0.12.0 — `?sortBy=<field>` sort by record field

The last standard ReadParams to lift its uri-only restriction. `sortBy` now
accepts any record field name; dispatch post-sorts uniformly so every backend
supports it without per-backend changes:

```
mutable://users/?fn=ls&sortBy=age              # ascending by age
mutable://users/?fn=ls&sortBy=age&sortOrder=desc
mutable://users/?fn=ls&sortBy=name&limit=10
```

`format=uris` with a non-uri `sortBy` still works — dispatch forces
`format=full` in the handler call (records are needed to read the sort key) and
strips back to URIs after sorting. Pagination, pattern, cursor, and projection
all compose with the post-sort.

### Canonical comparator

New `compareSortable(a, b)` in `src/read.ts`:

- numbers / bigints compare numerically
- `Date` via `valueOf()`
- booleans as `false < true`
- strings via `localeCompare`
- `undefined` / `null` sort last
- heterogeneous types fall back to string coercion (never throws)

### Push-down (opt-in for the future)

`ReadHandlers.pushDownSortBy: true` is the opt-in flag, parallel to
`pushDownPattern` / `pushDownCursor`. None of the backends opts in yet — every
backend uses the dispatch-layer post-sort. SQL / Mongo / ES push-down (ORDER BY
column / `$sort` / `sort[]`) can land later as a perf optimisation; the contract
is fixed.

`MemoryStore` (which has its own switch instead of routing through dispatch)
sorts by field explicitly using the same `compareSortable`.

### Read+url?fn surface, every standard param uniform on every backend

```
mutable://users/                              # default fn=ls
mutable://users/?fn=count                      # count
mutable://users/?fn=ls&limit=10&page=2         # page pagination
mutable://users/?fn=ls&cursor=users/b&limit=2  # cursor pagination
mutable://users/?fn=ls&sortBy=age&sortOrder=desc
mutable://users/?fn=ls&pattern=al*             # URI-tail glob filter
mutable://users/?fn=ls&fields=name,age         # record projection
mutable://users/alice?fields=name              # point read + projection
```

### Test coverage

Unit-test count: 754 → 762. New `compareSortable` unit tests covering each type
branch; `applyReadParams` test for `sortBy=<field>`; `MemoryStore` tests for
`sortBy=age` and `sortBy=age&sortOrder=desc`; shared store suite's
`ls throws on unsupported sortBy` test replaced with
`ls accepts sortBy=<field> without throwing` across every backend.

## 0.11.1 — Push `?cursor=…` down to the query engine

The 0.11.0 cursor shipped via a dispatch-layer post-filter so the contract was
uniform across every backend. This patch adds opt-in push-down for the backends
with a real query engine — the cursor combines with the active sort order and
drops straight into their native filter language:

| Backend       | Push-down                                    |
| ------------- | -------------------------------------------- |
| Postgres      | `AND uri > $cursor` (or `<` for desc)        |
| SQLite        | same (`@db/sqlite` parameter binding)        |
| Mongo         | `{ uri: { ..., $gt: cursor } }` (or `$lt`)   |
| Elasticsearch | `bool.must` adding `range` on `path.keyword` |

`count` returns to a native indexed count on these backends instead of the
list-then-length fallback. Backends without a query engine (fs, ipfs, s3,
localstorage, indexeddb, memory) keep the dispatch post-filter — same semantics,
fewer hops.

Backends opt in via `ReadHandlers.pushDownCursor: true` (parallel to
`pushDownPattern`); dispatch inspects each flag per call so the choice is
per-store, not per-URL.

### Full push-down coverage matrix

| Backend                                   | Pattern                           | Cursor                                  |
| ----------------------------------------- | --------------------------------- | --------------------------------------- |
| Postgres                                  | SQL `LIKE … ESCAPE '\\'`          | `AND uri >/< $N`                        |
| SQLite                                    | SQL `LIKE … ESCAPE '\\'`          | `AND uri >/< ?`                         |
| Mongo                                     | `$regex` on `uri`                 | `$gt`/`$lt` on `uri`                    |
| Elasticsearch                             | Lucene `regexp` on `path.keyword` | `bool.must` + `range` on `path.keyword` |
| Memory                                    | in-memory regex on tail           | in-memory `localeCompare`               |
| fs / ipfs / s3 / localstorage / indexeddb | dispatch post-filter              | dispatch post-filter                    |

754 unit tests on main.

## 0.11.0 — `?cursor=…` for stateless pagination

Closes the last standard ReadParams gap. Every backend now honours
`?cursor=<uri>` on `fn=ls` and `fn=count` — returning entries strictly past the
cursor under the active sort order:

```
store://users/?fn=ls&format=uris&limit=2          # users/a, users/b
store://users/?fn=ls&format=uris&limit=2&cursor=users/b
                                                  # users/c, users/d
```

The cursor is just the URI of the last entry from the previous page — no opaque
token format, no server-side state. Works alongside `format`, `fields`,
`pattern`, `sortBy=uri`, `sortOrder`. Combining cursor with `page` throws
(they're alternative pagination modes; the check is enforced in `dispatchRead`
up front).

For `count` with cursor: returns the number of entries past the cursor — the
natural answer to "how many more after this point". Combines with `pattern` for
a filtered remainder count.

### Where it lives

`dispatchRead` handles cursor uniformly so every backend that routes through it
inherits the new behaviour without changes. `MemoryStore` (the only one with its
own switch) honours cursor explicitly via the same `localeCompare` semantics
dispatch uses, keeping the result identical regardless of backend choice.

### Full read+url?fn surface, now uniform across every backend

```
mutable://users/                                  # default fn=ls
mutable://users/?fn=count                          # count
mutable://users/?fn=ls&format=uris&limit=10        # paginated URIs
mutable://users/?fn=ls&pattern=al*                 # URI-tail glob
mutable://users/?fn=ls&fields=name,age             # projection
mutable://users/?fn=ls&cursor=users/b&limit=2      # cursor pagination
mutable://users/alice?fields=name                  # point read + projection
```

### Test coverage

Unit-test count: 730 → 754. The shared store suite gains `ls honours cursor=`
and `ls rejects cursor= combined with page=` cases that run against every
backend; `applyReadParams` gets direct unit tests for the cursor filter and the
combo-throw.

## 0.10.1 — Push `?pattern=…` down to the query engine

The 0.10.0 pattern filter shipped via a dispatch-layer post-filter so the
contract was uniform across every backend. This patch adds opt-in push-down for
the backends with a real query engine — the URL-grammar glob translates directly
into their native filter language and the post-filter is skipped:

| Backend       | Push-down                                            |
| ------------- | ---------------------------------------------------- |
| Postgres      | `uri LIKE $1 \|\| $N ESCAPE '\\'` (`*`→`%`, `?`→`_`) |
| SQLite        | same (`@db/sqlite` parameter binding + `ESCAPE`)     |
| Mongo         | `{ uri: { $regex: '^<prefix><body>$' } }`            |
| Elasticsearch | Lucene `regexp` on `path.keyword`, body spliced in   |

Behaviour is unchanged. `count` returns to a native indexed count on these
backends instead of the list-then-length fallback. Backends without a query
engine (fs, ipfs, s3, localstorage, indexeddb, memory) keep the dispatch
post-filter — same semantics, fewer hops.

Backends opt in via `ReadHandlers.pushDownPattern: true`; dispatch inspects it
per-call so the choice is per-store, not per-URL.

### Helpers added to `src/read.ts`

- `patternToSqlLike(pattern)` — glob → SQL `LIKE` body, with literal `%`/`_`/`\`
  escaped under `ESCAPE '\\'`.
- `patternToRegexBody(pattern)` — glob → regex body without anchors, composable
  into Mongo `$regex` and Lucene `regexp` queries.
- `patternToRegex(pattern)` (existing) now composes `patternToRegexBody` for a
  single source of truth.

Unit-test count: 727 → 730. New `patternToSqlLike` + `patternToRegexBody` unit
tests; the cross-backend `ls/count honours pattern=` cases in the shared store
suite now exercise the push-down path on the four backends that opt in.

## 0.10.0 — `?pattern=…` URI-tail glob filter for ls and count

Closes the remaining read-side parity gap surfaced after 0.9.0. Every backend
now honours `?pattern=<glob>` on `fn=ls` and `fn=count`:

```
mutable://users/?fn=ls&pattern=al*       # alice, albert
mutable://users/?fn=count&pattern=al*    # 2
mutable://users/?fn=ls&pattern=a?ice     # alice
```

### Glob semantics

- `*` matches any run of non-`/` characters
- `?` matches a single non-`/` character
- All other regex metacharacters escaped
- Anchored on both ends; use `*alice*` for substring match

### Implementation

Lives in `dispatchRead`, so all 9 backends that route through it (postgres,
sqlite, mongo, fs, ipfs, s3, elasticsearch, localstorage, indexeddb) inherit the
filter with no per-backend changes. `MemoryStore` (the only backend with its own
switch) filters explicitly via the same `patternToRegex` helper.

Pattern + `limit`/`page` interact correctly: dispatch strips pagination from the
handler call so the backend returns the full sorted result, then filters →
paginates → projects in one pass. `count` with `pattern` routes through
`handlers.ls(format=uris)` and returns the matching length — avoids loading
payloads. Push-down per backend (translating glob to SQL `LIKE` / Mongo regex /
ES regex) is a future optimisation; the contract stays identical.

### Test coverage

Unit-test count: 712 → 727. The shared store suite gains `ls honours pattern=`
and `fn=count honours pattern=` cases that run against every backend, plus
`patternToRegex` / `matchesUriPattern` unit tests.

## 0.9.0 — Native entities everywhere + field projection

Every backend now implements the full `EntityStore` contract natively — no more
bytes-only shim. Each store hosts arbitrary user schemas side-by-side with
`BYTES_ENTITY` and round-trips canonical `TYPE_TAGS`
(string/number/bigint/boolean/bytes/timestamp/json) through whatever storage
shape the medium naturally affords.

### New native-entity backends

| Backend       | Layout                                                                   | Provisioning bookkeeping                           |
| ------------- | ------------------------------------------------------------------------ | -------------------------------------------------- |
| mongo         | one collection per entity, BSON-native typed fields                      | per-entity meta doc with collision signature       |
| sqlite        | one table per entity, columns per declared field                         | live `PRAGMA table_info` shape check               |
| localstorage  | `{prefix}entities/{name}/{uri}` keys, JSON-encoded records               | `{prefix}__meta__/entities/{name}` signature       |
| indexeddb     | `__entities__/{name}/{uri}` storage-key prefix, structured-clone records | `__meta__/{name}` doc in same object store         |
| fs            | `{rootDir}/entities/{name}/` directory, JSON files                       | `{rootDir}/__meta__/entities/{name}` file          |
| s3            | `{prefix}entities/{name}/` key prefix, JSON objects                      | `{prefix}__meta__/entities/{name}` object          |
| ipfs          | per-entity in-memory URI → CID index, JSON-encoded blocks                | in-memory bucket signature                         |
| elasticsearch | `{prefix}_{name}_{protocol}_{host}` per-entity indices, JSON `_source`   | `{prefix}__meta__` index with `{name → signature}` |

(`memory` and `postgres` already shipped native; their pattern set the template
the others mirror.)

All backends follow the meta-handle lifecycle: `entitySupport(schema)` is pure,
`provisionEntity(meta)` is idempotent and throws on same-name-different-shape
collisions, `entityStatus(meta)` checks the medium. Writes/reads/deletes consume
the meta directly.

`status().schema` advertises every provisioned entity as `entity:<name>` across
all backends, so UIs that derive navigation from `rig.status().schema` see the
full set without per-backend special-casing.

### New `?fields=…` read param

The save-layer URL grammar adds `fields` to `ReadParams` — a comma-separated
list of field names to project from each returned record. Applies to `fn=read`
and `fn=ls&format=full`; ignored for `format=uris` / `fn=count` since those
return no record payloads.

```
mutable://users/alice?fields=name,age
mutable://users/?fields=name
```

Unknown projection fields are silently absent — projection is a presentation
directive, not a validation, matching SQL `SELECT` column-list semantics for
missing columns.

Implementation lives in `dispatchRead` so every store routing through that
helper inherits projection without per-backend changes; the memory store (the
only one with its own switch) projects explicitly.

### Test coverage

Unit-test count grew from 541 → 720+. Each new native-entity backend landed with
21–24 entity-targeted tests on top of the 30-test shared bytes suite, covering:
`entitySupport` purity, `entityStatus` collision detection, `provisionEntity`
idempotence and collision-throwing, multi-entity isolation, `BYTES_ENTITY` ×
custom entity coexistence at the same URI, ls/count parity with
limit/page/sortBy=uri/sortOrder/format, strict validation (extra-field error
per-entry), and the natural-failure path against unprovisioned entities.

## 0.8.1 — `SqliteStore.status()` reports provisioned schemas

- `SqliteStore.provisionEntity(meta)` now records `meta.schema.name` when the
  schema is the supported one (`BYTES_ENTITY`); `status().schema` lists every
  recorded entity as `entity:<name>`, mirroring `MemoryStore`.
- Non-bytes schemas remain silently un-provisioned at the storage layer (the
  shim already returns "Unsupported schema" on `write`/`read`) and are
  intentionally omitted from `status().schema` so callers don't think they have
  a usable surface.
- Idempotent — provisioning the same schema twice does not duplicate.

This unblocks UIs (e.g. `b3nd-web-rig`) that build their navigation root from
`rig.status().schema`. Other backends with empty `schema: []` (s3, fs, postgres,
mongo, elasticsearch, indexeddb, localstorage) are unchanged in this release.

## 0.7.0 — Atomic batches, structured errors, streaming payload

Three contract-level changes land together: writes that advertise atomicity
actually enforce it, write/delete failures carry structured `B3ndError` codes,
and `payload` accepts a `ReadableStream<Uint8Array>` in addition to `Uint8Array`
so large objects can flow through fs/s3/ipfs without buffering.

### Breaking — `StoreEntry.payload` widens to a union

- `payload: Uint8Array` → `payload: Uint8Array | ReadableStream<Uint8Array>`
  (`StorePayload` is exported from the root and from
  `@bandeira-tech/b3nd-save`).
- Buffered backends (memory, postgres, sqlite, mongo, indexeddb, localstorage,
  elasticsearch) collect any incoming stream to bytes before storing and still
  return `Uint8Array` on read.
- Streamer backends keep streams end-to-end. `read` on `fs` / `s3` / `ipfs` now
  returns `ReadableStream<Uint8Array>` so large objects never need to fit in
  memory. Callers that want bytes regardless can use the exported
  `toBytes(payload)` helper (or `await new Response(payload).bytes()`).
- `SimpleClient.receive` accepts `Message<StorePayload>[]`;
  `DataStoreClient.receive` accepts `Message<StorePayload | null>[]` (`null`
  still signals delete).

### Breaking — `atomicBatch: true` now means what it says

- `PostgresStore` and `SqliteStore` wrap batch `write` and `delete` loops in the
  executor's `transaction` primitive. The whole batch commits or none of it
  does. On failure every result is `{ success: false }` with the same root-cause
  error.
- Previously these advertised the flag but issued N independent statements with
  no transaction wrapping. UTXO-style message batches relying on the flag could
  observe partially-applied batches on mid-batch failure.
- Backends that don't advertise the flag keep per-entry best-effort semantics —
  unchanged.

### Non-breaking — structured errors on write/delete

- `StoreWriteResult` gains `errorDetail?: B3ndError` (mirrors what
  `DeleteResult` already had). Failures carry `code: "STORAGE_ERROR"`, the
  driver's message, and the failing `uri` when the failure attributes to a
  single entry.
- The `error: string` field stays for human-readable logs; existing consumers
  reading only that field don't break.
- New `storageFailure(err, fallback, uri?)` helper in
  `@bandeira-tech/b3nd-save/shared` translates a thrown executor error into the
  structured shape — backend authors should use it in catch blocks to stay
  consistent.

### Shared helpers added

- `toBytes(payload)` / `toStream(payload)` — payload normalizers.
- `storageFailure(err, fallback, uri?)` — structured-failure builder.

### Notes for backend authors

- The `binaryData` capability flag is gone for good (was already removed in
  0.6.0). Every backend handles bytes; nothing else to advertise.
- The empty-batch case (`write([])` / `delete([])`) now short-circuits to an
  empty result without touching the executor.

## 0.6.0 — `Store` is local; bytes-only payload; drop the JSON envelope

The framework no longer treats `Store` as a core concept. The interface and its
supporting types move into b3nd-save itself; clients (`SimpleClient`,
`DataStoreClient`) are the only seam through which the rest of b3nd sees
storage. Companion release: `@bandeira-tech/b3nd-core@0.18.0` (which removes
`Store` / `StoreEntry` / `StoreWriteResult` / `StoreCapabilities` from
`b3nd-core/types`).

### Breaking — `Store` types move out of core

- `Store`, `StoreEntry`, `StoreWriteResult`, `StoreCapabilities` are now defined
  in `src/types.ts` of this package and re-exported from the root. Imports that
  came from `@bandeira-tech/b3nd-core/types` need to switch to
  `@bandeira-tech/b3nd-save` (or `@bandeira-tech/b3nd-save/clients` for the
  client-side).
- Bumps the core dep to `^0.18.0`.

### Breaking — bytes-only payload

- `StoreEntry.payload: Uint8Array` (was `StoreEntry.data: unknown`). The `Store`
  is mechanical byte storage — no JSON, no envelope walker, no kind
  discriminators. Higher layers own serialization.
- Each backend uses its most natural byte primitive:
  - **Postgres** — `BYTEA` column.
  - **SQLite** — `BLOB` column.
  - **MongoDB** — BSON `Binary`.
  - **Filesystem** — raw file bytes (`.bin` extension).
  - **S3** — raw object body with `application/octet-stream` content type
    (`.bin` key suffix).
  - **IPFS** — raw block bytes.
  - **Elasticsearch** — base64 string in a regular field (ES has no native
    `_source`-round-tripping binary type).
  - **LocalStorage** — base64 string.
  - **Memory** / **IndexedDB** — `Uint8Array` directly (native).
- Schema versions: PostgreSQL → `v3.0.0`. SQLite schema reshaped to a single
  `payload BLOB NOT NULL` column.

### Breaking — `src/shared/binary.ts` removed

- The recursive `__b3nd_binary__` JSON envelope walker (`encodeBinaryForJson` /
  `decodeBinaryFromJson`) is gone. Callers who need to round-trip JSON through
  the store should encode/decode themselves (e.g.
  `TextEncoder().encode(JSON.stringify(...))`).
- The root `* as shared` namespace re-export is dropped. The `/shared` subpath
  stays for the backend-author helpers (`dispatchRead`, `validateReadParams`,
  `applyReadParams`).

### Breaking — `StoreCapabilities.binaryData` removed

- Every backend handles bytes now, so the flag conveyed nothing.

### Tooling

- Test-only `JsonClient` helper in `tests/helpers/json-client.ts` — wraps a
  bytes-only client with JSON encode/decode for integration tests that want to
  keep arbitrary-shape payloads. Not exported from the package; production code
  should encode/decode on its own terms.

## 0.5.0 — Rename to `@bandeira-tech/b3nd-save`, `src/` layout, zero built-in protocols

Public-release preparation. The package is renamed from `b3nd-stores` to
`b3nd-save` to reflect what it actually covers — not just stores, but the whole
data-saving layer: backends, Store→Client adapters, the URL-based backend
factory, and the shared helpers backend authors need to stay on contract.

### Breaking — package rename

- `@bandeira-tech/b3nd-stores` → `@bandeira-tech/b3nd-save`. Update every import
  path: `jsr:@bandeira-tech/b3nd-stores/postgres` becomes
  `jsr:@bandeira-tech/b3nd-save/postgres`, and so on.

### Breaking — layout

- All module source moved under `src/`. The published export map is unchanged in
  shape except for the renames below; consumers who use the documented subpaths
  (`/postgres`, `/mongo`, …) are unaffected by the move itself, only by the
  package rename.

### Breaking — export renames

- `/adapters` → `/clients`. `SimpleClient` and `DataStoreClient` move to
  `@bandeira-tech/b3nd-save/clients`. The reframing: these are _clients_ that
  turn `ProtocolInterfaceNode` actions into Store actions, not generic
  "adapters."
- `_shared` (internal) is promoted to public as `/shared`. Backend authors
  building a custom `Store` should import `encodeBinaryForJson`,
  `applyReadParams`, `dispatchRead` from there to stay consistent with the
  contract every built-in backend follows.

### Breaking — MemoryStore now follows the shallow ls/count contract

- `MemoryStore.read` with `fn=ls` and `fn=count` is now **shallow direct-leaves
  only**, matching every other backend in this package. Previously it walked
  recursively. Code that relied on the deep walk must call `ls` per level to
  recurse.
- `MemoryStore` now runs against the same shared test suite as every other
  backend; the contract is enforced uniformly across all ten implementations.

### Breaking — factory has no built-in protocols

- `memory://` is no longer a built-in scheme in the factory. Every backend,
  memory included, registers via `BackendResolver[]`. Apps that relied on
  `createStoreFromUrl("memory://...")` working out-of-the-box must now pass a
  memory resolver alongside their other backends.
- `getSupportedProtocols()` returns only what the caller registered.
- The factory itself no longer imports `MemoryStore`, so consumers using only
  `/factory` no longer pay the memory backend's footprint.

### New — root export

- `import { postgres, clients, factory } from "@bandeira-tech/b3nd-save"` now
  works. The root barrel re-exports every subpath as a namespace — convenient
  for discoverability. Footprint-aware consumers should keep using the narrow
  subpath imports; the namespaced barrel is opt-in.

### Migration

```diff
- import { PostgresStore } from "jsr:@bandeira-tech/b3nd-stores/postgres";
- import { SimpleClient } from "jsr:@bandeira-tech/b3nd-stores/adapters";
- import { createStoreFromUrl } from "jsr:@bandeira-tech/b3nd-stores/factory";
+ import { PostgresStore } from "jsr:@bandeira-tech/b3nd-save/postgres";
+ import { SimpleClient } from "jsr:@bandeira-tech/b3nd-save/clients";
+ import { createStoreFromUrl, type BackendResolver } from "jsr:@bandeira-tech/b3nd-save/factory";
+ import { MemoryStore } from "jsr:@bandeira-tech/b3nd-save/memory";
+
+ const memoryResolver: BackendResolver = {
+   protocols: ["memory:"],
+   resolve: () => new MemoryStore(),
+ };
+ const store = await createStoreFromUrl("memory://", { backends: [memoryResolver] });
```

## 0.4.0 — Absorb `MemoryStore`, Store→Client adapters, and the backend factory

Cross-repo move from `@bandeira-tech/b3nd-core`. After this release,
`b3nd-stores` is the single home for Store implementations _and_ the adapters
that put them behind `ProtocolInterfaceNode`.

### New exports

- **`/memory`** — `MemoryStore`. Recursive in-memory reference Store. Tenth
  backend; deliberately the only one not following the shallow ls/count contract
  (see README).
- **`/adapters`** — `SimpleClient`, `DataStoreClient`. The Store→Client adapter
  classes formerly in `@bandeira-tech/b3nd-core`.
- **`/factory`** — `createStoreFromUrl`, `createClientFromUrl`,
  `createStoreResolver`, `createClientResolver`, `getSupportedProtocols`,
  `BackendResolver`, `BackendFactoryOptions`, `StoreClientConstructor`. Backend
  resolution by URL scheme. Built-in storage scheme: `memory://`. Transport
  schemes (`https://`, `wss://`, `console://`) and the `SimpleClient` default
  client wrapper still come from `@bandeira-tech/b3nd-core/...`.

### Coordinated breaking change in `b3nd-core` (`@^0.16.0`)

The same release removes `MemoryStore`, `SimpleClient`, `DataStoreClient`, and
the backend factory from `@bandeira-tech/b3nd-core`. Anything that used to
import them from core should now import them from
`@bandeira-tech/b3nd-stores/{memory,adapters,factory}`.

### Integration tests live here now

Tests that exercise _framework + Store together_ (rig+memory dispatch,
network/peer behaviour, the backend factory's URL resolution) moved from
`b3nd-core` into `_integration/` here. They run alongside the unit suite. Core's
own tests now use the new `RecordingClient` for dispatch-level verification.

## 0.3.0 — Store contract migration to `b3nd-core@0.15`

**Breaking across every backend.** This release rewrites all nine stores against
the new `Store` contract from `@bandeira-tech/b3nd-core@^0.15.0`.

### Contract changes (apply to every store)

- **Tuple output.** `Store.read()` now returns `Output<T> = [uri, payload]`
  tuples, 1:1 with the input urls. The previous
  `{ success, record: { data,
  values } }` envelope is gone. Misses are encoded
  in the payload — package-wide convention is `payload === undefined`.
- **URLs, not URIs.** `read()` accepts urls (uri + query string). The function
  to run (`fn=read` / `fn=ls` / `fn=count` / `fn=x-…`) and the standard
  parameters (`limit`, `page`, `sortBy`, `sortOrder`, `format`, `pattern`,
  `cursor`) come from the query string. See `@bandeira-tech/b3nd-core/url`.
- **`fn=ls` and `fn=count` are shallow direct-leaves only.** Entries whose URI
  is `prefix + <segment>` with no further `/` are surfaced; subtree-only paths
  are absent. Diverges from the recursive `MemoryStore` reference — this is
  uniform across all nine backends so clients can reason about ls behaviour
  once. Clients that want recursion call `ls` repeatedly.
- **Strict params.** `pattern` and `cursor` throw "not supported" everywhere in
  this release. Unknown `sortBy` or `format` throws too. The previous
  silent-no-op behaviour is gone.
- **`fn=count` returns a number.** Number of direct leaves under the prefix.
- **`format=uris` fast path.** `fn=ls&format=uris` returns `string[]` instead of
  `Output[]`. Every store skips fetching payload bodies in this mode — matters
  most for s3, ipfs, fs, indexeddb, and elasticsearch (`_source: false`).
- **`StoreEntry.values` removed.** `StoreEntry` is now `{ uri, data }`.
- **`status().fns`** advertises the supported read functions, e.g.
  `["read","ls","count"]`. Rigs can validate caller requests against this.

### Per-backend breaking changes

| Store             | What broke                                                                                                                                                         | Migration                                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| **postgres**      | Schema drops the `values` JSONB column from the data table and `by_program` view                                                                                   | `ALTER TABLE <prefix>_data DROP COLUMN "values"; DROP VIEW <prefix>_data_by_program; …` then regenerate with `generatePostgresSchema()` |
| **sqlite**        | Schema drops the `"values"` TEXT column from the data table                                                                                                        | `ALTER TABLE <prefix>_data DROP COLUMN "values"` (sqlite ≥ 3.35) or recreate the table                                                  |
| **mongo**         | `MongoExecutor.countDocuments` and `.deleteOne` are now required (were optional); `findMany` gains optional `projection: Record<string, 0 \| 1>`                   | Implement the two required methods on custom executors; existing real-driver wrappers already satisfy the surface                       |
| **elasticsearch** | `ElasticsearchExecutor.count` is new and required; `.delete` is now required (was optional); `search` returns `_source` as optional                                | Implement `count` (maps to `_count` endpoint) and `delete` on custom executors                                                          |
| **fs**            | File body simplified from `{ values, data }` envelope to top-level encoded payload; `FsExecutor.listFiles` is now documented to return **direct-child files only** | Greenfield only — existing files won't parse. Rewrite or migrate offline                                                                |
| **s3**            | Object body simplified from `{ values, data }` envelope to top-level encoded payload                                                                               | Greenfield only — existing objects won't parse                                                                                          |
| **ipfs**          | Pinned content body simplified from `{ values, data }` envelope to top-level encoded payload                                                                       | Greenfield only — existing pins won't parse                                                                                             |
| **indexeddb**     | `StoredRecord` schema drops the `values` field; new optional `IDBKeyRange` constructor parameter; `capabilities().binaryData` is now `true`                        | Recreate the IndexedDB store; pass `IDBKeyRange` if injecting a mock factory                                                            |
| **localstorage**  | Value body simplified to JSON-stringified encoded payload (no envelope)                                                                                            | Greenfield only                                                                                                                         |

### Internal & infra

- New `_shared/` helpers: `dispatchRead`, `validateReadParams`,
  `applyReadParams`, `encodeBinaryForJson` / `decodeBinaryFromJson` (replacing
  the helpers that were removed from `b3nd-core@0.15`).
- Shared test suite (`_testing/shared-store-suite.ts`) rewritten against the new
  contract. Every store passes 32 tests against an in-memory mock; real backend
  integrations run in CI for postgres, mongo, sqlite, fs, ipfs, s3.
- `indexeddb` unit tests now run in Deno via `npm:fake-indexeddb@5`.
- `s3` integration suite isolates tests with a unique per-test key prefix.
- No `elasticsearch` integration test yet; no real-browser test for `indexeddb`
  or `localstorage` yet — both planned as follow-ups.

## 0.2.0 and earlier

Predates this changelog. See git history.
