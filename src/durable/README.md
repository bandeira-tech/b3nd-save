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
the index's scope, table, `textOf`, `timeOf`, prefix lists and deadline; the
follower's prefix, batch and retry.

`search.timeOf` is the protocol's time of a record, or `null` for none. With
one, the index is made to keep times and `read` answers `x-order=recent`
([by order](#by-order)); with `null`, `recent` is refused. An object whose index
was made before it had a `timeOf` keeps that index as it is: it answers in URI
order and by `relevance`, refuses `recent`, and says so in `status()`. To have
`recent` there, drop the index's tables (`{table}_docs`, `_fts`, `_vocab`,
`_layout`) and the follower's saved position (`{table}_follow`) before the node
is built; the node makes the index anew and the follower fills it from the
records.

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
| the same with a `timeOf`: `x-order=recent` among its orders       | seeds 1–6, prefix lists `[]`, `[1,2,3]` | pass   |
| `observeConformance` over the journal, in the object              | seeds 1–4, retention unbounded and 200  | pass   |
| `observeConformance` from a Worker, through the object's RPC stub | seeds 1–3                               | pass   |
| a search, a `status`, over the same stub                          | 3                                       | pass   |

The first row is now two seeds without a `timeOf` (`recent` must be refused);
the twelve runs with prefix lists carry one.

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
- `recent` is measured in rows only. What its statements cost in time and CPU
  beside URI order was not measured (the machine was shared while this was
  written). It asks each locator alone, two statements a round.
- One statement for a whole batch. Durable Object SQLite refused a compound
  `SELECT` of more than 5 terms here ("too many terms in compound SELECT"), and
  `ftsSearch` puts up to 40 locators in one (`BATCH_STATEMENT`). When that
  statement fails each search is asked alone, so answers are right, but a read
  of more than 5 locators runs a failed statement and then one per locator (20 a
  side for the 20 places measured above). Not changed here.
- D1.
