# A node inside a Durable Object

`@bandeira-tech/b3nd-save/durable`: a b3nd node whose records, journal and
search index live in one SQLite-backed Cloudflare Durable Object, and what FTS5
search costs there, measured in `workerd`.

Status: on the search branches only (`feat/search-cost` and those it grew from).
Nothing here is released.

## FTS5 in a Durable Object

**Locally, in `workerd` (2026-06-17), it works.** A SQLite-backed Durable Object
(`enableSql`, on local disk) makes the index exactly as `ftsSearchSchema` asks:
`fts5(words, content='', contentless_delete=1, detail=none, prefix='2 3 4',
tokenize='unicode61 remove_diacritics 2')`,
and `fts5vocab(…, 'row')` over it. The tokenizer folds `ã`, `ç`, `é`, `ï` (`são`
is found by `sao*`, `coração` by `corac*`), prefix queries and contentless
deletes work, and `searchConformance` passes in the object (below). Also seen
there: `sqlite_version()` and `PRAGMA compile_options` are not authorized; a
statement may bind at most 100 values; a `LIKE` pattern longer than about 50
bytes is refused; a compound `SELECT` of more than 5 terms is refused (see
[what is not proven](#what-is-not-proven)).

**In production, Cloudflare's documentation says so, and nothing here has
checked it.** The SQL storage API page lists "FTS5 module for full-text search
(including `fts5vocab`)" among the SQLite extensions a Durable Object supports
([SQL storage](https://developers.cloudflare.com/durable-objects/api/sql-storage/));
it says nothing of tokenizers or FTS5 options. Its limits page gives 100 bound
values per query, 100 KB per statement, 50-byte `LIKE` patterns, 10 GB per
object, and 30 s of CPU per request by default
([limits](https://developers.cloudflare.com/durable-objects/platform/limits/)).
Local `workerd` runs the same SQLite build the runtime ships, but it is not the
production service: storage, eviction, billing and the clock differ.

### The clock

Deployed, a Worker's clock "only advance[s] or increment[s] after I/O occurs";
locally it "will increment regardless"
([performance and timers](https://developers.cloudflare.com/workers/runtime-apis/performance/)).
`ftsSearch` keeps `deadlineMs` by reading `performance.now()` between
statements, and a timer for the read of the node behind. Every statement here is
synchronous, in-process SQLite, and a timer cannot fire while code runs. Whether
`sql.exec` counts as I/O for the clock is not documented. If it does not, a
deployed search is never cut by its deadline: it runs to its end, and the
deadline's refusals measured below are local behaviour only.

## Long addresses

Durable Object SQLite takes a `LIKE` or `GLOB` pattern of at most 50 bytes, and
refuses a longer one with `LIKE or GLOB pattern too complex`. The `workerd`
suite asks the engine it runs on (50 for both, 51 refused), so a change of the
cap shows there. Real addresses are longer: an account root of `u-` and 64 hex
characters is 70 bytes and more before anything is under it.

Checked in `workerd`, and on every run of the unit suite over a stand-in that
refuses what a Durable Object refuses (`tests/helpers/durable-limits.ts`), with
the corpus of `searchConformance` laid out under five shapes
(`tests/durable/long.ts`): a literal prefix of 70, 100 and 120 bytes; a literal
segment of 66 characters after the template's two holes
(`…/{org}/{account}/u-<64 hex>/{id}`); and both at once.

| check                                                               | prefix of 70, 100, 120 bytes | 66 characters after a hole: before | after |
| ------------------------------------------------------------------- | ---------------------------- | ---------------------------------- | ----- |
| `searchConformance`, index written in `receive`, `[]` and `[1,2,3]` | pass                         | pass                               | pass  |
| `searchConformance`, index kept by the follower                     | pass                         | pass                               | pass  |
| `observeConformance` over the journal (one per org, with the hole)  | pass                         | pass                               | pass  |
| `backfillFts` over the template scope                               | pass                         | raised                             | pass  |
| a declaration's fill (`declaredSearch`, `backfillFts`)              | pass                         | raised                             | pass  |
| a listing by `backfillReach` over `coversReach`                     | pass                         | raised                             | pass  |
| the follower's first sweep of that scope                            | answered `[]` meanwhile      | never ended; answered `[]`         | pass  |

What was wrong, and what changed:

- **A fill over a template with a long literal after a hole raised.** A fill
  lists its reach as a prefix and a glob (`mutable://app/orgs/` and
  `*/*/u-<64 hex>/**`), and `SqliteStore` sent the glob as one `LIKE` of 72
  bytes. Now a `LIKE` body over 50 bytes is never sent as a pattern
  (`src/sqlite/like.ts`): the statement keeps the range and the exact prefix
  test, asks for each literal stretch of the body with
  `instr(lower(substr(uri, length(?) + 1)), ?) > 0`, which takes text of any
  length, and the store matches the rows that come back against the whole body
  with the meaning `LIKE` gives it. A page is read a stretch of the walk at a
  time until it is whole. The answer is what the `LIKE` answers on an engine
  that takes it: a test compares the two over 20,000 random patterns.
- **A search answered `[]` while the index filled.** A search during the
  follower's sweep was answered from the part of the index filled so far; when
  the sweep's listing was refused as above, the sweep never ended and every
  search answered nothing, with the reason only in `follower.lag()`. Now a
  search is refused in its slot while the index is not whole: `filling` while
  the sweep runs, `engine` (waiting on `the index's fill`, with the failure in
  the message) when it is failing. A node woken over a journal it has followed
  owes no sweep and answers at once.
- `SqliteStore.status()` found the store's tables with a `LIKE` made from the
  table prefix, over the cap for a prefix past 41 bytes. It compares exactly
  now.

The search itself never sent a pattern: a template is matched in code against
candidates found by `MATCH` and by ranges of URIs, and the index's scope is a
hashed token.

### Statements

Every statement shape the records, the journal, the index and its fills send, as
recorded over the checks above. The text is not a contract (`SqliteExecutor`);
it is listed so that an operator whose executor reads or rewrites statements can
check this version against it. `{records}` is `<table>_bytes_data`, `{index}`
the index's table name.

Records (`SqliteStore`):

```sql
INSERT INTO "{records}" (uri, "payload") VALUES (?, ?) ON CONFLICT(uri) DO UPDATE SET "payload" = excluded."payload", updated_at = datetime('now')
DELETE FROM "{records}" WHERE uri = ?
SELECT "payload" FROM "{records}" WHERE uri = ?
-- A listing (ls, find). `uri >= ?` is `uri > ?` after a cursor; the columns are `uri` alone for format=uris.
SELECT uri, "payload" FROM "{records}" WHERE uri >= ? AND uri < ? AND substr(uri, 1, length(?)) = ?
  [AND instr(substr(uri, length(?) + 1), '/') = 0]         -- ls: direct children
  [AND substr(uri, length(?) + 1) LIKE ? ESCAPE '\']       -- a glob of at most 50 bytes
  [ORDER BY uri ASC|DESC] [LIMIT ? OFFSET ?]
-- The same with a glob over 50 bytes: no LIKE; up to four literal stretches; read a stretch at a time.
SELECT uri, "payload" FROM "{records}" WHERE uri >= ? AND uri < ? AND substr(uri, 1, length(?)) = ?
  AND instr(lower(substr(uri, length(?) + 1)), ?) > 0 [AND uri > ?] ORDER BY uri ASC|DESC LIMIT ?
SELECT COUNT(*) AS n FROM "{records}" WHERE …                -- count, the same clauses
SELECT (char(255) < char(256) AND char(65535) < char(65536)) AS n       -- once per store
SELECT (lower('ABCDEFGHIJKLMNOPQRSTUVWXYZ') = 'abcdefghijklmnopqrstuvwxyz') AS n  -- once, at the first long glob
```

Journal (`journalled`, in the write's transaction; tails are listings as above,
`ls` with a cursor and a limit):

```sql
SELECT uri FROM "{records}" WHERE uri > ? AND uri <= ? ORDER BY uri DESC LIMIT 1
INSERT INTO "{records}" (uri, "payload") VALUES (?, ?)[, (?, ?) …]      -- at most 100 values
DELETE FROM "{records}" WHERE uri IN (?[, ? …])                          -- at retention
```

Index, written (`ftsSearch` with `receive: "index"`, `backfillFts`, and
`indexed`, which sends the same statements inside the store's own transaction,
after the records'):

```sql
SELECT id, words FROM "{index}_docs" WHERE uri = ?
INSERT INTO "{index}_docs" (uri, words) VALUES (?, ?)
UPDATE "{index}_docs" SET words = ? WHERE id = ?
DELETE FROM "{index}_docs" WHERE id = ?
DELETE FROM "{index}_fts" WHERE rowid = ?
INSERT INTO "{index}_fts" (rowid, words) SELECT id, ? FROM "{index}_docs" WHERE uri = ?
SELECT id, uri, words FROM "{index}_docs" WHERE uri >=|> ? AND uri <|<= ?  -- a fill, beside each page it lists
```

Index, searched (`{q}`, `{id}` and `{n}` are numbers written into the text; one
`SELECT * FROM (…)` per locator, joined by `UNION ALL`, `batch` of them at most:
5 in a Durable Object):

```sql
SELECT term, doc FROM "{index}_vocab" WHERE term >= ? AND term < ? LIMIT ?
SELECT count(*) AS n FROM (SELECT rowid FROM "{index}_fts" WHERE "{index}_fts" MATCH ? LIMIT ?)
SELECT rowid FROM "{index}_fts" WHERE "{index}_fts" MATCH ? LIMIT 1
SELECT * FROM (SELECT {q} AS q, "{index}_fts".rowid AS id, d.uri AS uri, d.words AS words FROM "{index}_fts" JOIN "{index}_docs" d ON d.id = "{index}_fts".rowid WHERE "{index}_fts" MATCH ? AND "{index}_fts".rowid > {id} ORDER BY "{index}_fts".rowid LIMIT {n}) [UNION ALL …]
SELECT * FROM (SELECT {q} AS q, uri, words FROM "{index}_docs" WHERE uri >=|> ? [AND uri < ?] ORDER BY uri LIMIT {n}) [UNION ALL …]
-- x-order=relevance, one search at a time:
SELECT "{index}_fts".rowid AS id, d.uri AS uri, d.words AS words FROM "{index}_fts" JOIN "{index}_docs" d ON d.id = "{index}_fts".rowid WHERE "{index}_fts" MATCH ? AND "{index}_fts".rowid > ? ORDER BY "{index}_fts".rowid LIMIT ?
```

The value bound to `MATCH` is an FTS5 expression of quoted words and a scope
token (`"wdent"* AND "s1x2y3"`), never an address.

Made and opened once (`provisionFtsSearch`, `provisionEntity`,
`durableSearchNode`):

```sql
CREATE TABLE IF NOT EXISTS "{records}" (uri TEXT PRIMARY KEY, "payload" BLOB, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')))
CREATE INDEX IF NOT EXISTS "idx_{records}_uri" ON "{records}" (uri)
PRAGMA table_info("{records}")
CREATE TABLE IF NOT EXISTS "{index}_docs" (id INTEGER PRIMARY KEY, uri TEXT NOT NULL UNIQUE, words TEXT NOT NULL)
CREATE VIRTUAL TABLE IF NOT EXISTS "{index}_fts" USING fts5(words, content='', contentless_delete=1, detail=none[, prefix='2 3 4'], tokenize='unicode61 remove_diacritics 2')
CREATE VIRTUAL TABLE IF NOT EXISTS "{index}_vocab" USING fts5vocab("{index}_fts", 'row')
CREATE TABLE IF NOT EXISTS "{index}_layout" (version INTEGER NOT NULL)
INSERT INTO "{index}_layout" (version) VALUES (?)
SELECT version FROM "{index}_layout"
SELECT name FROM sqlite_master WHERE name IN (?, ?)
SELECT name, sql FROM sqlite_master WHERE name IN (?, ?)
SELECT 1 AS n UNION ALL SELECT 1 AS n [UNION ALL …]   -- at mount: `batch` terms, to check the engine takes them
CREATE TABLE IF NOT EXISTS "{index}_follow" (id INTEGER PRIMARY KEY CHECK (id = 1), position TEXT NOT NULL)
SELECT position FROM "{index}_follow"
INSERT INTO "{index}_follow" (id, position) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET position = excluded.position
-- status():
SELECT 1
SELECT name FROM sqlite_master WHERE type='table' AND substr(name, 1, length(?)) = ?
```

## A batch that fits the engine

A Durable Object's SQLite takes at most 5 terms in a compound `SELECT`, and
refuses a statement of more whole ("too many terms in compound SELECT"). The
suite asks the engine it runs on, as it does for the `LIKE` cap. SQLite as it
ships takes 500.

`ftsSearch` answers a batch of searches with one `SELECT` per locator joined by
`UNION ALL`, and joined 40. So inside a Durable Object every read of more than 5
locators ran a statement the engine refused, and then, as it does for any shared
statement that fails, asked each search alone. The answers were right. The read
paid one refused statement and two statements per locator and round, where five
locators cost two, and nothing said so: the meter is not told of a statement
that fails.

Now `FtsSearchOptions.batch` is required, with no default: the most searches one
statement asks about, 1 to 40. A read of more runs more statements a round,
never one the engine refuses. `ftsSearch` asks the database once, when it is
mounted, for a compound of `batch` terms, and throws if that is refused, so a
wrong `batch` is a failed mount and not a slow node. `durableSearchNode` sets it
to `DURABLE_COMPOUND_SELECT` (5) itself. `cost` counts `statementsRefused` for
each read: above 0, something is failing.

Why a knob on the options, and not a limit the executor declares: the cap is the
engine's, but the executor seam is written by whoever owns the database and is
asked for two functions and no more. A limit there would have to be optional,
and an optional limit is a default (the one that failed here). A required knob
has every mount say it, and the mount checks it against the database.

One read of `dent` over 1 to 40 folders of 30 records, `limit=5`, URIs, no
prefix lists, in `workerd` (`/conformance/batch`): the index's statements, those
refused among them, and the rows they read. Rows are the same; with
`format=records` the store adds one statement and one row per record of a page
on both sides.

| locators | statements before | of them refused | statements after | rows read |
| -------- | ----------------- | --------------- | ---------------- | --------- |
| 1        | 3                 | 0               | 3                | 30        |
| 5        | 3                 | 0               | 3                | 146       |
| 6        | 14                | 1               | 5                | 175       |
| 20       | 42                | 1               | 9                | 581       |
| 40       | 82                | 1               | 17               | 1,161     |

The other statements were checked for the same cap: none is a compound. The
journal's entries go in as one `INSERT … VALUES (…), (…)` and its trims as one
`DELETE … IN (…)`, which the engine takes at 50 rows and 90 values (the suite
asks); the scoped fill and the vocabulary read are single `SELECT`s. Every check
in the `workerd` suite (search and observe conformance, the fills, the journal,
long addresses, the reads above at 6, 20 and 40 locators) now runs over a
storage that records each statement the engine refuses, and asserts there are
none.

## The adapter

```ts
import { durableExecutor } from "@bandeira-tech/b3nd-save/durable";

const executor = durableExecutor(ctx.storage, (cost) => {
  rowsRead += cost.rowsRead; // per statement, from its cursor
  rowsWritten += cost.rowsWritten;
});
```

The same counts go back with each statement's rows
(`{ rows, rowsRead, rowsWritten }`), which is how the search node counts the
statements of one read apart from another's.

`sql.exec` is synchronous, as the `SqliteExecutor` seam is, so every store and
index in this package runs on it unchanged. A transaction is `transactionSync`,
and one asked for inside it joins it. `meter` is required (`null` counts
nothing): it is handed each statement's `rowsRead` and `rowsWritten`, the
numbers a Durable Object is billed by, and nothing about what the statement was.

## The node

`durableSearchNode` keeps the records (`SqliteStore`, bytes) and an FTS5 index
of them in the object's database. `read` answers `?search=` from the index and
every other locator from the records. How the index is kept is `index`, a
required choice with no default:

|                             | `index: "inline"`                                     | `index: "follow"`                                           |
| --------------------------- | ----------------------------------------------------- | ----------------------------------------------------------- |
| the index is written        | in the same transaction as the records (`indexed`)    | by a follower of the node's journal, after the write        |
| a write is findable         | by the next read                                      | once the follower has handed it on, moments later           |
| `journal`, `follow`         | `null`: there is neither                              | required                                                    |
| `observe`                   | the writer's own: writes through this node, no resume | the journal's: resumable, any writer over the same database |
| rows written per new record | 6                                                     | 10                                                          |
| a search during a fill      | (there is no fill: nothing follows)                   | refused, `filling`                                          |
| `follower`                  | `null`                                                | the follower, with `lag()` and `caughtUp()`                 |

**`"inline"`** is `indexed(new SqliteStore(…))` under one `SaveClient`, with an
`ftsSearch` around it that only reads (`receive: "pass"`): the records of a
batch and their words land in one `transactionSync` or not at all. Records the
store held before the index was there are filled in by `backfillFts`, which is
the caller's to run.

**`"follow"`** composes what [`../OBSERVE.md`](../OBSERVE.md) recommends for a
single writer that others follow too:

- `receive` writes through a `SaveClient` over a journalled `SqliteStore`: each
  record and its journal entry in one transaction;
- `observe` is the journal's (`observeJournal`, resumable), nudged by that
  client's emitter, so a local write is seen at once and the poll is a safety;
- a follower tails the journal into the index (`ftsSearch` over `alreadyKept`)
  and saves its position in a table of the object, so an object woken after
  eviction reads the journal from there and does not sweep;
- `status` adds the follower's lag.

While the follower sweeps (the first time the node runs, and whenever the
journal let go of entries it had not read), the index is not whole: a search is
refused in its slot with `filling`, or with `engine` when the sweep is failing,
and never answered from the part filled so far. A node woken over a journal it
has followed owes no sweep and answers at once. A search finds a write once the
follower has handed it on. `follower.caughtUp()` waits for it, but it waits for
two idle looks of the journal, and with no write to nudge them they come at the
poll: a long poll makes `caughtUp()` slow, not the index. A pending poll timer
also keeps the object awake.

`search.timeOf` is the protocol's time of a record, or `null` for none. With
one, the index is made to keep times and `read` answers `x-order=recent`
([by order](#by-order)); with `null`, `recent` is refused. The two never
disagree: an object whose index was made before it had a `timeOf` holds no time
for any record, and `durableSearchNode` refuses to build over it, saying what to
do, where it used to answer in URI order and refuse `recent` read by read. To
have `recent` there, drop the index's tables (`{table}_docs`, `_fts`, `_vocab`,
`_layout`) and, when following, the follower's saved position (`{table}_follow`)
before the node is built; the node makes the index anew and the follower fills
it from the records (with `index: "inline"`, fill it with `backfillFts`). To
keep the index as it is, give `timeOf: null`.

Every knob is required: `index`; with `"follow"`, the journal's layout, entry,
retention, page and poll and the follower's prefix, batch and retry; the index's
scope, table, `textOf`, `timeOf`, prefix lists and deadline; `meter` and `cost`,
each a function or `null`. The most searches one statement asks about is not a
knob here: it is what the engine takes
([A batch that fits the engine](#a-batch-that-fits-the-engine)).

`cost` is told what each read cost, once per read: the index's statements, the
rows they drained, and the rows they read and wrote as this object's cursors
counted them, with the rows answered by search
([`../search/OPERATING.md`](../search/OPERATING.md#charging-a-read)). The meter
cannot say that: it sees statements, not reads, and a batch of searches shares
its statements. Checked in `workerd`, one read at a time: the meter's rows for a
read are `cost.rowsRead` plus one row per record the store read for the pages
(`cost.recordsRead`), and one more per plain locator.

### On a node you already have

`durableSearchNode` owns its composition. An object that already has its own
executor, store and node keeps them, and mounts the two pieces itself: `indexed`
where the store is made, `ftsSearch` with `receive: "pass"` around the node.
[`../search/OPERATING.md`](../search/OPERATING.md#on-a-node-you-already-have)
has the example. It is checked in `workerd` over an executor whose transaction
is `ctx.storage.transactionSync(() => fn(executor))` and nothing more
(`tests/durable/mount.ts`): a batch is one transaction with none inside it, and
when the index cannot be written the records of the batch are taken back with
it.

A Durable Object takes a `transactionSync` inside a `transactionSync`, and a
throw of the outer one takes the inner one's writes back (the suite asks). So an
executor with no guard of its own joins there; nothing here relies on it,
because the index writes on the transaction the store opened.

## Conformance, in `workerd`

`B3ND_WORKERD=<workerd binary> deno test -A src/durable/durable.test.ts` bundles
`tests/durable/worker.ts` and runs it in `workerd`, objects on a local disk.

**These checks are skipped unless `B3ND_WORKERD` is set.** The pre-push hook and
the unit job run without it, so for this folder they cover only what runs on a
stand-in (the executor, the refusals, the long-address and mount checks over a
local SQLite that refuses what a Durable Object refuses), never the engine
itself. Run the line above by hand before pushing a change to `src/durable/`,
`src/search/fts5.ts`, `src/search/indexed.ts` or `src/sqlite/store.ts`.

`B3ND_WORKERD` must name the `workerd` binary itself: the file at `bin/workerd`
of the `@cloudflare/workerd-<os>-<arch>` package, under `node_modules`. It must
not be `node_modules/.bin/workerd`, which is a Node script that starts the
binary as a child: driven through it, the first request was accepted and never
answered, and the suite waited 16 minutes at no CPU. The harness now refuses a
path that names a script before it starts anything, and gives every request a
bound (`requestMs`), so a runtime that stops answering fails the test that asked
with what was waited for and what to pass.

What it checks there:

| check                                                                                                                                        | runs                                    | result |
| -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | ------ |
| `searchConformance` with a `timeOf`, `x-order=recent` among its orders, each read once the follower is caught up                             | seeds 1–6, prefix lists `[]`, `[1,2,3]` | pass   |
| the same with no `timeOf`: `recent` must be refused                                                                                          | seeds 1–2, `[]`                         | pass   |
| `observeConformance` over the journal, in the object                                                                                         | seeds 1–4, retention unbounded and 200  | pass   |
| `observeConformance` from a Worker, through the object's RPC stub                                                                            | seeds 1–3                               | pass   |
| a search, a `status`, over the same stub                                                                                                     | 3                                       | pass   |
| both again with `index: "inline"`, a write found by the next read                                                                            | seeds 1–6, `[]`, `[1,2,3]`; seeds 1–2   | pass   |
| an inline index mounted on an operator's node and executor (`tests/durable/mount.ts`): its checks, a fill, `searchConformance` with `recent` | seeds 1–3, `[]`, `[1,2,3]`              | pass   |
| `cost` of a read against the object's meter, row for row, two of them in `x-order=recent`; both index modes                                  | 6 reads, prefix lists `[]`, `[1,2,3]`   | pass   |
| the checks of [Long addresses](#long-addresses), five shapes                                                                                 | 9 per shape                             | pass   |

`recent` is checked both ways of keeping the index: the time is written with the
words, by the follower or in the write's own transaction. The reads in
`x-order=recent` are counted as any other's: no statement refused, the meter's
rows and statements those of the report.

The first run found that a journalled write of more than about 30 records failed
in the object ("too many SQL variables"): the journal's batched statements bound
up to 30,000 values. They now bind at most 100.

## Measured

`B3ND_WORKERD=<binary> deno run -A tests/durable-measure.ts --runs=3 --wait-while=<pattern>`.
The fixture (`tests/durable/fixture.ts`): 20 places of notes, tasks, contacts,
events and bookmarks, made-up words drawn by a Zipf law; 400 records a place at
1× (8,000), 2,000 at 5× (40,000); about 320 bytes a record with its URI. One
object per configuration. A typist types four queries a letter at a time (a
name, a dense word, a rarer word, two words); gaps between keys are drawn, and a
search is sent only after 250 ms without a key: 10 searches for 35 keys. Each
search is one `read` with one locator per place, `limit=5`, `format=records`.

The baseline is what a client does without search: one unpaged
`<place>**?fn=find` per place, in one `read`, in the same object, every record
matched where it lands.

Rows are the cursor's `rowsRead`, summed over a search's statements. Times are
inside the object (`performance.now()`, whole milliseconds in `workerd`). CPU is
the `workerd` process's CPU time per request (an empty request: 0.1 ms). Every
figure is the median of 3 runs, one typist, `deadlineMs` 2000, unless said.

Measured on 2026-12-21 between 05:29 and 05:59, on a machine other work shares.
Each timed run waited until the machine's other bench had ended, and the load
average is recorded with every run in the JSON: **3 to 9 during the runs
reported here** (3.1 to 3.7 for the small fixture's keystrokes, 5 to 9 for the
large one's, 3.6 to 8.6 for the writes during searches). The small fixture was
first measured at a load of 17 to 22 and measured again; those first times are
not used. Rows and bytes do not depend on the load, times do.

### Rows and bytes per keystroke

| scale | places | find: rows read | find: bytes | FTS5: rows read (max) | FTS5 `[1,2,3]`: rows read | FTS5: bytes |
| ----- | ------ | --------------- | ----------- | --------------------- | ------------------------- | ----------- |
| 1×    | 2      | 802             | 256 KB      | 131 (484)             | 117                       | 2.0 KB      |
| 1×    | 5      | 2,005           | 634 KB      | 298 (1,006)           | 284                       | 4.8 KB      |
| 1×    | 20     | 8,020           | 2.5 MB      | 1,156 (3,976)         | 1,142                     | 19.7 KB     |
| 5×    | 2      | 4,002           | 1.3 MB      | 392 (970)             | 369                       | 1.7 KB      |
| 5×    | 5      | 10,005          | 3.2 MB      | 924 (2,332)           | 902                       | 4.6 KB      |
| 5×    | 20     | 40,020          | 12.7 MB     | 3,630 (9,046)         | 3,607                     | 20.3 KB     |

The find reads every record of every place on every keystroke; FTS5 reads 6 to
11 times fewer rows and answers 130 to 740 times fewer bytes. Before the first
round was sized from `limit` it read 149, 338, 1,334, 426, 995 and 4,006 rows in
the same six rows of the table: 8 to 15 % more
([below](#the-first-round-sized-from-limit), keystroke by keystroke). Its
costliest keystrokes are the first one or two letters:

| one search, 20 places, 5× | candidates (MATCH) | walk (`_docs`) | page's records | vocabulary, other | total |
| ------------------------- | ------------------ | -------------- | -------------- | ----------------- | ----- |
| `s` (dense)               | 220                | 360            | 100            | 46                | 726   |
| `Ko` (two letters)        | 3,628              | 5,472          | 100            | 46                | 9,246 |
| `Kountoustru` (a name)    | 700                | 720            | 100            | 15                | 1,535 |
| `husrous` (rare)          | 92                 | 18             | 45             | 15                | 170   |

Per locator, the first round asks the engine for `limit + 1` candidates and
walks three times as many records (`firstRound`, `WALK_RATIO` in
`../search/fts5.ts`): 6 and 18 for `limit=5`. A word most records hold is done
in that round, for about 36 rows a place. Two letters are the worst: matches
neither dense enough for the walk nor rare enough for the engine, so both sides
double for several rounds.

### The first round, sized from `limit`

Before, the first round asked for 16 candidates and walked 48 records whatever
the `limit`, so a one-letter keystroke cost about 86 rows a place to answer 5.
Rows read per keystroke, before → after
(`tests/durable-measure.ts --phases=fill,rows --modes=inline`): one search per
role at 1, 2 and 4 letters, `limit=5`, `format=records`, the mean of the four
roles. Rows do not depend on the machine's load.

| scale | places | prefix lists | 1 letter      | 2 letters     | 4 letters     |
| ----- | ------ | ------------ | ------------- | ------------- | ------------- |
| 1×    | 2      | `[]`         | 199 → 129     | 355 → 323     | 130 → 117     |
| 1×    | 5      | `[]`         | 451 → 276     | 822 → 761     | 291 → 273     |
| 1×    | 20     | `[]`         | 1,831 → 1,026 | 3,380 → 3,126 | 1,119 → 1,052 |
| 1×    | 2      | `[1,2,3]`    | 168 → 98      | 324 → 292     | 122 → 109     |
| 1×    | 5      | `[1,2,3]`    | 420 → 245     | 791 → 730     | 283 → 265     |
| 1×    | 20     | `[1,2,3]`    | 1,800 → 995   | 3,349 → 3,095 | 1,111 → 1,044 |
| 5×    | 2      | `[]`         | 199 → 129     | 599 → 609     | 470 → 407     |
| 5×    | 5      | `[]`         | 491 → 276     | 1,451 → 1,476 | 1,121 → 976   |
| 5×    | 20     | `[]`         | 1,991 → 1,086 | 6,311 → 6,171 | 4,307 → 3,864 |
| 5×    | 2      | `[1,2,3]`    | 168 → 98      | 568 → 578     | 462 → 399     |
| 5×    | 5      | `[1,2,3]`    | 460 → 245     | 1,420 → 1,445 | 1,113 → 968   |
| 5×    | 20     | `[1,2,3]`    | 1,960 → 1,055 | 6,280 → 6,140 | 4,300 → 3,856 |

One letter reads 35 to 47 % fewer rows, four letters 6 to 14 % fewer. Two
letters are where they were: 7 to 10 % fewer at 1×, within 2 % either way at 5×.
By keystroke, 20 places at 5×, no prefix lists:

| typed                                | rows read, before → after |
| ------------------------------------ | ------------------------- |
| `s`, `h`, `b` (most records in each) | 1,711 → 711               |
| `K` (a name's first letter)          | 2,831 → 2,211             |
| `st`                                 | 1,711 → 711               |
| `Ko`                                 | 9,231 → 9,231             |
| `hu`                                 | 8,431 → 8,751             |
| `ba`                                 | 5,871 → 5,991             |
| `stu`                                | 1,711 → 1,131             |
| `Koun`                               | 5,488 → 5,128             |
| `bark`                               | 9,892 → 9,039             |
| `husr` (rare)                        | 138 → 156                 |

What it does not do:

- **Two letters.** `Ko` matches about 90 of a place's 2,000 records, on average.
  The engine must hand all of them back before it can say which five come first,
  and until it has, the walk goes on beside it; each side reads what it reads
  whatever size it began at. Starting smaller only adds rounds, for the same
  rows. What would help is knowing how many records hold the word before
  choosing a side, which the index's vocabulary could say for the whole index
  (not for one place); that is not built.
- **A word with 6 to 15 records in a place** (`husr`): the engine used to be
  done in a first round of 16, and now asks twice and walks 18 records
  meanwhile.
- **A search with no `limit`** starts at 16 candidates, as before.

These keystrokes run 109 to 135 statements each: 100 are the store's, one per
record of a page, and the index's are 9 for a word most records hold (`s`) and
35 for `Ko`, two a round for every five places
([A batch that fits the engine](#a-batch-that-fits-the-engine)).

`rowsRead` counts rows that come out of a statement, the FTS5 table's included,
and not FTS5's reads of its own segments: a `count(*)` over 20,000 matches read
20,000 rows; a `LIMIT 10` read 9.

### Time, CPU, deadlines

| scale | places | find p50 / p95 ms | find CPU ms | FTS5 p50 / p95 ms | FTS5 CPU ms | FTS5 `[1,2,3]` p50 / p95 ms | FTS5 `[1,2,3]` CPU ms | load |
| ----- | ------ | ----------------- | ----------- | ----------------- | ----------- | --------------------------- | --------------------- | ---- |
| 1×    | 2      | 6 / 7             | 6.4         | 1 / 3             | 1.3         | 1 / 2                       | 0.9                   | 3.1  |
| 1×    | 5      | 14 / 16           | 15          | 1 / 7             | 2.0         | 1 / 3                       | 1.0                   | 3.2  |
| 1×    | 20     | 58 / 89           | 60          | 5 / 26            | 7.5         | 3 / 9                       | 4.5                   | 3.3  |
| 5×    | 2      | 34 / 56           | 35          | 2 / 14            | 4.0         | 1 / 3                       | 1.0                   | 7.1  |
| 5×    | 5      | 78 / 114          | 79          | 5 / 31            | 7.5         | 1 / 5                       | 2.7                   | 9.0  |
| 5×    | 20     | 339 / 380         | 312         | 21 / 129          | 30          | 10 / 54                     | 12.5                  | 7.0  |

Four typists at once on one object, 20 places, at the client, p50 / p95 ms: at
5×, find 1,314 / 1,350, FTS5 116 / 398, FTS5 `[1,2,3]` 29 / 105 (load 5 to 7);
at 1×, find 246 / 275, FTS5 26 / 65, FTS5 `[1,2,3]` 12 / 27 (load 3.5).

Of the 2,160 FTS5 searches in these runs, all under `deadlineMs` 2000, **none
was partial or blank**. Measured before the changes on this branch, `deadlineMs`
of 300, 500 and 2000 gave the same rows and, within noise, the same times: of
6,480 searches none was partial, and one configuration had a blank answer in its
median run (1 of 50: 5×, 20 places, four typists, 300 ms), where the other
typists' work inside the object counted against its clock. At these sizes the
deadline does not bind; see [the clock](#the-clock) for why a deployed object
may not keep it at all.

### Prefix lists

| scale | database, `[]` | database, `[1,2,3]` | 1–2 letter keystrokes, 20 places: rows read | p50 ms, `[]` → `[1,2,3]` |
| ----- | -------------- | ------------------- | ------------------------------------------- | ------------------------ |
| 1×    | 9.30 MB        | 9.93 MB (+6.7 %)    | 2,108 → 2,077                               | 16 → 3                   |
| 5×    | 45.8 MB        | 48.7 MB (+6.3 %)    | 3,437 → 3,406                               | 74 → 13                  |

Prefix lists buy time, not rows: the merge they spare happens inside FTS5, which
`rowsRead` does not count, and they spare the vocabulary lookup (31 rows).

### Writes and storage

Rows written per record, one `receive` per record (batches of 200 in brackets),
with `tests/durable-measure.ts --phases=fill,writes`:

| mode                             | new    | rewritten, other words | rewritten, same words | rewritten to no text | deleted | database 1× / 5× |
| -------------------------------- | ------ | ---------------------- | --------------------- | -------------------- | ------- | ---------------- |
| records only                     | 3 (3)  | 1                      | 1                     | 1                    | 1       | 4.1 / 20.2 MB    |
| records and journal              | 6 (6)  | 4                      | 4                     | 4                    | 4       | 6.3 / 31.3 MB    |
| `index: "inline"`                | 6 (6)  | 4                      | 1                     | 3                    | 3       | 7.0 / 34.7 MB    |
| `index: "follow"`                | 10 (9) | 8                      | 5                     | 7                    | 7       | 9.3 / 45.8 MB    |
| follow, journal at its retention | 11     | 9                      | 6                     | 8                    | 8       |                  |

Rows read per record write, beside them: inline 1, 4, 2, 3, 3 in the same order;
follow 5, 8, 6, 7, 6. With prefix lists `[1,2,3]` every figure above is the same
and the database is 7.7 / 37.5 MB inline, 9.9 / 48.7 MB following.

- **Rewritten to no text** is a record rewritten to a payload its `textOf` finds
  nothing in: how an app that deletes by tombstone (`{ "deleted": true }`)
  writes a delete. The record stays, one row; its words leave the index, two
  rows; so it costs what a delete costs.
- **Same words**: a rewrite that leaves a record's words as they were writes
  nothing to the index, in either mode.
- **Following** costs four rows a write more than inline: three for the journal
  entry and one for the follower's saved position (once per batch it hands on),
  and one more once the journal is full and each write deletes the oldest entry.
  Writes are billed at a thousand times reads.

### Searching by an id

An id shaped `c-<8 base-36 characters>-<8 hex>` is three words to a search, and
one of them is a single letter that every record holds. One read of five such
searches, `limit=4`, over 20,000 and over 100,000 records in twenty places
(`/conformance/ids` in the test Worker): the index's statements and the rows
they read. The two sizes gave the same figures.

| one read of                               | prefix lists | all three words        | the one-letter word left out |
| ----------------------------------------- | ------------ | ---------------------- | ---------------------------- |
| one id, asked of five places              | `[]`         | 6 statements, 33 rows  | 5 statements, 2 rows         |
| five ids, each asked of its own place     | `[]`         | 22 statements, 41 rows | 21 statements, 10 rows       |
| five ids, each asked of all twenty places | `[]`         | 22 statements, 41 rows | 21 statements, 10 rows       |
| one id, asked of five places              | `[1,2,3]`    | 5 statements, 2 rows   | 5 statements, 2 rows         |
| five ids, either way                      | `[1,2,3]`    | 21 statements, 10 rows | 21 statements, 10 rows       |

Without prefix lists the letter costs one statement and 31 rows a read, at
either size: the lookup of the words it starts, asked once for the batch. What
the rows do not show is the merge behind it, since every record holds the
letter: with it a read took 40 to 75 ms at 100,000 records and 9 to 31 ms at
20,000, against 2 ms or less without (one run each on a loaded machine: an order
of magnitude, not a measure). With a prefix list for one letter the word is read
from its own list: the same statements, the same rows, about a millisecond.

So leave words of one letter out of an id search, unless the index keeps a
prefix list of that length. Leaving it out cannot lose the record: the two long
words name it alone. Each long word is two statements (the words the index holds
that start with it, then whether it holds the word itself), which is 20 of the
21 for five ids.

### Writes landing during searches

Four typists search twenty places, each sending its next search when the last is
answered, while one note is saved again every 500 ms with other words (an
edit-heavy note): 40 saves a run, 20 s. Beside it, the same typists with nobody
saving. `--phases=amid`; medians of 3 runs.

Each search's rows are its own, from the node's `cost`, whatever else ran in the
object meanwhile. "Findable" is the time from the start of a save to the first
search that finds its new words, asked again every millisecond until it does,
inside the object.

| scale | index  | prefix lists | saving | searches a second | rows read per search | search p50 / p95 ms, in the object | at the client | rows written / read per save | findable p50 / p95 / max ms | load       |
| ----- | ------ | ------------ | ------ | ----------------- | -------------------- | ---------------------------------- | ------------- | ---------------------------- | --------------------------- | ---------- |
| 1×    | inline | `[]`         | no     | 105               | 1,050                | 6 / 30                             | 32 / 89       |                              |                             | 3.6 to 5.4 |
| 1×    | inline | `[]`         | yes    | 91                | 1,053                | 6 / 36                             | 37 / 103      | 4 / 4                        | 1 / 1 / 1                   | 6.1 to 8.2 |
| 1×    | inline | `[1,2,3]`    | no     | 189               | 1,042                | 3 / 11                             | 19 / 38       |                              |                             | 8.0 to 8.6 |
| 1×    | inline | `[1,2,3]`    | yes    | 178               | 1,041                | 4 / 12                             | 21 / 39       | 4 / 4                        | 1 / 1 / 1                   | 8.0 to 8.2 |
| 1×    | follow | `[]`         | no     | 102               | 1,056                | 6 / 31                             | 33 / 89       |                              |                             | 7.4 to 7.7 |
| 1×    | follow | `[]`         | yes    | 94                | 1,051                | 6 / 32                             | 36 / 103      | 8 / 8                        | 11 / 55 / 81                | 6.3 to 6.9 |
| 1×    | follow | `[1,2,3]`    | no     | 203               | 1,041                | 3 / 10                             | 18 / 37       |                              |                             | 7.3 to 7.8 |
| 1×    | follow | `[1,2,3]`    | yes    | 183               | 1,040                | 4 / 11                             | 20 / 38       | 8 / 8                        | 12 / 24 / 27                | 7.0 to 7.7 |
| 5×    | inline | `[]`         | no     | 22                | 3,609                | 20 / 131                           | 119 / 552     |                              |                             | 4.8 to 5.4 |
| 5×    | inline | `[]`         | yes    | 22                | 3,572                | 22 / 134                           | 126 / 584     | 4 / 4                        | 1 / 1 / 1                   | 3.8 to 4.7 |
| 5×    | inline | `[1,2,3]`    | no     | 88                | 3,483                | 6 / 25                             | 42 / 86       |                              |                             | 3.6 to 5.0 |
| 5×    | inline | `[1,2,3]`    | yes    | 81                | 3,480                | 7 / 26                             | 46 / 92       | 4 / 4                        | 0 / 1 / 1                   | 4.7 to 6.1 |
| 5×    | follow | `[]`         | no     | 23                | 3,586                | 21 / 133                           | 123 / 554     |                              |                             | 4.4 to 5.0 |
| 5×    | follow | `[]`         | yes    | 22                | 3,585                | 22 / 134                           | 128 / 577     | 8 / 8                        | 57 / 224 / 537              | 4.9 to 5.4 |
| 5×    | follow | `[1,2,3]`    | no     | 87                | 3,479                | 6 / 24                             | 42 / 87       |                              |                             | 4.7 to 5.2 |
| 5×    | follow | `[1,2,3]`    | yes    | 80                | 3,487                | 7 / 28                             | 46 / 94       | 8 / 8                        | 28 / 85 / 87                | 4.5 to 4.9 |

- **A save every half second does not move the searches.** p50 moves by 0 to 2
  ms, p95 by 1 to 6 ms, and the typists get through 1 to 14 % fewer searches
  (the searches that look for each save are among what they wait behind). No
  search was cut by its deadline, and no statement was refused.
- **A save costs what a rewrite costs**: 4 rows written and 4 read inline, 8 and
  8 following, as in [Writes and storage](#writes-and-storage). The searches
  around it do not change that.
- **Inline, a save is findable by the next read**: every save was found by the
  first search asked after it, a millisecond from its start.
- **Following, a save waits for the follower's turn.** The follower runs in the
  same object as the typists, between their searches, and a search holds the
  object for as long as it takes: 11 ms p50 and 81 ms at most at 1×; 57 ms p50,
  224 ms p95 and 537 ms at most at 5× without prefix lists, where a search's own
  p95 is 134 ms; 28 / 85 / 87 ms with `[1,2,3]`. A person who saves and then
  searches finds the note, in either mode, within the 250 ms an omnibar waits
  after a key; the one case measured past that is the worst save when following
  a large index with no prefix lists (537 ms).
- The two modes search alike, as they should: the index is the same rows.

Not measured: more than one writer, saves in batches, and a save while a fill
runs (following, a search is then refused; inline there is no fill).

With the time kept (`timeOf`), rows written per record, one `receive` per
record, against the same index without it (the time is not a word of the text
either way):

| mode                                          | new     | rewritten, words and time | the time alone | the words alone | deleted |
| --------------------------------------------- | ------- | ------------------------- | -------------- | --------------- | ------- |
| records and FTS5 in the same `receive`        | 6 → 7   | 4 → 5                     | 1 → 3          | 4 → 4           | 3 → 3   |
| journal, follower, FTS5 (`durableSearchNode`) | 10 → 11 | 8 → 9                     | 5 → 7          | 8 → 8           | 7 → 7   |

In batches of 200 a new record costs 9 → 10. The one row is the record's entry
in the time index; its time is in the row the index already wrote. A rewrite
that moves only the time writes that row and the entry, and leaves the FTS row;
one that leaves the time names no time, and costs what it did. The database grew
from 9.29 to 10.23 MB at 1× and from 45.8 to 50.2 MB at 5× (about 110 bytes a
record: the scope token and the time, in the row and in the index beside the
URI).

### By order

`B3ND_WORKERD=<binary> deno run -A tests/durable-measure.ts --phases=orders,timed-writes,ids --places=5,20`.
Rows and bytes only: nothing in this section and the two after it is timed, so
the machine's load does not bear on it.

The objects' indexes keep times. A record's time is the day it carries (a note's
`updated`, a task's `due`, an event's `date`); contacts and bookmarks carry
none, 30% of the records. `scope` is the places, where the searches start
(`mutable://app/places/{place}/`). One keystroke is one `read`, one locator per
place, `limit=5`, `format=records`: in URI order, by `x-order=relevance` and by
`x-order=recent`. Three words (a name, a word most records hold, a rarer one) at
their first 1, 2 and 4 letters: `K`, `s`, `h`; `Ko`, `st`, `hu`; `Koun`, `stu`
(the whole word), `husr`. Every order answered the same number of rows.

Rows read per keystroke, the mean of the three words (the costliest in
brackets), no prefix lists:

| scale | places | letters | URI order     | relevance        | recent        |
| ----- | ------ | ------- | ------------- | ---------------- | ------------- |
| 1×    | 5      | 1       | 451 (451)     | 4,193 (5,412)    | 451 (451)     |
| 1×    | 5      | 2       | 732 (1,041)   | 2,137 (5,126)    | 556 (627)     |
| 1×    | 5      | 4       | 218 (451)     | 1,111 (3,131)    | 218 (451)     |
| 1×    | 20     | 1       | 1,871 (2,191) | 16,772 (21,743)  | 1,711 (1,711) |
| 1×    | 20     | 2       | 2,976 (3,840) | 8,649 (20,549)   | 2,144 (2,477) |
| 1×    | 20     | 4       | 828 (1,711)   | 4,399 (12,489)   | 838 (1,711)   |
| 5×    | 5      | 1       | 504 (611)     | 20,481 (26,418)  | 451 (451)     |
| 5×    | 5      | 2       | 1,518 (2,211) | 10,818 (24,926)  | 568 (627)     |
| 5×    | 5      | 4       | 622 (1,383)   | 7,306 (20,914)   | 652 (1,474)   |
| 5×    | 20     | 1       | 2,084 (2,831) | 81,635 (105,787) | 1,711 (1,711) |
| 5×    | 20     | 2       | 6,458 (9,231) | 42,912 (99,683)  | 2,474 (3,295) |
| 5×    | 20     | 4       | 2,446 (5,488) | 29,221 (83,677)  | 2,598 (5,944) |

With prefix lists `[1,2,3]` each figure is 31 rows lower where a vocabulary
lookup is spared (1,680 for 1,711) and otherwise the same.

`recent` costs what URI order costs, and less on two letters. `relevance` reads
every candidate, so it grows with the records: 48 times `recent` on one letter
at 5×. Where one read's rows go, 5×, 20 places (these counts include 16 rows for
building the reader that was measured):

| keystroke | order     | candidates (MATCH) | walk  | page's records | vocabulary, other | total   |
| --------- | --------- | ------------------ | ----- | -------------- | ----------------- | ------- |
| `s`       | URI       | 620                | 960   | 100            | 47                | 1,727   |
| `s`       | relevance | 105,656            |       | 100            | 47                | 105,803 |
| `s`       | recent    | 620                | 960   | 100            | 47                | 1,727   |
| `Ko`      | URI       | 3,628              | 5,472 | 100            | 47                | 9,247   |
| `Ko`      | relevance | 14,306             |       | 100            | 47                | 14,453  |
| `Ko`      | recent    | 936                | 1,348 | 100            | 47                | 2,431   |
| `Koun`    | URI       | 2,502              | 2,880 | 100            | 22                | 5,504   |
| `Koun`    | relevance | 3,742              |       | 100            | 22                | 3,864   |
| `Koun`    | recent    | 2,938              | 2,900 | 100            | 22                | 5,960   |
| `husr`    | any       | 92                 | 0     | 45             | 17                | 154     |

For URI order the walk is `_docs` by URI; for `recent` it is `_docs` through the
time index, latest first. Either walk counts one row per record walked. On one
letter both are done in their first round, which asks the engine for 16
candidates and walks 48 records per place whatever the `limit`: the floor of 86
rows a place is the same for both, and so is the lever (a first round sized from
`limit`). A name of four letters (`Koun`) is the case where `relevance` is the
cheapest: few records hold it, so reading all of them costs less than two sides
doubling.

**The scope decides what `recent` walks.** The same records with one scope entry
above every place (`scope: ["mutable://app/places/"]`), where each record's time
is filed under that one entry: `recent` read 10,617 / 5,836 / 3,715 rows at 1×
and 11,018 / 18,414 / 6,130 at 5× (20 places; 1, 2, 4 letters), 2 to 7 times the
figures above. Each place's walk then passes every other place's records, and
stops only when the engine's side is done. URI order and `relevance` read the
same either way.

**After the first round of `recent` is sized from `limit`.** The table above was
measured when a first round asked the engine for 16 candidates and walked 48
records whatever the `limit`. `recent` now starts from `limit + 1` candidates
and three times as many records walked, as URI order does
([The first round, sized from `limit`](#the-first-round-sized-from-limit)).
Measured again at 20 places only (`--phases=orders --places=20`), rows read per
keystroke, the mean of the three words (the costliest in brackets), no prefix
lists:

| scale | letters | URI order     | relevance        | recent, before | recent, now   |
| ----- | ------- | ------------- | ---------------- | -------------- | ------------- |
| 1×    | 1       | 1,131 (1,971) | 16,772 (21,743)  | 1,711 (1,711)  | 755 (843)     |
| 1×    | 2       | 2,842 (3,961) | 8,649 (20,549)   | 2,144 (2,477)  | 1,855 (2,505) |
| 1×    | 4       | 707 (1,078)   | 4,399 (12,489)   | 838 (1,711)    | 652 (1,214)   |
| 5×    | 1       | 1,211 (2,211) | 81,635 (105,787) | 1,711 (1,711)  | 777 (909)     |
| 5×    | 2       | 6,231 (9,231) | 42,912 (99,683)  | 2,474 (3,295)  | 2,029 (3,135) |
| 5×    | 4       | 2,138 (5,128) | 29,221 (83,677)  | 2,598 (5,944)  | 2,199 (5,726) |

A word most records hold is done in its first round, which is now 6 candidates
and 18 records walked a place: 711 rows for 20 places where it was 1,711.
`relevance` reads what it read. With one scope entry above every place the
smaller first round does not help, and can cost a round more: `recent` read
9,848 / 6,224 / 3,992 rows at 1× and 11,017 / 20,191 / 5,961 at 5× (it was
10,617 / 5,836 / 3,715 and 11,018 / 18,414 / 6,130), up to a tenth more on two
letters. The 5-place rows, the table of where one read's rows go, and the two
sections after this one were not measured again.

### No search word

A search needs at least one word, and nothing here answers "the latest records
under this path" for none. This is what such a read would cost if it walked the
time index, counted over the same objects: `limit + 1` entries of the index,
then the `limit` records. `limit=5`; rows read as index + records:

| what is asked                                                  | 1×            | 5×            | a `find` over the same, today |
| -------------------------------------------------------------- | ------------- | ------------- | ----------------------------- |
| the latest of a place, the place a scope entry                 | 6 + 5 = 11    | 6 + 5 = 11    | 401 / 2,001                   |
| the same for 20 places in one read                             | 120 + 100     | 120 + 100     | 8,020 / 40,020                |
| a folder inside a place (notes, which carry a time)            | 14 + 5 = 19   | 19 + 5 = 24   | 121 / 601                     |
| a folder inside a place whose records carry no time (contacts) | 326 + 5 = 331 | 1,606 + 5     | 81 / 401                      |
| a place, with one scope entry above every place                | 156 + 5 = 161 | 153 + 5 = 158 | 401 / 2,001                   |

At a scope entry's own prefix the cost is the page, whatever the place holds.
Inside an entry it is the entry's records down to the page's last row: cheap for
a folder among the latest, and worse than listing the folder for one whose
records carry no time, since every record with a time comes first. That last row
is the case to decide on: a path that is not a scope entry needs either an entry
of its own or a bound on how far the walk may go.

### An id in the text

A record found by its id (`?search=<id>`) needs the id in its text: one word
that no other record holds. What that costs the index, with a token of 20
letters and digits added to each record's text and without it, the same records
either way:

| scale | prefix lists | id in the text | index bytes / record | of them FTS5's own | vocabulary rows | rows written / new record | rows read to find one by its id, `limit=5` |
| ----- | ------------ | -------------- | -------------------- | ------------------ | --------------- | ------------------------- | ------------------------------------------ |
| 1×    | `[]`         | no             | 370                  | 42                 | 7,546           | 10 (9 in batches)         | 0 (none holds it)                          |
| 1×    | `[]`         | yes            | 415                  | 64                 | 15,546          | 10 (9)                    | 3                                          |
| 1×    | `[1,2,3]`    | no             | 449                  | 119                | 7,546           | 10 (9)                    | 0                                          |
| 1×    | `[1,2,3]`    | yes            | 506                  | 152                | 15,546          | 10 (9)                    | 3                                          |
| 5×    | `[]`         | no             | 362                  | 38                 | 11,417          | 10 (9)                    | 0                                          |
| 5×    | `[]`         | yes            | 411                  | 64                 | 51,417          | 10 (9)                    | 3                                          |
| 5×    | `[1,2,3]`    | no             | 434                  | 109                | 11,417          | 10 (9)                    | 0                                          |
| 5×    | `[1,2,3]`    | yes            | 480                  | 131                | 51,417          | 10 (9)                    | 3                                          |

Index bytes are the database with the index less the same records and journal
with none, over the records; FTS5's own are the bytes of its data table. An id
costs 45 to 57 bytes a record (21 of them the word in the `_docs` row, the rest
FTS5's) and one vocabulary row a record, and no row written: it is one more word
in rows already written. The search for the whole id read 3 rows, under the
record's place alone and in a read of 20 places alike: a word that only one
record holds is asked of the engine by name, and the other 19 places answer no
rows. With no id in the text the search reads nothing (the vocabulary says no
word starts with it).

Two things the table does not show. A search word is a prefix, so the first
letters of an id typed into an omnibar start thousands of ids: the vocabulary
grows by one row a record, and a prefix that starts more than 32 words is merged
by the engine, as any short prefix is. And a word is cut at 64 code points
(`MAX_WORD`): an id longer than that is found by its first 64.

### Memory and cold wake

The `workerd` process's resident size, a fresh process, one object woken, one
typist's session over 20 places: find 43.6 → 98.7 MB at 1×, 44.3 → 442.8 MB at
5×; FTS5 43.7 → 48.2 MB and 44.3 → 52.7 MB. A Durable Object's isolate has 128
MB; reading 12.7 MB of records a keystroke does not fit beside much else.

Cold wake, the process restarted over the same disk, then the first search of
one object (5 places, three letters): at 5× (load 5), 28 to 57 ms to start the
process and 16 to 23 ms to answer, the object's build taking 2 to 3 ms and
reading 47 rows (the tables checked, the follower's position); at 1× (load 4),
28 to 31 ms and 10 to 12 ms. A restart reads the journal from the saved position
and sweeps nothing. This is a local process start, not Cloudflare's: placement,
isolate start and storage open there are not measured. (The resident sizes above
were measured before the changes on this branch, and not again.)

## What is not proven

- FTS5, its options and `rowsRead` accounting on the deployed service: only the
  documentation's word and local `workerd`.
- The clock: whether `sql.exec` moves a deployed Worker's clock, and so whether
  `deadlineMs` ever cuts a search there.
- Production cold starts, eviction, and memory per isolate (only the local
  process's resident size was measured).
- Concurrency inside one object beyond four typists and one writer saving every
  half second.
- `recent` is measured in rows only. What its statements cost in time and CPU
  beside URI order was not measured (the machine was shared while this was
  written). It asks each locator alone, two statements a round.
- D1.
