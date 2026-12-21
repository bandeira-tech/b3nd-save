# Rehearsal: the search branches, joined

A rehearsal branch, `rehearsal/search-all`. It proves that tonight's search
branches compose and closes three promises made to an adopter. It changes no
product branch and is not meant to be merged as it is: it is the reviewer's map
for the real merge.

## What was merged

Base: `origin/feat/search-cost` at `51814d5`. Merged into it, in this order:

| branch                               | head      | how                               |
| ------------------------------------ | --------- | --------------------------------- |
| `origin/feat/search-text-and-recent` | `7b3bcc4` | 10 files in conflict, hand merged |
| `origin/fix/search-engine-load`      | `cfba40e` | clean but for `CHANGELOG.md`      |

Both branch from `60682ad`. The second touches Neo4j only (`neo4j.ts`, its test,
`mod.ts`, three docs) and needed nothing but both sides of the changelog.

## What needed hand work

All in the first merge.

- **`src/search/fts5.ts`** (4 conflicts).
  - `recent()` took `tick` and called `executor.query(...).rows`. It now takes
    `ask` and reads through `ask.query`, so its statements are in the cost
    report, and counts `ask.tally.rounds++` once a round.
  - Its first round is `firstRound(want)` where it was `max(16, limit + 1)`, and
    it doubles to `FIRST_ROUND_MOST`.
  - It runs no compound statement (each locator is asked alone, two statements a
    round), so `batch` has nothing to chunk there.
  - `apply(changes, known?, within?)`: the cost branch's `within` (the store's
    own transaction) and the recent branch's time columns. The cost branch's
    parameter `held` is `known` here, because the recent branch uses `held` for
    the columns read.
  - `status()` names the orders (recent's part) and what `receive` does (cost's
    part).
- **`src/durable/mod.ts`** (3 conflicts): one `FtsIndexOptions` with `timeOf`
  for both index modes; provisioned with `times: search.timeOf !== null`. The
  recent branch's own `ftsSearch(reader, …)` is gone: the cost branch's
  `gatedFtsSearch` is the one reader.
- **The inline index keeps the time in the store's transaction** with no change
  to `indexed.ts` or `SqliteStore`: `indexed()` writes through `index.changeFor`
  and `index.apply(changes, undefined, tx)`, and both carry the time after the
  merge. Checked in `workerd` (below).
- **Required knobs.** Every `FtsSearchOptions` literal has `timeOf`, `cost`,
  `receive`, `batch`; every provision call has `times`. Deno found 16 places
  (`durable.test.ts`, `declared.test.ts`, `indexed.test.ts`,
  `tests/durable/long.ts`, `tests/durable/mount.ts`). `tests/durable/worker.ts`
  and `tests/durable/durable-bench.ts` are `@ts-nocheck`: three
  `durableSearchNode` calls in the worker lacked `timeOf` and were found by
  reading.
- **`tests/durable/worker.ts`** (5 conflicts): `/conformance/search` takes both
  `mode` (cost) and `times` (recent); `/conformance/cost` takes `mode`, keeps
  times, and asks `x-order=recent`.
- **`tests/durable/durable-bench.ts`** (5 conflicts) and
  **`tests/durable-measure.ts`** (1): the recent branch built its own "inline"
  node; the cost branch's `index: "inline"` replaces it. One `#searchOptions`
  with `receive: "pass"`, `batch: 5` and a `cost`. `writeCost` runs both sides'
  phases.
- **`src/search/fts5.test.ts`**: one import conflict; two tests pinned to the
  old behaviour were updated (the first round of `recent` is 6 candidates and 18
  records for `limit=5`, where it was 16 and 48; `status()` no longer ends with
  the orders).
- **`CHANGELOG.md`, `src/durable/README.md`**: both sides kept. One README
  bullet from the recent branch was dropped, not kept: "a compound `SELECT` of
  more than 5 terms … Not changed here", which the cost branch's `batch` fixed.

## The three promises

1. **A declaration that names a `time` is always served with `x-order=recent`.**
   A disagreement is an error at mount.
   - `declaredSearch` (`src/search/declared.ts`): when it takes a declaration
     that names a time, at mount and at `declare`, it asks the layer one search
     in `x-order=recent` (one URI, no rows, under the literal prefix of the
     declaration's first cover). A layer that refuses the order refuses the
     mount, and the message says what to do. `rank.ts` exports `refusesOrder`.
   - `durableSearchNode` (`src/durable/mod.ts`): given a `timeOf` over an index
     made without times it throws when built, naming the tables to drop.
   - No time: `recent` is refused as before. `ftsSearch` on its own is as it
     was.
   - Tests: `declared.test.ts`, "a declaration that names a time is refused, at
     mount and at declare…"; `durable.test.ts`, "a node given a timeOf refuses
     an index made without times…" (both index modes).
2. **The cursor's shape is pinned in `searchConformance`**
   (`src/search/conformance.ts`, "The cursor slot"): the slot's locator keeps
   the path as asked, `search`, and `x-search.index` (the one asked; with the
   new option `index`, the default's name; none otherwise). Checked on every
   page, alone and in a batch.
   - **No engine failed it.** Scan, postings, FTS5, Elasticsearch and Neo4j
     build the slot with `answerPage`, and `declaredSearch` names its index on
     it.
   - `index` is optional, as every option of the check is: a subject with no
     default index gives none, and its cursor must then name none.
   - Tests: `text.test.ts`, three flawed subjects fail it (`cursorPath`,
     `cursorSearch`, `cursorIndex`); `declared.test.ts`, a search naming no
     index answered under a default one.
3. **`./search/refusal`**, a light export of `isSearchRefusal`, `searchRefusal`
   and the codes: `deno.json` exports, the `check` task, `scripts/build-npm.ts`.
   `light.test.ts` walks its module graph (`refusal.ts` and nothing else) and
   checks `./search` exports the same functions.

## Proof

- `deno task check`, `deno lint`, `deno fmt --check`: clean.
- `deno task test`: 1,378 passed, 0 failed, 23 ignored: the two `workerd` tests
  and the ones that need a live Elasticsearch, Neo4j, Postgres, MySQL or Redis.
- The `workerd` suite, with the real binary
  (`B3ND_WORKERD=<binary> deno test -A src/durable`): 14 passed, 0 failed, none
  ignored. Without `B3ND_WORKERD` the two `workerd` tests are skipped, so the
  pre-push hook does not run them.
- In `workerd`, `recent` passes `searchConformance` in both index modes: seeds 1
  to 6 with prefix lists `[]` and `[1,2,3]`, `inline` and `follow` (24 runs),
  and is refused in both with no `timeOf` (4 runs). The inline index mounted on
  an operator's node (`tests/durable/mount.ts`) passes with `recent` too.
- In `workerd`, the cost report counts `recent`'s statements: for two reads in
  `x-order=recent`, in both index modes and with both prefix settings,
  `statementsRefused` is 0, the object's meter equals the report row for row and
  statement for statement, the rows come latest first, and the rounds are the
  three the fixture should take.

### Rows written, with the time kept

`tests/durable-measure.ts --phases=timed-writes --scales=1`, in `workerd`: rows
written per record write, `index: "inline"`, the index without times and with.

| write                    | no time | with the time |
| ------------------------ | ------- | ------------- |
| new record               | 6       | 7             |
| rewrite, words and time  | 4       | 5             |
| the same again           | 1       | 1             |
| the time alone           | 1       | 3             |
| the words alone          | 4       | 4             |
| tombstone (no text)      | 3       | 3             |
| written again with words | 4       | 5             |
| delete                   | 3       | 3             |

The statements a write runs are the same with the time and without (4 for a new
record): the time is in the row the words are in, written in the store's own
transaction. Behind the follower the differences are the same (10 and 11 for a
new record).

### Rows read per keystroke, `recent`

`tests/durable-measure.ts --phases=orders --scales=1,5 --places=20`, in
`workerd`. Rows only, nothing timed. 20 places, `limit=5`, the mean of three
words (the costliest in brackets), no prefix lists, scope given as the places.
"Before" is the recent branch's table.

| scale | letters | before        | after         |
| ----- | ------- | ------------- | ------------- |
| 1×    | 1       | 1,711 (1,711) | 755 (843)     |
| 1×    | 2       | 2,144 (2,477) | 1,855 (2,505) |
| 1×    | 4       | 838 (1,711)   | 652 (1,214)   |
| 5×    | 1       | 1,711 (1,711) | 777 (909)     |
| 5×    | 2       | 2,474 (3,295) | 2,029 (3,135) |
| 5×    | 4       | 2,598 (5,944) | 2,199 (5,726) |

With prefix lists `[1,2,3]`: 724 / 1,824 / 642 at 1× and 746 / 1,998 / 2,189 at
5×. `relevance` reads exactly what the recent branch measured (16,772 at 1×, one
letter), which says the two runs measured the same thing.

## What does not hold, or is not proven

- **The smaller first round costs more where the scope is one entry above the
  places.** `recent` read 9,848 / 6,224 / 3,992 rows at 1× and 11,017 / 20,191 /
  5,961 at 5×; before, 10,617 / 5,836 / 3,715 and 11,018 / 18,414 / 6,130. Up to
  a tenth more on two letters: each place's walk passes the other places'
  records, and a first round of 18 often needs the round after. `fts5.test.ts`
  pins it (one or two rounds there, never more).
- **Promise 1 in `declaredSearch` is a real read of the layer.** It is asked as
  a reader would ask, because the search contract has no other way to ask a node
  which orders it answers. So:
  - the layer's own `cost` listener is told of one read at mount (the node's own
    is not);
  - over an engine that does not answer, the mount waits for the layer's
    deadline once;
  - a scan layer reads its region once at mount;
  - only a refusal of the order fails the mount. A layer whose refusal does not
    carry `INVALID_URI` and `refuseOrder`'s words (a node behind a transport
    that rewrites errors) passes, and refuses at read time as before;
  - with a template scope the one search starts outside the scope, and FTS5
    answers the order first and the scope second. The check leans on that order.
- **Promise 1 breaks mounts that disagreed, by design.** Layers in
  `declared.test.ts` that ignored the declaration's time had to be given it. A
  deployed Durable Object whose index was made before it had a `timeOf` no
  longer builds: its tables must be dropped first. That needs a migration step
  before the real merge ships.
- **Promise 2 was not run against a live Elasticsearch or Neo4j.** No container
  was started for the rehearsal. They pass by reading (`answerPage`), and their
  live conformance runs must be made before the real merge.
- **`src/durable/README.md`, "By order", is partly from before the merge.** Only
  the 20-place rows were measured again. The 5-place rows, where one read's rows
  go, "No search word" and "An id in the text" are the recent branch's figures.
- **Most of the bench's phases were not run.** `durable-bench.ts` is not
  type-checked. `orders` (above) and `timed-writes` at 1× were run; `ids`,
  `rows`, `amid`, `writes`, `typing`, `memory` and `wake` were not.
- **`recent` asks each locator alone**: 113 to 174 statements a keystroke over
  20 places. Nothing was done about it here.
