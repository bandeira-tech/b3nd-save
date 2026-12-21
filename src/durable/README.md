# A node inside a Durable Object

`@bandeira-tech/b3nd-save/durable`: a b3nd node whose records, journal and
search index live in one SQLite-backed Cloudflare Durable Object, and what FTS5
search costs there, measured in `workerd`.

Status: on `feat/search-durable-object` only. Nothing here is released.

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
bytes is refused.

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

## The adapter

```ts
import { durableExecutor } from "@bandeira-tech/b3nd-save/durable";

const executor = durableExecutor(ctx.storage, (cost) => {
  rowsRead += cost.rowsRead; // per statement, from its cursor
  rowsWritten += cost.rowsWritten;
});
```

`sql.exec` is synchronous, as the `SqliteExecutor` seam is, so every store and
index in this package runs on it unchanged. A transaction is `transactionSync`,
and one asked for inside it joins it. `meter` is required (`null` counts
nothing): it is handed each statement's `rowsRead` and `rowsWritten`, the
numbers a Durable Object is billed by, and nothing about what the statement was.

## The node

`durableSearchNode` composes what [`../OBSERVE.md`](../OBSERVE.md) recommends
for a single writer, the object itself:

- `receive` writes through a `SaveClient` over a journalled `SqliteStore`: each
  record and its journal entry in one transaction;
- `observe` is the journal's (`observeJournal`, resumable), nudged by that
  client's emitter, so a local write is seen at once and the poll is a safety;
- a follower tails the journal into an FTS5 index (`ftsSearch` over
  `alreadyKept`) and saves its position in a table of the object, so an object
  woken after eviction reads the journal from there and does not sweep;
- `read` answers `?search=` from the index and every other locator from the
  records; `status` adds the follower's lag.

Every knob is required: the journal's layout, entry, retention, page and poll;
the index's scope, table, `textOf`, prefix lists and deadline; the follower's
prefix, batch and retry.

A search finds a write once the follower has handed it on, moments after
`receive` returns. `follower.caughtUp()` waits for it, but it waits for two idle
looks of the journal, and with no write to nudge them they come at the poll: a
long poll makes `caughtUp()` slow, not the index. A pending poll timer also
keeps the object awake.

## Conformance, in `workerd`

`B3ND_WORKERD=<workerd binary> deno test -A src/durable/durable.test.ts` bundles
`tests/durable/worker.ts` and runs it in `workerd`, objects on a local disk:

| check                                                             | runs                                    | result |
| ----------------------------------------------------------------- | --------------------------------------- | ------ |
| `searchConformance`, each read once the follower is caught up     | seeds 1–6, prefix lists `[]`, `[1,2,3]` | pass   |
| `observeConformance` over the journal, in the object              | seeds 1–4, retention unbounded and 200  | pass   |
| `observeConformance` from a Worker, through the object's RPC stub | seeds 1–3                               | pass   |
| a search, a `status`, over the same stub                          | 3                                       | pass   |

The first run found that a journalled write of more than about 30 records failed
in the object ("too many SQL variables"): the journal's batched statements bound
up to 30,000 values. They now bind at most 100.

## Measured

`B3ND_WORKERD=<binary> deno run -A tests/durable-measure.ts --runs=3`. The
fixture (`tests/durable/fixture.ts`): 20 places of notes, tasks, contacts,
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
**The machine carried other agents' work: load average 5.6 to 22 during the
runs** (recorded per step in the JSON); rows and bytes do not depend on it,
times do.

### Rows and bytes per keystroke

| scale | places | find: rows read | find: bytes | FTS5: rows read (max) | FTS5 `[1,2,3]`: rows read | FTS5: bytes |
| ----- | ------ | --------------- | ----------- | --------------------- | ------------------------- | ----------- |
| 1×    | 2      | 802             | 256 KB      | 149 (519)             | 135                       | 2.0 KB      |
| 1×    | 5      | 2,005           | 634 KB      | 338 (1,091)           | 324                       | 4.8 KB      |
| 1×    | 20     | 8,020           | 2.5 MB      | 1,334 (4,591)         | 1,320                     | 19.7 KB     |
| 5×    | 2      | 4,002           | 1.3 MB      | 426 (1,146)           | 404                       | 1.7 KB      |
| 5×    | 5      | 10,005          | 3.2 MB      | 995 (2,637)           | 972                       | 4.6 KB      |
| 5×    | 20     | 40,020          | 12.7 MB     | 4,006 (10,343)        | 3,984                     | 20.3 KB     |

The find reads every record of every place on every keystroke; FTS5 reads 5 to
10 times fewer rows and answers 130 to 740 times fewer bytes. Its costliest
keystrokes are the first one or two letters:

| one search, 20 places, 5× | candidates (MATCH) | walk (`_docs`) | page's records | vocabulary, other | total |
| ------------------------- | ------------------ | -------------- | -------------- | ----------------- | ----- |
| `s` (dense)               | 620                | 960            | 100            | 46                | 1,726 |
| `Ko` (two letters)        | 3,628              | 5,472          | 100            | 46                | 9,246 |
| `Kountoustru` (a name)    | 700                | 624            | 100            | 15                | 1,439 |
| `husrous` (rare)          | 92                 | 0              | 45             | 15                | 152   |

Per locator, the first round asks the engine for 16 candidates and walks 48
records whatever the `limit` (`FIRST_ROUND`, `WALK_RATIO` in
`../search/fts5.ts`), so a one-letter keystroke costs about 86 rows a place to
answer 5. Two letters are the worst: matches neither dense enough for the walk
nor rare enough for the engine, so both sides double for several rounds. A first
round sized from `limit` is the lever left; it is not pulled here.

`rowsRead` counts rows that come out of a statement, the FTS5 table's included,
and not FTS5's reads of its own segments: a `count(*)` over 20,000 matches read
20,000 rows; a `LIMIT 10` read 9.

### Time, CPU, deadlines

| scale | places | find p50 / p95 ms | find CPU ms | FTS5 p50 / p95 ms | FTS5 CPU ms | FTS5 `[1,2,3]` p50 / p95 ms | FTS5 `[1,2,3]` CPU ms |
| ----- | ------ | ----------------- | ----------- | ----------------- | ----------- | --------------------------- | --------------------- |
| 1×    | 2      | 6 / 10            | 6.4         | 1 / 3             | 1.0         | 0 / 1                       | 0.6                   |
| 1×    | 20     | 275 / 1,646 \*    | 123         | 9 / 41            | 11          | 10 / 29                     | 8.0                   |
| 5×    | 2      | 39 / 57           | 39          | 3 / 18            | 4.5         | 1 / 3                       | 1.3                   |
| 5×    | 5      | 131 / 572         | 116         | 7 / 38            | 9.1         | 2 / 12                      | 5.0                   |
| 5×    | 20     | 363 / 505         | 338         | 24 / 142          | 30          | 8 / 32                      | 14                    |

\* load average rose from 9.6 to 22 during this step.

Four typists at once on one object, 5×, 20 places, at the client: find 1,488 /
2,471 ms p50 / p95; FTS5 142 / 446; FTS5 `[1,2,3]` 40 / 118.

`deadlineMs` of 300, 500 and 2000 gave the same rows and, within noise, the same
times. Of 6,480 FTS5 searches across the three deadlines, **none was partial**;
one configuration had a blank answer in its median run (1 of 50: 5×, 20 places,
four typists, 300 ms), where the other typists' work inside the object counted
against its clock. At these sizes the deadline does not bind; see
[the clock](#the-clock) for why a deployed object may not keep it at all.

### Prefix lists

| scale | database, `[]` | database, `[1,2,3]` | 1–2 letter keystrokes, 20 places: rows read | p50 ms, `[]` → `[1,2,3]` |
| ----- | -------------- | ------------------- | ------------------------------------------- | ------------------------ |
| 1×    | 9.30 MB        | 9.93 MB (+6.7 %)    | 2,838 → 2,807                               | 40 → 20                  |
| 5×    | 45.8 MB        | 48.7 MB (+6.3 %)    | 3,974 → 3,943                               | 83 → 10                  |

Prefix lists buy time, not rows: the merge they spare happens inside FTS5, which
`rowsRead` does not count, and they spare the vocabulary lookup (31 rows).

### Writes and storage

Rows written per record, one `receive` per record (batches of 200 in brackets):

| mode                                          | new    | rewritten | deleted | database 1× / 5× |
| --------------------------------------------- | ------ | --------- | ------- | ---------------- |
| records only                                  | 3 (3)  | 1         | 1       | 4.1 / 20.2 MB    |
| records and journal                           | 6 (6)  | 4         | 4       | 6.3 / 31.3 MB    |
| records and FTS5 in the same `receive`        | 6 (6)  | 4         | 3       | 7.0 / 34.7 MB    |
| journal, follower, FTS5 (`durableSearchNode`) | 10 (9) | 8         | 7       | 9.3 / 45.8 MB    |
| the same, journal at its retention            | 11     | 9         | 8       |                  |

The follower's design costs four rows a write more than indexing in the same
`receive`: three for the journal entry, one for its saved position (once per
batch it hands on), and one more once the journal is full and each write deletes
the oldest entry. Writes are billed at a thousand times reads.

### Memory and cold wake

The `workerd` process's resident size, a fresh process, one object woken, one
typist's session over 20 places: find 43.6 → 98.7 MB at 1×, 44.3 → 442.8 MB at
5×; FTS5 43.7 → 48.2 MB and 44.3 → 52.7 MB. A Durable Object's isolate has 128
MB; reading 12.7 MB of records a keystroke does not fit beside much else.

Cold wake, the process restarted over the same disk, then the first search of
one object (5 places, three letters): at 5× (load 8), 29 ms to start the process
and 15 to 19 ms to answer, the object's build taking 2 to 3 ms and reading 47
rows (the tables checked, the follower's position); at 1× (load 17), 88 to 131
ms and 26 to 65 ms. A restart reads the journal from the saved position and
sweeps nothing. This is a local process start, not Cloudflare's: placement,
isolate start and storage open there are not measured.

## What is not proven

- FTS5, its options and `rowsRead` accounting on the deployed service: only the
  documentation's word and local `workerd`.
- The clock: whether `sql.exec` moves a deployed Worker's clock, and so whether
  `deadlineMs` ever cuts a search there.
- Production cold starts, eviction, and memory per isolate (only the local
  process's resident size was measured).
- Concurrency inside one object beyond four typists, and writes landing while
  typists search.
- D1.
