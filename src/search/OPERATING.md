# Running search

How to put a search node in front of a store, fill and keep its index, and watch
it. What a match is and why it is answered this way: [`README.md`](README.md).
What a protocol's text is: [`PROTOCOLS.md`](PROTOCOLS.md).

Status: on `feat/search` only. Nothing here is released.

## Choosing a way to answer

All three give the same answers (`searchConformance` holds them to it). They
differ in what they read and write. Measured on one fixture of 16,302 records,
over one tenant's two regions (see [`README.md`](README.md#measured)):

|                                               | scan                  | FTS5 (`ftsSearch`)          | postings                                 |
| --------------------------------------------- | --------------------- | --------------------------- | ---------------------------------------- |
| runs on                                       | any node              | SQLite with FTS5, same db   | any store that lists in code-point order |
| rows read, absent / rare / dense (`limit=20`) | 5,301 / 5,301 / 3,363 | 0 / 12 / 124 (scope tokens) | 2 / 21 / 75                              |
| rows written per new record                   | +0                    | +3                          | 69 in all                                |
| storage against no index                      | ×1                    | ×1.47                       | ×31                                      |
| fill for records already held                 | nothing to fill       | `backfillFts`               | `backfillPostings`, one index at a time  |
| a client can index what it alone reads        | no                    | no                          | yes, under blinded words                 |

- Use FTS5 when the records live in SQLite with FTS5 (a Durable Object, D1 is
  untested, a local SQLite file). It reads little and writes little.
- Use scan when there is no index to keep, or as the first step before one. It
  writes nothing and only matches cross the wire, but it reads every record in
  scope where they are kept, except when a dense word and a `limit` stop it
  early. Behind a store that lists in code-point order, pass `ordered: true`.
- Use postings when the store is not SQLite, or when only the client can read a
  record's text. Its reads are the cheapest; its writes are dear.
- Use a search node (Elasticsearch, Neo4j) when search should run as a service
  of its own beside the store: to compare engines on the same data, to search
  across stores, or to keep search load off the store. See
  [Search nodes beside the store](#search-nodes-beside-the-store).

## Scan

```ts
import { MemoryStore } from "@bandeira-tech/b3nd-save/memory";
import { mapToBytes, SaveClient } from "@bandeira-tech/b3nd-save/clients";
import { BYTES_ENTITY } from "@bandeira-tech/b3nd-save/entity";
import { jsonText, searchable } from "@bandeira-tech/b3nd-save/search";

const store = new MemoryStore();
await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
const records = new SaveClient(mapToBytes, BYTES_ENTITY, store);

const node = searchable(records, {
  textOf: jsonText, // the protocol's TextOf; see PROTOCOLS.md
  ordered: true, // the memory store lists in code-point order
  page: 256, // records asked of the store per read: required, no default
});

const [[, uris]] = await node.read([
  "mutable://app/orgs/o/u1/notes/{id}?search=dent&limit=20",
]);
```

`node` answers `?search=` locators and passes everything else, including
`receive`, to `records`.

A scan answers `x-order=relevance` as is, and `x-order=recent` when it is given
`timeOf` (the protocol's `TimeOf`; see
[`PROTOCOLS.md`](PROTOCOLS.md#a-protocols-time)). A ranked scan reads its whole
region whatever `ordered` says: the rows it answers first can be anywhere in it.

## FTS5

The index lives in the same database as the records, in tables named from
`table`: `{table}_docs`, `{table}_fts` and `{table}_layout`. Who writes it is a
choice the mount makes, with no default: with `receive: "index"`, as below, the
wrapper writes the index on `receive`, after the store has kept the records;
with `receive: "pass"` the wrapper only reads, and the index is written in the
store's own transaction
([On a node you already have](#on-a-node-you-already-have)) or by a follower
([Following with FTS5 or postings](#following-with-fts5-or-postings)).

```ts
import { type BindValue, Database } from "@db/sqlite";
import { mapToBytes, SaveClient } from "@bandeira-tech/b3nd-save/clients";
import { BYTES_ENTITY } from "@bandeira-tech/b3nd-save/entity";
import {
  type SqliteExecutor,
  SqliteStore,
} from "@bandeira-tech/b3nd-save/sqlite";
import {
  ftsSearch,
  type FtsSearchOptions,
  jsonText,
  provisionFtsSearch,
} from "@bandeira-tech/b3nd-save/search";

const db = new Database("records.db");
const executor: SqliteExecutor = {
  query(sql, args) {
    const rows = db.prepare(sql).all(...((args ?? []) as BindValue[]));
    return { rows: rows as Record<string, unknown>[] };
  },
  transaction(fn) {
    db.exec("BEGIN");
    try {
      const out = fn(executor);
      db.exec("COMMIT");
      return out;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  },
};

const store = new SqliteStore("t", executor);
await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
// Once, by whoever owns the db. `prefixes`: search-word lengths kept as
// prefix lists (see "Short searches" below); `[]` keeps none. `times`:
// whether the index keeps each record's time (see "Latest first" below).
provisionFtsSearch(executor, "t_search", { prefixes: [1, 2, 3], times: false });

const options: FtsSearchOptions = {
  executor,
  textOf: jsonText,
  // The protocol's time of a record, for x-order=recent; null: none.
  timeOf: null,
  table: "t_search",
  // What is indexed, and what may be searched: prefixes, or templates whose
  // holes are whole segments.
  scope: ["mutable://app/orgs/{org}/{account}/notes/"],
  // Who writes the index: "index", this node, after the node behind has
  // kept the records; "pass", somebody else (see "On a node you already
  // have"). Required.
  receive: "index",
  // The most a read may take; kept between statements (see "A stalled
  // engine"). backfillFts does not read it.
  deadlineMs: 2_000,
  // The most searches one statement asks about: what this database takes
  // as terms of a compound SELECT, 40 at most. A Durable Object takes 5.
  batch: 40,
  // Told what each read cost, or null to tell nobody (see "Charging a
  // read"). backfillFts does not read it.
  cost: null,
};
const records = new SaveClient(mapToBytes, BYTES_ENTITY, store);
const node = ftsSearch(records, options);

const [[, uris]] = await node.read([
  "mutable://app/orgs/o/u1/notes/{id}?search=dent&limit=20",
]);
```

`scope` decides two things. Records under it are indexed. And a search is
answered only when its literal prefix lies under one entry; any other search is
refused with `SearchError` (`400` over b3nd-move), since what is outside was
never indexed. A scope written as a template with the owner as a hole means a
search with a hole in the owner's place is refused (see [Doors](#doors)).

The database must compare text by code point, which SQLite does by default; the
wrapper checks once and refuses searches when it does not.

### Charging a read

A door in front of the node charges the key that asked. The executor's meter
says what each statement cost and not whose it was: a batch of searches shares
its statements (one per round for every locator, each word looked up once), and
reads in flight take turns between their awaits. The join that is exact for a
plain read, one reader and one locator at a time
(`src/sqlite/meter-above-the-store.test.ts`), would undo the batch here. So the
node counts its own statements, read by read, and tells `cost`:

```ts
import {
  ftsSearch,
  type FtsSearchOptions,
  type SearchCost,
} from "@bandeira-tech/b3nd-save/search";
import type { ProtocolInterfaceNode } from "@bandeira-tech/b3nd-core/types";

declare const records: ProtocolInterfaceNode;
declare const options: FtsSearchOptions; // as above
declare function charge(key: string, cost: SearchCost): void;

// The door keeps who asked by the array it reads with.
const asking = new WeakMap<readonly string[], string>();
const node = ftsSearch(records, {
  ...options,
  cost: (cost, locators) => {
    const key = asking.get(locators);
    if (key !== undefined) charge(key, cost);
  },
});

async function read(key: string, locators: string[]) {
  asking.set(locators, key);
  return await node.read(locators); // `cost` has been told by now
}
```

`cost` is required; `null` tells nobody. It is told once per `read`, answered or
thrown, after the answer is built and before `read` settles, with the array
`read` was given. It cannot change the read: it runs outside the deadline, what
it throws is dropped, and a promise it returns is not awaited.

| field                                      | what it counts                                                                                                       |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `locators`, `searches`                     | locators asked, and the searches among them                                                                          |
| `statements`, `rounds`                     | statements the index was asked for the read (those the engine refused included), and rounds of asking                |
| `statementsRefused`                        | statements the engine refused, of those; above 0 something is failing (a `batch` over the engine's cap cannot mount) |
| `rowsDrained`                              | rows those statements handed back: what an executor that charges each drained row sees for them                      |
| `rowsRead`, `rowsWritten`                  | rows they read and wrote by the driver's own count (`SqliteExecutorResult.rowsRead`); `null` when it does not say    |
| `recordsRead`                              | records the node behind answered for the pages' rows                                                                 |
| `rowsAnswered`                             | rows answered, over every search (cursor slots are not rows)                                                         |
| `elapsedMs`                                | from the call to the answer, the node behind included                                                                |
| `refusals`                                 | searches refused in their slots, counted by code                                                                     |
| `threw`                                    | the read threw instead of answering; what it spent before is still counted                                           |
| `slots[]`: `at`, `rowsAnswered`, `refused` | per search, only what is exactly its own: the rows it was answered, the code it was refused with                     |

What is shared, and cannot be split by locator: `statements`,
`statementsRefused`, `rounds`, `rowsDrained`, `rowsRead`, `rowsWritten`,
`recordsRead` and `elapsedMs`. One statement asks about every locator still
going, a search word is looked up once for the batch, the rows of every page are
one read of the node behind (a URI two pages share is read once), and a cursor
counts rows per statement, not per part of one.

What is not this node's: the rows of the pages are read by the node behind, and
a plain locator passes to it untouched. Over a `SqliteStore` a record read is
one statement, one row read and one row drained, so the rows an executor drains
for the searches of a read are `rowsDrained + recordsRead`, and the rows a
Durable Object bills are `rowsRead + recordsRead`. Both sums were checked: the
first against a counting executor here, the second against the object's meter in
`workerd`. An executor reports its cursor's counts by handing them back with the
statement's rows (`{ rows, rowsRead, rowsWritten }`), as `durableExecutor` does;
one that does not leaves `rowsRead` and `rowsWritten` `null`, never a guess.

When the allowance a door keeps for an asker is used up, it answers the search's
slot with a refusal, never a shorter read or an empty page:
`searchRefusal("spent", message, <when it resets>)`. The code is provisional,
and only a door emits it; see
[`PROTOCOLS.md`](PROTOCOLS.md#spent-provisional-and-a-doors-only).

Behind `declaredSearch`, pass the listener `layer` is handed to each layer's
`ftsSearch` and give `declaredSearch` its own `cost`: it is told once per read,
with the layers' counts summed
([`DECLARATIONS.md`](DECLARATIONS.md#how-one-node-serves-several-declarations)).

### Short searches

`prefixes` in `provisionFtsSearch` names the search-word lengths, in letters,
that FTS5 keeps a prefix list for. It is required; `[]` keeps none. A word of
another length is answered by merging the list of every indexed word it starts,
once per search locator, and one or two letters start hundreds of words. On the
omnibar fixture ([README](README.md#omnibar)), 50 locators of one letter took 35
to 63 ms p50 with `[]` and 8 ms with `[1, 2, 3]`. The database holding the index
grew from 3.19 to 4.13 MB. Answers are the same either way.

A longer word that many records hold (`2026` in every dated record) is still
merged once per locator: 43 ms p50 for 50 locators, with or without prefix
lists.

`prefixes` is read when the tables are made. An index already there keeps what
it was made with; to change it, drop its tables, provision again and fill it
with `backfillFts`.

### Filling an index for records already held

`receive` indexes what is written through the wrapper. Records written before
the index existed, or past the wrapper, are filled in by `backfillFts`. It lists
the scope through the node behind, a page of 100 at a time in code-point order,
indexes each record the way `receive` does, and takes out of the index what the
store no longer holds. It writes nothing for a record the index already has
right.

Run it a budget at a time, for instance from a Durable Object alarm, carrying
the mark from one run to the next:

```ts
import {
  backfillFts,
  type FtsSearchOptions,
} from "@bandeira-tech/b3nd-save/search";
import type { ProtocolInterfaceNode } from "@bandeira-tech/b3nd-core/types";

/** One run; the mark to keep for the next, or null once the scope is done. */
async function fillSome(
  records: ProtocolInterfaceNode, // the node behind, not the wrapper
  options: FtsSearchOptions,
  mark: string | null,
): Promise<string | null> {
  const result = await backfillFts(records, options, {
    from: mark ?? undefined,
    budget: 500,
  });
  // result.records: how many records this run listed from the store.
  // result.mark: the last URI it did, or null when the whole scope is done.
  return result.mark;
}
```

A run stops at the first page boundary after `budget` records. On the fixture
above, a budget of 500 filled the index in 33 runs of at most 36 ms each.

When `mark` comes back `null`, the index is in step and the fill is finished.
Keep that fact (a row, a flag) and do not run the fill again: `receive` keeps
the index in step from then on. A rerun over an index that needs nothing still
lists the whole scope from its head and reads the index beside every page; on
the fixture a rerun that wrote nothing read about 29,500 rows. Run it again only
to repair an index you know is out of step (see
[When the index and the records disagree](#when-the-index-and-the-records-disagree)).

### Latest first

`x-order=recent` orders matches by the protocol's time, latest first.
`ftsSearch` answers it when two things are so, and refuses it otherwise:

- the node has a `timeOf` (see [`PROTOCOLS.md`](PROTOCOLS.md#a-protocols-time));
- the index was made with `times: true`, so it holds a time for every record.

```ts
provisionFtsSearch(executor, "t_search", { prefixes: [1, 2, 3], times: true });
const node = ftsSearch(records, { ...options, timeOf: noteTime });

await node.read([
  "mutable://app/orgs/o/u1/notes/{id}?search=de&x-order=recent&limit=5",
]);
```

The time is kept in the record's row of `{table}_docs` and in one index over it,
`{table}_recent`, ordered by scope entry, then latest first, then URI. A page is
found both ways at once, a round at a time, as a page in URI order is: the
engine's candidates (cheap for a word few records hold), and a walk of that
index that checks each record's words and stops at `limit + 1` matches (cheap
for a word most hold, which is what one or two letters are). So `recent` costs
about what URI order costs, not what `relevance` costs. Measured in a Durable
Object: [`../durable/README.md`](../durable/README.md#by-order).

What it costs to keep, in rows written on Durable Object SQLite: one more per
new record; one more for a rewrite that moves the words and the time; two for a
rewrite that moves the time alone; none for a rewrite that leaves the time, or
for a delete.

**Give `scope` as the prefixes searches start at.** Each record's time is filed
under the scope entry it is in, once, whatever its depth. A search that starts
at an entry's own prefix (`scope: ["mutable://app/orgs/{org}/{account}/"]`, a
search under `mutable://app/orgs/o/u1/`) walks that entry's records only. One
that starts deeper (`…/u1/notes/`) walks the entry's records past those outside
its folder. With one entry above everything (`scope: ["mutable://app/"]`) every
`recent` search walks every record of the node, latest first, until it has its
page or the engine's side is done: 2 to 7 times the rows on the measure above.

**An index made before, or made with `times: false`, holds no time.** Given a
`timeOf`, the node still answers from it in URI order and by `relevance`, and
refuses `x-order=recent` (`SearchError`, a 400) instead of answering in an order
it cannot know; `status()` says so. That is `ftsSearch` on its own. The two
nodes that take the choice from somewhere else do not leave it to be found read
by read: `declaredSearch`, for a declaration that names a `time`, and
`durableSearchNode`, given a `timeOf`, refuse to mount over such an index, and
say what to drop. `times` is asked of a new index only, so provisioning again
does not change it. To have `recent`:

1. drop `{table}_docs`, `{table}_fts`, `{table}_vocab` and `{table}_layout`;
2. call `provisionFtsSearch(executor, table, { prefixes, times: true })`;
3. fill it with `backfillFts`, a budget at a time, with the `timeOf` in its
   options.

An index that keeps times is marked `FTS_LAYOUT_TIMES` (3), and refuses a node
with no `timeOf`, which would write records with no time. Code from before times
were kept refuses it too (it reads layout 2 only), for the same reason. Changing
a `timeOf` is like changing a `textOf`: records keep the time they were indexed
with until they are written again, or until `backfillFts` runs over the scope,
which rewrites each time that differs and nothing else. Changing `scope` is
another matter: the entry a record is filed under, like its scope tokens, is
written when the record is first indexed and not again, so an index whose scope
changed is dropped and filled anew.

A time is any finite number. The index keeps it as text that orders as the
numbers do (`recencyOf`), since not every SQLite driver binds a large whole
number as it is: 1e21 is kept exactly.

### When the layout changes

What the index's rows mean is versioned, and the version is kept in
`{table}_layout`: `FTS_LAYOUT` (2), or `FTS_LAYOUT_TIMES` (3) for an index that
keeps times. An index written by another layout is refused, not searched: both
`ftsSearch` and `backfillFts` throw
`…has layout none, this code reads layout 2 and, with times, 3; drop its tables, provision again and fill it with backfillFts`.
It would otherwise answer "nothing found" for records it holds.

To move an index to a new layout:

1. drop `{table}_docs`, `{table}_fts`, `{table}_vocab` and `{table}_layout`;
2. call `provisionFtsSearch(executor, table, { prefixes, times })`;
3. fill it with `backfillFts`, a budget at a time.

`provisionFtsSearch` never marks an index it did not make: an older index (docs
table present, layout table absent) is left unmarked, so it stays refused until
it is dropped.

### On a node you already have

`ftsSearch` with `receive: "index"` is a node in front of a node: it writes the
index after the store has kept the records, in a second transaction. An object
that already has its own executor, store and node, and wants the index in the
store's own transaction, mounts two pieces instead and hands nothing over:

- **the write side, where the store is made:** `indexed(store, …)`, a store
  around the store, as `journalled` is. Its `write` is the store's write and the
  index's in one transaction, the store's own;
- **the read side, around the node:** `ftsSearch(node, { …, receive: "pass" })`
  answers `?search=` locators and passes every other locator, and every
  `receive`, `observe` and `status`, to `node` untouched.

```ts
import type { ProtocolInterfaceNode } from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "@bandeira-tech/b3nd-save/clients";
import { BYTES_ENTITY } from "@bandeira-tech/b3nd-save/entity";
import {
  type SqliteExecutor,
  SqliteStore,
} from "@bandeira-tech/b3nd-save/sqlite";
import {
  type FtsIndexOptions,
  ftsSearch,
  indexed,
  interpret,
  provisionFtsSearch,
} from "@bandeira-tech/b3nd-save/search";

// Yours already: the object's storage, and a wrapper in front of your node
// (here one that keeps a tail: it adds rows of its own to each batch, answers
// its own locators, and passes the rest down).
declare const storage: {
  sql: {
    exec(sql: string, ...args: unknown[]): {
      toArray(): Record<string, unknown>[];
      rowsRead: number;
      rowsWritten: number;
    };
  };
  transactionSync<T>(fn: () => T): T;
};
declare function tailed(node: ProtocolInterfaceNode): ProtocolInterfaceNode;
// The app's own codec: one kind of payload is a frame, not JSON.
declare function decodeFrame(payload: unknown): unknown;

// Yours already: the executor. Any that keeps the seam will do.
const executor: SqliteExecutor = {
  query(sql, args = []) {
    const cursor = storage.sql.exec(sql, ...args);
    const rows = cursor.toArray();
    // Handing the cursor's counts back is what lets `cost` say the rows a
    // read read; without them it says `null`, and still the rows drained.
    return { rows, rowsRead: cursor.rowsRead, rowsWritten: cursor.rowsWritten };
  },
  transaction: (fn) => storage.transactionSync(() => fn(executor)),
};

// What the app's records say, as data. `covers` names the records, `except`
// the leaves inside them that are not records, and `decode` the codec you
// register under that name.
const notes = interpret({
  name: "app.notes",
  version: 1,
  covers: ["mutable://app/accounts/{account}/notes/{id}"],
  except: ["mutable://app/accounts/{account}/notes/index"],
  decode: "frame",
  text: ["/title", "/body"],
}, { decoders: { frame: decodeFrame } });

// `times: true` when the declaration names a time: the index then keeps
// each record's time, written in the same transaction as its words.
provisionFtsSearch(executor, "t_search", {
  prefixes: [1, 2, 3],
  times: notes.timeOf !== null,
});
const index: FtsIndexOptions = {
  executor, // the one the store is made with: one transaction holds both
  textOf: notes.textOf,
  timeOf: notes.timeOf,
  scope: ["mutable://app/"],
  table: "t_search",
};

// The write side: where the store is made.
const store = indexed(new SqliteStore("t", executor), {
  ...index,
  // What of a stored record `textOf` reads: for BYTES_ENTITY, the bytes.
  payload: (record) => record.payload,
});
const client = new SaveClient(mapToBytes, BYTES_ENTITY, store);

// The read side: around the node, inside your wrapper.
const node = tailed(
  ftsSearch(client as unknown as ProtocolInterfaceNode, {
    ...index,
    receive: "pass", // the store below writes the index
    deadlineMs: 500,
    batch: 5, // a Durable Object's compound SELECT holds 5 terms
    cost: null, // or the door's listener: see "Charging a read"
  }),
);
```

What holds, checked over exactly this composition (`tests/durable/mount.ts`: in
`workerd`, and on every run of the unit suite over a stand-in that refuses a
transaction inside a transaction; the test is "an inline index mounts on an
existing node over any executor"):

- **One transaction a batch.** The records, whatever rows the wrapper added to
  the batch, and the index land together. When the index cannot be written, the
  store answers every entry of the batch as failed and nothing of it is kept.
  The index writes on the transaction the store opened and opens none, so it
  does not matter whether your executor joins a transaction asked for inside
  one. (A Durable Object does take a `transactionSync` inside one.)
- **A write is found by the next search.** Nothing follows the store: no
  journal, no follower, no position.
- **Rows that are not the app's records are stored and not indexed.** A store
  sees every row of a batch. `scope` says which rows are looked at; `textOf`
  says which have text. With a declaration, `covers` leaves out the wrapper's
  rows (`tail/<mount>/<pos>`, `tail-head/<mount>`) and `except` the leaf that
  folds a listing and repeats its children.
- **A tombstone drops the record out.** A record rewritten to a payload the text
  pointers find nothing in (`{ "deleted": true }`) has no words, and leaves the
  index as a deleted one does. So does a payload the decoder throws on.
- **Everything that is not a search passes untouched**, the wrapper's own
  locators included: it answers those before the node below sees them.
- **What `cost` reports is what your executor saw.** `rowsDrained` is every row
  the index's statements handed back for the read, and `recordsRead` the records
  your node read for the pages: an executor that charges each drained row to the
  read that ran the statement counted `rowsDrained + recordsRead` rows for a
  read of searches. On the write side the index drains one row per record it
  already holds (it looks up what the record said before) and none for a new
  one; those are the write's, not any read's.

Rows written per record in a Durable Object, on top of the record's own: 3 new,
3 rewritten with other words, none rewritten with the same, 2 rewritten to no
text, 2 deleted
([`../durable/README.md`](../durable/README.md#writes-and-storage)). Records the
store held before the index was mounted are filled in by
`backfillFts(client, index, { from, budget })`, a budget at a time.

Not built: an inline index around a store that also carries this package's
journal. `indexed` and `journalled` each need the store itself; a node that
wants both today follows the journal (`durableSearchNode` with
`index: "follow"`).

### When the index and the records disagree

With `receive: "index"`, `ftsSearch` writes the index after the store has kept
the records, in a transaction of its own. (With `indexed`, above, they are one
write, and none of this applies.) The two are not one write unless you make them
one:

- If the store refuses an output, the index does not take it.
- If the index cannot follow (its transaction throws), `receive` throws, but the
  store has already kept the records. Searches then answer what those records
  said before, until the index is repaired.
- A record written to the store past the wrapper is not indexed at all.

To make them one write, wrap `receive` in a transaction that may await, held by
whoever owns the database. On a Durable Object:

```
ctx.storage.transaction(() => node.receive(outputs))
```

A throw inside it undoes the store's writes and the index's together. The
executor must give `transaction(fn)` that runs `fn` synchronously and rolls back
when it throws (`ctx.storage.transactionSync` on a Durable Object); nested calls
must join the outer transaction.

Out of step either way, a search that asks for rows (`format=records`) and finds
a URI the store no longer has skips that row and asks the index again after it,
so the page still holds `limit` rows when that many follow. Behind a follower
that is the ordinary case, not a fault: the store took a delete the index has
not followed yet. A search for URIs reads no rows, so it can still name such a
URI until the delete is followed. `backfillFts` over the scope repairs both
directions: it indexes what the store has and the index lacks, and takes out
what the index has and the store lacks.

### Durable Objects

- FTS5 works in Durable Object SQLite: `contentless_delete`, `detail=none`,
  prefix lists, `fts5vocab` and `unicode61 remove_diacritics 2`, checked in
  local `workerd` (`src/durable/`). Cloudflare documents FTS5 (with `fts5vocab`)
  among the extensions a Durable Object supports.
- A statement may bind at most 100 values. The index's statements bind 40
  locators at most; the journal's batches are cut to 100.
- A compound `SELECT` may hold at most 5 terms ("too many terms in compound
  SELECT"); SQLite as it ships takes 500. A batch of searches is one `SELECT`
  per locator joined by `UNION ALL`, so `ftsSearch` takes a required `batch`,
  the most it puts in one statement: 5 there. A node whose `batch` its database
  refuses is refused when it is mounted, since otherwise every read of more
  locators would run a statement that fails and then ask each search alone.
  `durableSearchNode` sets it itself (`DURABLE_COMPOUND_SELECT`). A `VALUES` of
  many rows and an `IN` of many values are not compounds, and are taken.
- A `LIKE` or `GLOB` pattern may be at most 50 bytes. No statement here sends an
  address as a pattern: prefixes are compared exactly and walked as ranges, a
  search's template is matched in code, and a listing's glob is a `LIKE` only
  while its body fits. Checked with prefixes of 70, 100 and 120 bytes and a
  literal segment of 66 characters after a hole
  ([`../durable/README.md`](../durable/README.md#long-addresses)).
- `sqlite_version()` and `PRAGMA compile_options` are not authorized there;
  nothing here asks for them.
- Rows are billed by each statement's cursor (`rowsRead`, `rowsWritten`), writes
  at a thousand times the price of reads. FTS5 writes 3 rows per new record on
  top of the record's own, 3 for a rewrite with other words, 2 for a delete or a
  rewrite to no text. A rewrite that leaves a record's words as they were writes
  nothing to the index.
- The executor over `ctx.storage.sql` is `durableExecutor` in
  `@bandeira-tech/b3nd-save/durable`; it hands each statement's cursor counts to
  a meter. `durableSearchNode` composes the records and the index in one object,
  the index written in the write's own transaction (`index: "inline"`) or kept
  by a follower of a journal (`index: "follow"`). What each costs there:
  [`../durable/README.md`](../durable/README.md).
- Deployed, a Worker's clock does not move while its code runs, only on I/O.
  `deadlineMs` is kept by reading the clock between statements, which are
  synchronous; see [`../durable/README.md`](../durable/README.md#the-clock).

## Postings

`indexing` writes postings and a leaf per record beside the records, in the same
`receive`; `postingSearch` reads them by seeking.

```ts
import { MemoryStore } from "@bandeira-tech/b3nd-save/memory";
import { mapToBytes, SaveClient } from "@bandeira-tech/b3nd-save/clients";
import { BYTES_ENTITY } from "@bandeira-tech/b3nd-save/entity";
import {
  indexing,
  jsonText,
  type PostingLayout,
  postingSearch,
} from "@bandeira-tech/b3nd-save/search";
// Inside this package only; not on an exported path yet (see below).
import { nodeKeys } from "../template/seek.ts";

const store = new MemoryStore();
await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
const records = new SaveClient(mapToBytes, BYTES_ENTITY, store);

const layout: PostingLayout = {
  scope: "mutable://app/accounts/{account}/notes/",
  root: "mutable://app/accounts/{account}/.search/notes",
  heads: [], // head lengths to keep lists for; [1, 2, 3] makes short prefixes cheap
  words: true, // a list per whole word
};
const writer = indexing(records, { ...layout, textOf: jsonText });
const reader = postingSearch(records, { ...layout, keys: nodeKeys, page: 256 });

await writer.receive([
  ["mutable://app/accounts/ana/notes/1", new TextEncoder().encode('"dentist"')],
]);
const [[, uris]] = await reader.read([
  "mutable://app/accounts/ana/notes/{id}?search=dent",
]);
```

- Writes go through `indexing`, reads through `postingSearch`. A search
  `postingSearch` does not cover passes to the node behind, which refuses it.
- `page` is required: the most keys `postingSearch` asks the node behind for in
  one question (the measures here ran 256). It has no default.
- With `heads: []` and `words: true`, a six-word note writes about 7 outputs.
  Adding heads `[1, 2, 3]` makes short prefixes cheap and a save about 22
  outputs. Each output is a store row.
- `root` must sit beside the scope, inside the same walls, never under it; a
  layout that could put postings under its own scope is refused.
- `blind` turns heads into tokens the node cannot read (an HMAC under a key the
  client holds). The reader must be given the same function. It gives up
  whole-word lists.
- `indexing` sends the record, its postings and its leaf to the store in one
  `receive`. Whether that batch is all or nothing is the store's. If the record
  is refused, its leaf is put back as it was; if the record is kept and part of
  its index is refused, the record's result says
  `stored, but not all of its index was: …`. `backfillPostings` fills and
  repairs one index from what the store holds, and takes out the leaves of
  records the store no longer holds.
- Postings are never taken back when a record is rewritten. Every candidate is
  checked against the record's leaf, so answers stay exact, but stale postings
  stay too. `indexRecord` reports them as `stale`; nothing compacts them yet.

## Search nodes beside the store

`elasticsearchSearch` and `neo4jSearch` are not wrappers in front of a store;
each is a node of its own that keeps a projection of the store's records. Rows
come from the store: a search node answers which URIs match, then reads those
records from the store it was given, so a row is never a stale copy.

There are two ways to keep the projection in step with the store. Following the
store is the one to use: writes stay as fast as the store, and searches answer
seconds later. Indexing on the write path makes every write wait for the index,
and is there for an app that must find its own write the moment it returns.

### Following the store (recommended)

Writers write to the store and nothing else. A follower learns what changed
under a prefix from the store's `observe`, reads it, and hands it to the search
node. What supplies `observe` is the deployment's choice, and the follower does
not know which it is ([`../OBSERVE.md`](../OBSERVE.md)):

- the `SaveClient` the writers write through, in this process: it refuses a
  resume cursor, so every start sweeps the whole prefix. Shown first, below;
- the store's journal (`observeJournal`), resumed from a saved resume point: it
  sees writes from every client and every process, and a restart reads only what
  changed. See [Following the store's journal](#following-the-stores-journal);
- a listing every few seconds (`observeBySweep`), for stores with no transaction
  across keys; a Postgres replication slot (`observePgChanges`).

```ts
import type { Output } from "@bandeira-tech/b3nd-core/types";
import { MemoryStore } from "@bandeira-tech/b3nd-save/memory";
import { mapToBytes, SaveClient } from "@bandeira-tech/b3nd-save/clients";
import { BYTES_ENTITY } from "@bandeira-tech/b3nd-save/entity";
import {
  backfillElasticsearchSearch,
  elasticsearchSearch,
  type ElasticsearchSearchExecutor,
  type FollowPosition,
  followStore,
  isSearch,
  jsonText,
  provisionElasticsearchSearch,
} from "@bandeira-tech/b3nd-save/search";

// Yours to write: three calls against the Elasticsearch REST API
// (createIndex, bulk, msearch). tests/helpers/ has one over fetch.
declare const executor: ElasticsearchSearchExecutor;
// Yours too: where the follower keeps its position (a row, a key, a file).
declare function loadPosition(): Promise<FollowPosition | null>;
declare function keepPosition(p: FollowPosition): Promise<void>;

const store = new MemoryStore();
await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
// The one client every writer writes through: its observe is what the
// follower follows (see "What observe guarantees" below).
const records = new SaveClient(mapToBytes, BYTES_ENTITY, store);

await provisionElasticsearchSearch(executor, "notes-search");
const options = {
  executor,
  index: "notes-search",
  textOf: jsonText, // the protocol's TextOf; see PROTOCOLS.md
  covers: () => true, // the URIs it holds: a declaration's covers, or all
  store: records, // where rows are read from
  refresh: false as const, // the follower already answers late; write fast
  page: 256, // hits asked of the engine per search per round
  deadlineMs: 2_000, // the most a read may take; see "A stalled engine"
};
const search = elasticsearchSearch(options);

const follower = followStore({
  store: records,
  prefix: "mutable://app/",
  target: search,
  backfill: (run) => backfillElasticsearchSearch(records, options, run),
  position: await loadPosition(), // null the first time
  savePosition: keepPosition,
  batch: 200, // URIs per round, and records per backfill run
  retry: 1000, // ms to wait after a round fails
});

// Writes: the store only. They return when the store has kept them.
const receive = (outputs: Parameters<typeof records.receive>[0]) =>
  records.receive(outputs);

// One read may mix searches and plain locators: split, ask, put back in order.
async function read(locators: string[]): Promise<Output[]> {
  const asks = locators.filter(isSearch);
  const plain = locators.filter((l) => !isSearch(l));
  const found = asks.length ? await search.read(asks) : [];
  const kept = plain.length ? await records.read(plain) : [];
  let s = 0;
  let p = 0;
  return locators.map((l) => isSearch(l) ? found[s++] : kept[p++]);
}

follower.lag(); // { pending, oldestPendingMs, sweeping, inStep, … }
await follower.stop(); // on shutdown
```

`neo4jSearch({ executor, space, covers, textOf, store, page, deadlineMs })`
mounts the same way, with a `Neo4jExecutor` (`run(cypher, params, { signal })`,
for example over the Query API at `/db/neo4j/query/v2`),
`provisionNeo4jSearch(executor)` for its constraints, and
`backfill: (run) => backfillNeo4j(records, search, run)`. `space` names the
index's own part of the graph: every doc, word and folder it writes carries it,
and it reads nothing else, so one Neo4j holds an index per declaration (name it
from the declaration's key) and `dropNeo4jSpace(executor, space, batch)` takes
one out. A graph written before spaces holds docs no search reads: wipe it,
provision again and fill each index.

`covers` is required on both, and says which URIs the index holds: a write to
any other URI is accepted and sends nothing to the engine. Before it, a node
kept for one app sent a delete for every other app's write, and Elasticsearch
keeps a tombstone for each (an index of 9,340 notes held 28,815 deleted docs
after its first fill in the arena).

### Filling only what an index covers

A backfill reads what its listing names. Bound to the follower's prefix, an
index of one app reads every app's records under it. `coversReach(covers)` is
the listings a declaration's records can be in: each template from its literal
prefix (`literalScope`, cut back to a "/"), through a glob of the rest (`{var}`
is `*`, the last segment `**`), so `mutable://app/orgs/{org}/{space}/notes/{id}`
is read as `mutable://app/orgs/` and `*/*/notes/**`. The SQLite store pushes the
glob down as a `LIKE`, so the other apps' records are skipped there and never
read into the process. A glob whose `LIKE` body is over 50 bytes (one that keeps
a long literal segment, `*/u-<64 hex>/notes/**`) is never sent as a pattern,
since a Durable Object refuses one: the store asks for its literal text with
`instr` and matches the rows itself, and answers the same
([`../durable/README.md`](../durable/README.md#long-addresses)). `backfillReach`
walks several reaches as one run with one mark, so it takes a follower's runs as
they are:

```ts
const reach = coversReach(declared.declaration.covers);
const backfill = (run: FollowRun) =>
  backfillReach(
    reach,
    run,
    (r, step) =>
      backfillElasticsearchSearch(records, options, { ...r, ...step }),
  );
```

`backfillElasticsearchSearch` and `backfillNeo4j` take the glob as `glob`, and
`backfillFts` reads its `scope` the same way (a template entry through its
glob). Each still brings the index in step over every stretch it lists, and
takes out what it holds that the listing left out. What it lists and does not
cover sends nothing to the engine, unless the index held it before (it was
indexed under other covers), and then it is taken out.

Every knob is required; none has a default. The follower:

1. **subscribes** to `<prefix>**?cursor=` on `store` (its saved resume point, or
   an empty one: "from now"). `SaveClient` refuses the cursor, so it subscribes
   to `<prefix>**` before it reads anything, and every write from then on is
   seen;
2. **sweeps** the prefix with `backfill`, `batch` records a run, saving its
   position after each run. A write made before the subscription is in the
   store, where the sweep reads it; a write made after is in the pending set.
   Nothing falls between the two;
3. **drains** the pending set, oldest first: it reads each URI from the store as
   it is now and hands the search node `[uri, payload]`, or `[uri, null]` when
   the URI no longer reads. During a sweep it drains one batch after each
   backfill run, so live writes do not wait for the sweep to end.

A change is handed on once: two writes of a URI before it is drained are one
change, and a change that a later backfill run covers (that run read the store
after the write) leaves the pending set without being handed on again. A change
the search node refuses stays pending and is tried again after `retry`; it shows
in `lag()` until it is taken.

#### The mark, and what a restart costs

Behind `SaveClient`, nothing keeps a log of the changes. A write made while no
follower was subscribed leaves nothing behind but the store's current state, and
it can be anywhere under the prefix, before the mark as well as after it. So the
mark says where a sweep stands, not how far the changes were followed, and
**every start sweeps the whole prefix**: from the saved mark to the end, then
from the head round to the mark. Resuming from the mark and stopping at the end
would miss a record deleted, while the follower was down, at a URI before the
mark; the tests check this case. What the mark buys is progress across restarts:
a follower stopped again and again in the middle of a long sweep still covers
all of it over its restarts, instead of the head over and over. The position
says `sweeping: false` once a sweep completes, and the next one starts at the
head.

A sweep costs what the strategy's backfill costs over the prefix: on the fixture
in [`README.md`](README.md#measured), 33 runs of 500 for FTS5. If the
subscription ends (a dropped connection), the follower subscribes again and
sweeps again, since what it missed meanwhile is unknown. A store that carries a
journal lets a restart skip all of this; see below.

#### What `SaveClient`'s observe guarantees

Every store in this package is observed through the `SaveClient` in front of it,
unless a supplier from [`../OBSERVE.md`](../OBSERVE.md) is attached with
`withObserve`. `SaveClient.observe` emits after the store's write or delete
resolves, for writes made through that same `SaveClient` object:

- **not lossy within the process**: each iterator buffers every event, without
  bound, until it is read;
- **not coalesced**: one URI per yield, one yield per write or delete, repeats
  kept (the follower folds them by URI);
- **no replay**: nothing written before the iterator's first `next()`;
- **blind to every other writer**: another `SaveClient` over the same database,
  another process, another rig, or SQL run on the database emits nothing.

So the follower must run in the process that writes, over the client the writers
write through. Writes it cannot observe are found only by a sweep, which runs
when it starts. The search nodes do not observe (`elasticsearchSearch` yields
nothing, `neo4jSearch` rejects); `ftsSearch`, `indexing`, `searchable` and
`postingSearch` pass `observe` to the node behind them.

#### Following the store's journal

A store that carries a journal writes, for every change under a scope, one more
ordinary output under a prefix you name, numbered in order, in the same
transaction as the change ([`../JOURNAL.md`](../JOURNAL.md)). `observeJournal`
supplies `observe` from it: a tail is an ordinary paged listing from a cursor,
and the cursor travels in the observe locator (`<prefix>**?cursor=<entry>`). A
follower over it sees writes made through any client, in any process, and a
restart reads what changed since its resume point and nothing else.

```ts
import { Database } from "@db/sqlite";
import { mapToBytes, SaveClient } from "@bandeira-tech/b3nd-save/clients";
import { BYTES_ENTITY } from "@bandeira-tech/b3nd-save/entity";
import { journalled, observeJournal } from "@bandeira-tech/b3nd-save/journal";
import { withObserve } from "@bandeira-tech/b3nd-save/observe";
import { SqliteStore } from "@bandeira-tech/b3nd-save/sqlite";
import {
  type FollowPosition,
  followStore,
} from "@bandeira-tech/b3nd-save/search";

// Yours: an executor whose transaction is `BEGIN IMMEDIATE`, over a database
// with `PRAGMA busy_timeout` set, so writers in other processes wait their turn.
declare const executor:
  import("@bandeira-tech/b3nd-save/sqlite").SqliteExecutor;
// Yours: how an entry is stored, and read back. Here, JSON bytes.
const encoder = new TextEncoder();
const decoder = new TextDecoder();
// Yours: where the follower keeps its position (a row, a key, a file).
declare function loadPosition(): Promise<FollowPosition | null>;
declare function keepPosition(p: FollowPosition): Promise<void>;

const journals = [{
  scope: "mutable://app/", // what is journalled
  prefix: "mutable://ops/journal/app/", // where its entries go: not inside
}];
const store = journalled(new SqliteStore("app", executor), {
  journals,
  entry: ({ uri, op }) => ({
    payload: encoder.encode(JSON.stringify({ uri, op })),
  }),
  retain: 100_000, // entries kept; a follower stopped longer sweeps
});
// Every writer, in every process, writes through a client over a store
// journalled the same way. The follower reads through its own.
const records = new SaveClient(mapToBytes, BYTES_ENTITY, store);
// The follower's node: reads go to `records`, observe to the journal.
const followed = withObserve(
  records,
  observeJournal({
    node: records,
    journals,
    changeOf: ([, payload]) =>
      JSON.parse(decoder.decode(payload as Uint8Array)).uri,
    limit: 200, // entries per tail
    poll: 500, // ms between tails once it has read the newest entry
    nudge: null, // or dataVersionNudge, pgListenNudge, observeNudge
  }),
);

// `search` and `options` as in the example above.
const follower = followStore({
  store: followed,
  prefix: "mutable://app/",
  target: search,
  backfill: (run) => backfillElasticsearchSearch(records, options, run),
  position: await loadPosition(), // null the first time
  savePosition: keepPosition,
  batch: 200,
  retry: 1000,
});
```

Every knob is required; none has a default. Where it starts:

| saved position                              | what the journal answers                      | what the follower does                            | `lag().sweepCause` |
| ------------------------------------------- | --------------------------------------------- | ------------------------------------------------- | ------------------ |
| none                                        | a gap, and a resume point at the newest entry | sweeps the whole prefix, follows from that entry  | `gap`              |
| a resume point the journal still holds      | every change after it                         | follows; **no sweep**                             | none               |
| a sweep owed (stopped mid-sweep)            | every change after the resume point           | finishes the sweep from its mark to the end, once | `resumed`          |
| a point older than the oldest entry kept    | a gap, then the oldest entry kept             | sweeps the whole prefix from the head             | `gap`              |
| a point past the newest entry, or another's | a gap, and a resume point at the newest entry | sweeps the whole prefix from the head             | `gap`              |

A follower that falls behind retention while running gets a gap the same way.
The position is saved in one piece (`savePosition`), before the first backfill
run of any sweep, and the resume point moves only when nothing yielded before it
is pending: a restart may hand a change on twice, never skip one. A delete is an
entry like a write; the follower reads the URI, finds nothing, and hands on
`[uri, null]`.

What a restart costs, measured with FTS5 over a SQLite file after 100 changes
(80 rewrites, 20 deletes) while stopped
([`../JOURNAL.md`](../JOURNAL.md#measured)):

| records | restart from the journal | restart sweeping       |
| ------- | ------------------------ | ---------------------- |
| 16,000  | 282 rows, 22 ms          | 32,005 rows, 86 ms     |
| 160,000 | 282 rows, 133 ms         | 320,581 rows, 1,611 ms |

Journalling a change writes one more row, and deletes one once the journal is
full: writing 16,000 records took 1.96x as long, 160,000 took 1.39x.

Which stores carry a journal, and why the others cannot, is in
[`../JOURNAL.md`](../JOURNAL.md#the-three-promises-and-which-stores-keep-them):
SQLite, Postgres and memory today; MongoDB (replica set) and IndexedDB could;
fs, S3, IPFS, localStorage and Elasticsearch cannot, having no transaction
across two keys. `journalled` refuses a store that cannot.

**Who may tail.** A tail is a listing of the journal's prefix: the right to tail
is the right to list it, and a door judges it like any listing. An entry names a
URI that changed, so keep each journal inside the walls of its scope: one per
owner, with holes (`scope: "mutable://app/orgs/{org}/{account}/notes/"`,
`prefix: "mutable://app/orgs/{org}/{account}/.journal/notes/"`). A journal over
the whole app is for the operator's followers only.

#### Lag you can see

`follower.lag()` reports what the follower knows:

| field                   | what it counts                                                                   |
| ----------------------- | -------------------------------------------------------------------------------- |
| `pending`               | distinct URIs seen changing and not yet accepted by the search node              |
| `oldestPendingMs`       | how long the oldest of them has waited since the follower saw it                 |
| `sweeping`, `sweepMark` | a sweep is running, and the last URI it has done                                 |
| `sweepRecords`          | records the running sweep has listed                                             |
| `sweepMs`               | how long the running sweep has run                                               |
| `inStep`                | observing, no sweep, nothing pending                                             |
| `indexed`               | changes handed on and accepted since it started                                  |
| `lastError`             | the last failure (store, search node, backfill, observe), until a round succeeds |
| `observing`             | its subscription is open                                                         |
| `resumable`             | the open subscription resumes: it took a cursor, or yielded a resume point       |
| `resume`                | the resume point up to which every change is handed on, as last saved            |
| `sweeps`, `sweepCause`  | sweeps begun since it started, and why the running one runs                      |

What it does not count, because it cannot: a change it never observed. A write
through another client, or made while no follower ran, is invisible until a
sweep reaches it. While `sweeping` is true, any URI the sweep has not reached
may be out of step by an amount nothing measures; `inStep` stays false until the
sweep ends. `oldestPendingMs` starts when the follower sees the change, which
for `SaveClient` is when the store's write resolved.

`caughtUp()` resolves the next time the follower is in step with every change
its subscription has delivered, and, behind a supplier that resumes, after two
idle looks; tests use it to wait before reading.

#### A person's own fresh write

Because the index lags, a person who saves a note and searches at once may not
find it for a second or two. An app can cover that on the client: keep its own
writes that the search has not shown yet, and merge them into the results it
displays (a write that matches the search is added, a delete is taken out) until
the search answers them itself. This is the app's choice, built in the app; the
follower does not do it, and nothing in b3nd needs to. What makes it workable is
the lag readout: an app that can see `oldestPendingMs` knows how long to keep
its own writes before it trusts the search alone.

#### Following with FTS5 or postings

`ftsSearch` and `indexing` write each record to the node behind them before they
index it. Behind a follower that write must not happen: the store already holds
the record, and a copy written back could overwrite a newer write. Mount them
over `alreadyKept(records, prefix)`, which answers every output under the prefix
as kept without writing it, and writes the rest (postings, leaves) to the store:

```ts
// FTS5: one follower over the scope.
followStore({
  store: records,
  prefix: "mutable://app/",
  // The follower's node indexes what it is handed: `receive: "index"`.
  target: ftsSearch(alreadyKept(records, "mutable://app/"), {
    ...ftsOptions,
    receive: "index",
  }),
  backfill: ({ from, budget }) =>
    backfillFts(records, ftsOptions, { from, budget }),
  position,
  savePosition,
  batch: 200,
  retry: 1000,
});

// Postings: one follower per index (the scope with its holes filled).
followStore({
  store: records,
  prefix: "mutable://app/orgs/acme/",
  target: indexing(alreadyKept(records, "mutable://app/orgs/acme/"), {
    ...layout,
    textOf,
  }),
  backfill: (run) => backfillPostings(records, { ...layout, textOf }, run),
  position,
  savePosition,
  batch: 200,
  retry: 1000,
});
```

Searches are answered by
`ftsSearch(records, { ...ftsOptions, receive: "pass" })` and
`postingSearch(records, …)` in front of the store: a node that reads the index
and leaves writing it to the follower. `alreadyKept` is for a follower's target
only: a writer that wrote through it would lose every record under its prefix.
`backfillPostings` refuses a prefix wider than one index, since the leaves of an
index whose every record was deleted cannot be found from the records' listing;
so postings take one follower per index.

### Indexing on the write path (synchronous)

The rig gives every write to the store, then to the search node, and returns
when both have it:

```ts
// The store first: a record the store refused is never indexed.
async function receive(outputs: Parameters<typeof records.receive>[0]) {
  const kept = await records.receive(outputs);
  await search.receive(outputs.filter((_, i) => kept[i].accepted));
  return kept;
}

// Records written before the node was there, or writes it missed.
let mark: string | null = null;
do {
  ({ mark } = await backfillElasticsearchSearch(records, options, {
    prefix: "mutable://app/",
    from: mark ?? undefined,
    budget: 1000,
  }));
} while (mark !== null);
```

What it gives: a write is found by the next search after `receive` returns (with
`refresh: "wait_for"` on Elasticsearch). What it costs:

- **Every write waits for the index.** With `refresh: "wait_for"` a single write
  waits out the refresh interval, about a second; in bulk, 2.1 ms a record
  against 0.07 ms with `refresh: false` (see [`README.md`](README.md#measured)).
  Neo4j cost 0.8 to 1.0 ms a record, 500 at a time.
- **An index outage reaches the writer.** A slow or down search node slows or
  fails writes the store already kept; `receive` above returns what the store
  kept, so the caller does not learn of the miss, and the record is not found
  until a backfill repairs it. Run the backfill after an outage, or on a
  schedule.

### Ranked orders, and mounting Neo4j

To answer `x-order=recent` too, give the node the protocol's `TimeOf`
(`timeOf: noteTime`; see [`PROTOCOLS.md`](PROTOCOLS.md#a-protocols-time)).
Without it, `recent` is refused; `relevance` needs nothing more. Each doc keeps
`brevity` (for relevance) and, with `timeOf`, `time`, both mapped by
`provisionElasticsearchSearch`. The mapping is strict, so an index provisioned
before those fields existed refuses every write until they are added
(`PUT /<index>/_mapping` with
`{"properties":{"brevity":{"type":"integer"},"time":{"type":"double"}}}`) and
`backfillElasticsearchSearch` has rewritten its docs, or until it is made again
and backfilled.

`neo4jSearch({ executor, space, covers, textOf, store, page, deadlineMs })`
mounts the same way (with `timeOf`, a `time` property on each doc), with a
`Neo4jExecutor` (`run(cypher, params, { signal })`, for example over the Query
API at `/db/neo4j/query/v2`), `provisionNeo4jSearch(executor)` for its
constraints, `backfillNeo4j(records, search, { prefix, from, budget })` to
repair it, and `warmNeo4jSearch(executor, space)` once its fill is done and
after each Neo4j start (see below).

What to know before running one:

- **It has no auth, and it holds every record's words.** A search node trusts
  whoever reaches it. Put it where only the rig reaches it: no public route, no
  port open beyond the rig's network. Running one locally, publish its ports on
  the loopback address only (`podman run -p 127.0.0.1:9200:9200 …`); a bare
  `-p 9200:9200` listens on every interface, and anyone on the same network can
  read and write it. Owner isolation is the door's, in front of the rig; the
  search node never sees a key.
- **A write the search node has not taken is not findable** until the follower
  hands it on (seconds), or, for a write the follower could not observe, until a
  sweep or a backfill repairs it. A record the node still holds after the store
  dropped it is not answered as a row (rows come from the store): the row is
  skipped and the page filled from what follows. A URIs-only answer can still
  name it until the delete is followed.
- **A batch is one round trip.** An omnibar's read of one search locator per
  root (each checked by the door) is one `_msearch` or one Cypher statement per
  round, and each locator keeps its own `limit` and `cursor`.
- **`refresh` (Elasticsearch) is a choice, not a default.** `"wait_for"` reads
  its own writes and waits out the index's refresh interval (about a second for
  a single write); `false` costs 0.07 ms a record in bulk and answers late.
  Behind a follower, `"wait_for"` makes each round wait instead of each write.
  `true` refreshes the index after every round, which a follower runs for every
  few writes. In a replay of the search arena's 5× load (five indexes, a write
  every 250 ms per app, 120 s, three runs each), `true` made about 1,900
  refreshes and 250 merges where `false` made 460 and 55; the follower's `_bulk`
  took 55 to 131 ms on average against 9 to 32 ms, and the omnibar's p95 was 695
  ms against 404 (median of runs). One run with `true` refused 7 reads in its
  first second, while the index merged what the fill had refreshed page by page.
  The arena runs `true`; behind a follower, `false` or `"wait_for"` is the
  choice that keeps reads fast.
- **Neo4j's weak case** is a word rare under the asker's prefix and common
  elsewhere: it keeps no word list per owner (measured: 8,771 db hits, 12 ms
  p50). Elasticsearch filters by scope first and answers it in 21 docs. In an
  omnibar's batch each locator whose folder lacks the word reads its edges
  again: 1 s p50 for 50 locators over 328,302 records
  ([README](README.md#every-member-as-large-as-the-tenant)).
- **Neo4j compiles a search's statement once, and the first searches wait for
  it.** Compiling it took 0.4 to 2.6 s here, longer under load; Neo4j keeps the
  plan while it runs, and one plan serves batches of every size (see
  [README](README.md#plans-compiled-inside-the-deadline)). Searches that come
  while it compiles wait for it, inside their deadline: the first after Neo4j
  starts, and the first after Neo4j decides the graph's statistics have changed
  enough to plan again (a large fill). Call `warmNeo4jSearch(executor, space)`
  when a fill is done and after each Neo4j start, before readers come: it asks
  each statement once for no locator, and reads and writes nothing.
- **A ranked search reads every match in scope.** URI order stops at
  `limit + 1`; `relevance` and `recent` score or sort every match first. A dense
  word costs what its matches cost, whatever the `limit`. (FTS5's `recent` is
  the exception: it walks an index kept in that order; see
  [Latest first](#latest-first).)
- **`page` and `deadlineMs` are required.** `page` is how many hits a search
  asks the engine for per round (the measures here ran 256; Elasticsearch takes
  at most 10,000). `deadlineMs` bounds a read; see below.
- Measured numbers for both: [`README.md`](README.md#measured).

### A stalled engine

An engine can stop answering while its node stays up: a paused container, a long
garbage collection, a full disk. Measured with Neo4j paused, a read with no
deadline waited until the caller gave up (10 s), and while it waited every
locator of the read, for every app, was held with it.

`deadlineMs` bounds that wait. It covers the whole read: every round asked of
the engine and the store read for rows. Each locator is answered in its own
slot, as soon as its own answer is whole; at the deadline:

- every search already answered keeps its answer;
- every other search is refused in its slot, with the payload
  `{ refused: { code: "deadline", message, waitingOn } }`, where `waitingOn` is
  the engine (`Neo4j`, `Elasticsearch (index notes)`) or `the store`. The read
  itself answers: one `200` over HTTP, the other slots as they are (see
  [`PROTOCOLS.md`](PROTOCOLS.md#a-searchs-answer-or-its-refusal));
- the request in flight is handed an aborted `AbortSignal`
  (`Neo4jExecutor.run(cypher, params, { signal })`,
  `ElasticsearchSearchExecutor.msearch(index, bodies, { signal })`). An executor
  that passes it to `fetch` stops the request there; one that ignores it is not
  waited for, its late answer is dropped, and no further round is asked.

A failure is refused the same way, in the slots it touched and no others
(`code: "engine"` or `"store"`, with `waitingOn` and the error's message):

- **Neo4j**: plain and ranked searches are separate statements, so one may fail
  or stall while the other answers. A search for URIs is answered as soon as the
  graph has answered it; a store that stalls or fails holds back only the
  searches for rows.
- **Elasticsearch**: one `_msearch` per round carries every search. Each of its
  responses is its own search's: one that fails refuses that search alone
  (`engine`), and the others answer or go on to their next round. A response
  fails when it holds an error, a status other than 2xx, no hits, hits that
  cannot be read, or partial hits (`timed_out`, or `_shards.failed` above 0: a
  page missing a shard's records would be a wrong answer). An `_msearch` that
  fails or stalls as a whole (its request rejected, or answered with another
  number of responses) refuses every search still going: the executor does not
  say which search, if any, made the request fail. Searches for URIs are
  answered before the round's store read. A backfill throws on a failed or
  partial response: it takes out what the index holds and the store does not, so
  it must see all the index holds.
- **`declaredSearch`**: each index's layer is read apart, so one index's engine
  failing, or stalling past its node's deadline, leaves the other indexes'
  answers and the plain reads as they are. A layer that throws (an operator's
  own node) has its searches refused (`engine`, waiting on `the index layer`),
  unless what it threw says the caller's locator is wrong (`INVALID_URI`): that
  throws the read.
- **FTS5**: a search the engine (`FTS5`) or the node behind fails is refused in
  its slot.
- **Postings, scan**: a search the node behind fails is refused in its slot.
  Postings ask the node behind for every search of a read at once, so a failure
  of that one read refuses each of them; a plain locator beside them is read
  apart, and its failure throws.

Choose `deadlineMs` from what the caller waits. An omnibar that sends a read per
keystroke and drops answers older than the last keystroke wants a deadline under
its own patience, well above the engine's p95 (the omnibar measures put every
engine under 50 ms p95 at 50 locators on the small fixture, and Neo4j at up to 1
s p50 on the large one; see [`README.md`](README.md#omnibar)).

`status()` is bounded the same way. `neo4jSearch` probes the graph (`RETURN 1`)
under its `deadlineMs`: a graph that does not answer in time is reported
`unhealthy` (`Neo4j did not answer within the deadline of … ms`) and the probe
is handed an aborted signal, so a health check on a paused Neo4j returns instead
of hanging. `elasticsearchSearch`'s `status()` asks the engine nothing.

A node that cannot be reached at all still throws: its transport failed, and
there is no slot to answer in. A rig that routes one `read` to several nodes
fails the batch when any of them throws (`Rig.read` waits on every route with
`Promise.all`); see [`PROTOCOLS.md`](PROTOCOLS.md#behind-a-rig).

### FTS5 and the deadline

`ftsSearch` takes a required `deadlineMs` too, with the same refusals: searches
answered keep their answers, the rest are refused with `code: "deadline"`,
`waitingOn` `FTS5` (a statement) or `the node behind` (the read of rows). What
differs is how finely it is kept. `SqliteExecutor.query` is synchronous and
takes no signal, and neither `@db/sqlite` nor a Durable Object's
`ctx.storage.sql` offers a progress handler or an interrupt through it, so no
timer fires while a statement runs. The clock is read before every statement
instead, and past the deadline none is started:

- the read overruns its deadline by the statement in flight at most. Rounds
  double, so a round's statement can cost as much as every round before it. One
  statement measured up to tens of milliseconds (a prefix merged in memory: 12
  to 46 ms over 200,000 records, see `fts5.ts`); an index far larger, or a
  machine far slower, overruns by more;
- the read of rows from the node behind is awaited, and is cut at the deadline
  itself, as on the other nodes;
- a search done before the deadline keeps its answer: in a batch, a search
  answered in an early round (a rare word) is kept while a dense one is cut, and
  ranked searches, asked one after another, keep those already scored;
- the first read of a node asks once whether the database compares by code
  point, before the clock starts.

`backfillFts` and `receive` have no deadline; they write, and are bounded by
`budget` and the batch given. Postings and scan take no deadline yet (see
[Not covered yet](#not-covered-yet)).

## Where the index lives

Never under a root a client lists: every listing of that root (a page, a count,
an export) would carry the index too. FTS5 keeps its index in tables beside the
store's, outside every URI. A search node keeps its index in another service,
outside every URI too, reachable only from the rig. Postings go under a root of
their own, beside the scope and inside the same walls (`<account>/.search/notes`
for `<account>/notes/`), so a door that admits `<account>/` admits both.

## Doors

A door judges a search like any read: by its literal prefix,
`literalScope(locator)`, the text before the first hole or wildcard.

```ts
import { literalScope } from "@bandeira-tech/b3nd-save/search";

/** True when the caller's root covers everything the locator can reach. */
function admits(callerRoot: string, locator: string): boolean {
  return literalScope(locator).startsWith(callerRoot);
}

admits(
  "mutable://app/orgs/o/u1/",
  "mutable://app/orgs/o/u1/notes/{id}?search=dent",
); // true
admits(
  "mutable://app/orgs/o/u1/",
  "mutable://app/orgs/o/{account}/notes/{id}?search=dent",
); // false: the prefix is the whole org
```

`literalScope` narrows what a search reads; it does not decide who may read.
Owner isolation stays the door's job. What the wrappers refuse on their own
follows from what they index, not from who asks (see
[`README.md`](README.md#doors)).

A search that finds nothing answers an empty page. A search the caller got wrong
throws `SearchError`, `400` with `INVALID_URI`, and the whole read with it. A
search the node cannot answer now (an engine down, an index filling or not
served) is refused in its own slot
([`PROTOCOLS.md`](PROTOCOLS.md#a-searchs-answer-or-its-refusal)). A door that
wants a miss and a wall to read alike maps its own refusals to an empty answer.

## What to watch

- `status()`: each wrapper adds a line under `details` (`search` for FTS5,
  `postings` for `indexing`) naming its scope.
- Errors from `receive` under `ftsSearch`: the index did not follow a write.
  Repair with `backfillFts`.
- Refusals in search slots (`isSearchRefusal`), by `code`: `deadline` and
  `engine` many in a row with the node up is a stalled or failing engine,
  `waitingOn` says which (see [A stalled engine](#a-stalled-engine)); `store` is
  the node behind; `filling` and `unserved` are an index's state, as `status()`
  shows it.
- `… has layout …, this code reads layout 2`: a new version met an old index.
  Rebuild it.
- What each read cost, from `cost` (see [Charging a read](#charging-a-read)):
  statements, rows drained, read and written, refusals by code.
  `statementsRefused` above 0 means the engine is refusing statements: each
  search of that read was then asked alone. Rows per write, at the node that
  serves them (wrap the node; see the note on `SqliteExecutor`).
- The backfill mark: `null` once, then kept.
- A follower's `lag()`: `pending` and `oldestPendingMs` growing, `lastError`
  set, or `observing` false. A refused change stays pending, so one the search
  node will never take shows here as an age that only grows.
- A journal follower's `sweepCause`: `compacted` means it was stopped (or fell
  behind) for longer than `retain` changes; raise `retain` or restart it sooner.

## Not covered yet

- An index written in the store's own transaction (`indexed`) around a store
  that also carries this package's journal: each wrapper needs the store itself.
  A node that wants both follows the journal.
- A search word neither dense nor rare (two letters, typically): FTS5's two ways
  of finding the page both double until the engine runs out, and together read
  more than either would alone. The index's vocabulary could say how many
  records hold a word before a side is chosen; nothing asks it that.
- `spent` is provisional: the refusal convention's owner has not confirmed the
  code or its name
  ([`PROTOCOLS.md`](PROTOCOLS.md#spent-provisional-and-a-doors-only)).
- A deadline on postings and scan: they wait on the node behind only, and take
  no `deadlineMs`.
- A statement of FTS5 cannot be stopped once started: the seam to SQLite is
  synchronous and offers no progress handler or interrupt, so the deadline is
  kept between statements.
- A route that cannot be reached, behind a rig. `Rig.read` rejects the whole
  read when one route's node throws; settling each route apart is a change to
  b3nd-core (see [`PROTOCOLS.md`](PROTOCOLS.md#behind-a-rig)).

- Ranked orders beyond `relevance` and `recent`: "nearest in time to a moment"
  for events is not built (see [`README.md`](README.md#another-order-later)).
- `recent` from an FTS5 index made without times: refused until the index is
  dropped, made again with `times: true` and filled (see
  [Latest first](#latest-first)).
- The latest records under a path with no search word: a search needs a word,
  and nothing answers this. What it would cost over the time index is measured
  in [`../durable/README.md`](../durable/README.md#no-search-word).
- `recent` on postings, and `relevance`: refused; postings are read in URI order
  and keep no key.
- A ranked search cannot stop early: every node reads every match in scope
  before it answers the first page (measured in
  [`README.md`](README.md#measured)).
- D1 is untested. FTS5 there should behave as in a Durable Object; nothing has
  checked it.
- A finished backfill cannot skip the listing: a rerun reads the whole scope. A
  resumable or skippable mark is not there.
- Postings: no writer that compacts stale postings into blocks, and no backfill
  over more than one index at a time.
- Following a store with `observe`: every start sweeps the whole prefix, and it
  reaches only writes made through the follower's own `SaveClient`. A journal
  lifts both, on the stores that carry one: SQLite and memory. Postgres, MongoDB
  and IndexedDB could carry one and do not yet.
- A journal follower polls; nothing wakes it when an entry is written.
- `nodeKeys` and the `OrderedKeys` type live in `src/template/seek.ts`, which is
  not on an exported path, so `postingSearch` can only be mounted inside this
  package, or with a `keys` function written by hand.
- Listings that carry bytes travel as bytes only over HTTP, with b3nd-move's
  nested frames. gRPC, WebSocket and NDJSON transports still carry them as JSON.
