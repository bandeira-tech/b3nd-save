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
| fill for records already held                 | nothing to fill       | `backfillFts`               | no backfill exists                       |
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
  page: 256, // records asked of the store per read (the default)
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
`table`: `{table}_docs`, `{table}_fts` and `{table}_layout`. The wrapper writes
the index on `receive`, after the store has kept the records.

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
provisionFtsSearch(executor, "t_search"); // once, by whoever owns the db

const options: FtsSearchOptions = {
  executor,
  textOf: jsonText,
  table: "t_search",
  // What is indexed, and what may be searched: prefixes, or templates whose
  // holes are whole segments.
  scope: ["mutable://app/orgs/{org}/{account}/notes/"],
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

### When the layout changes

What the index's rows mean is versioned by `FTS_LAYOUT` (now 2), kept in
`{table}_layout`. An index written by another layout is refused, not searched:
both `ftsSearch` and `backfillFts` throw
`…has layout none, this code reads layout 2; drop its tables, provision again and fill it with backfillFts`.
It would otherwise answer "nothing found" for records it holds.

To move an index to a new layout:

1. drop `{table}_docs`, `{table}_fts` and `{table}_layout`;
2. call `provisionFtsSearch(executor, table)`;
3. fill it with `backfillFts`, a budget at a time.

`provisionFtsSearch` never marks an index it did not make: an older index (docs
table present, layout table absent) is left unmarked, so it stays refused until
it is dropped.

### When the index and the records disagree

`ftsSearch` writes the index after the store has kept the records, in a
transaction of its own. The two are not one write unless you make them one:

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
a URI the store no longer has throws
`… is in the search index and not in the node behind it; the index is out of step`.
`backfillFts` over the scope repairs both directions: it indexes what the store
has and the index lacks, and takes out what the index has and the store lacks.

### Durable Objects

- FTS5 works in Durable Object SQLite, and in miniflare locally.
- A statement may bind at most 100 values. The index's statements bind three or
  fewer; keep your own SQL beside it under the limit.
- `sqlite_version()` is not authorized there; nothing here asks for it.
- Rows are billed, writes at about a thousand times the price of reads. FTS5
  writes 3 rows per new record on top of the record's own. A rewrite that leaves
  a record's words as they were writes nothing to the index.
- An executor over `ctx.storage.sql`, typed here by the shapes it uses:

```ts
import type { SqliteExecutor } from "@bandeira-tech/b3nd-save/sqlite";

/** The parts of a Durable Object's storage an executor needs. */
interface DurableStorage {
  sql: {
    exec(sql: string, ...args: unknown[]): {
      toArray(): Record<string, unknown>[];
      rowsWritten: number;
    };
  };
  transactionSync<T>(fn: () => T): T;
}

function durableExecutor(storage: DurableStorage): SqliteExecutor {
  const executor: SqliteExecutor = {
    query(sql, args = []) {
      const cursor = storage.sql.exec(sql, ...args);
      const rows = cursor.toArray();
      return { rows, rowCount: cursor.rowsWritten };
    },
    transaction: (fn) => storage.transactionSync(() => fn(executor)),
  };
  return executor;
}
```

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
const reader = postingSearch(records, { ...layout, keys: nodeKeys });

await writer.receive([
  ["mutable://app/accounts/ana/notes/1", new TextEncoder().encode('"dentist"')],
]);
const [[, uris]] = await reader.read([
  "mutable://app/accounts/ana/notes/{id}?search=dent",
]);
```

- Writes go through `indexing`, reads through `postingSearch`. A search
  `postingSearch` does not cover passes to the node behind, which refuses it.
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
  `stored, but not all of its index was: …`. There is no backfill for postings.
- Postings are never taken back when a record is rewritten. Every candidate is
  checked against the record's leaf, so answers stay exact, but stale postings
  stay too. `indexRecord` reports them as `stale`; nothing compacts them yet.

## Search nodes beside the store

`elasticsearchSearch` and `neo4jSearch` are not wrappers in front of a store;
each is a node of its own that keeps a projection of the store's records. A rig
gives every write to both, and gives `?search=` reads to the search node. Rows
come from the store: a search node answers which URIs match, then reads those
records from the store it was given, so a row is never a stale copy.

```ts
import type { Output } from "@bandeira-tech/b3nd-core/types";
import { MemoryStore } from "@bandeira-tech/b3nd-save/memory";
import { mapToBytes, SaveClient } from "@bandeira-tech/b3nd-save/clients";
import { BYTES_ENTITY } from "@bandeira-tech/b3nd-save/entity";
import {
  backfillElasticsearchSearch,
  elasticsearchSearch,
  type ElasticsearchSearchExecutor,
  isSearch,
  jsonText,
  provisionElasticsearchSearch,
} from "@bandeira-tech/b3nd-save/search";

// Yours to write: three calls against the Elasticsearch REST API
// (createIndex, bulk, msearch). tests/helpers/ has one over fetch.
declare const executor: ElasticsearchSearchExecutor;

const store = new MemoryStore();
await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
const records = new SaveClient(mapToBytes, BYTES_ENTITY, store);

await provisionElasticsearchSearch(executor, "notes-search");
const options = {
  executor,
  index: "notes-search",
  textOf: jsonText, // the protocol's TextOf; see PROTOCOLS.md
  store: records, // where rows are read from
  refresh: "wait_for" as const, // or false: faster writes, later answers
};
const search = elasticsearchSearch(options);

// The store first: a record the store refused is never indexed.
async function receive(outputs: Parameters<typeof records.receive>[0]) {
  const kept = await records.receive(outputs);
  await search.receive(outputs.filter((_, i) => kept[i].accepted));
  return kept;
}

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

// Records written before the node was there, or writes it missed.
let mark: string | null = null;
do {
  ({ mark } = await backfillElasticsearchSearch(records, options, {
    prefix: "mutable://app/",
    from: mark ?? undefined,
    budget: 1000,
  }));
} while (mark !== null);

const note = new TextEncoder().encode(
  JSON.stringify({ t: "dentist on friday" }),
);
await receive([["mutable://app/orgs/o/u1/notes/1", note]]);
const [[, uris]] = await read([
  "mutable://app/orgs/o/u1/notes/{id}?search=dent&limit=20",
]);
```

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

`neo4jSearch({ executor, textOf, store })` mounts the same way (with `timeOf`, a
`time` property on each doc), with a `Neo4jExecutor` (`run(cypher, params)`, for
example over the Query API at `/db/neo4j/query/v2`),
`provisionNeo4jSearch(executor)` for its constraints, and
`backfillNeo4j(records, search, { prefix, from, budget })` to repair it.

What to know before running one:

- **It has no auth, and it holds every record's words.** A search node trusts
  whoever reaches it. Put it where only the rig reaches it: no public route, no
  port open beyond the rig's network. Running one locally, publish its ports on
  the loopback address only (`podman run -p 127.0.0.1:9200:9200 …`); a bare
  `-p 9200:9200` listens on every interface, and anyone on the same network can
  read and write it. Owner isolation is the door's, in front of the rig; the
  search node never sees a key.
- **A write the search node missed is not findable** until a backfill repairs
  it. The store keeps the record and the node does not; `receive` above returns
  what the store kept, so the caller does not learn of the miss. Run the
  backfill after an outage of the node, or on a schedule. A record the node
  still holds after the store dropped it is not answered as a row (rows come
  from the store) and is taken out by the next backfill; a URIs-only answer can
  still name it until then.
- **A batch is one round trip.** An omnibar's read of one search locator per
  root (each checked by the door) is one `_msearch` or one Cypher statement per
  round, and each locator keeps its own `limit` and `cursor`.
- **`refresh` (Elasticsearch) is a choice, not a default.** `"wait_for"` reads
  its own writes and waits out the index's refresh interval (about a second for
  a single write); `false` costs 0.07 ms a record in bulk and answers late.
- **Neo4j's weak case** is a word rare under the asker's prefix and common
  elsewhere: it keeps no word list per owner (measured: 8,771 db hits, 12 ms
  p50). Elasticsearch filters by scope first and answers it in 21 docs.
- **A ranked search reads every match in scope.** URI order stops at
  `limit + 1`; `relevance` and `recent` score or sort every match first. A dense
  word costs what its matches cost, whatever the `limit`.
- Measured numbers for both: [`README.md`](README.md#measured).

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

A search that finds nothing answers an empty page. A refused search answers
`400` with `INVALID_URI`. A door that wants a miss and a wall to read alike maps
its own refusals to an empty answer.

## What to watch

- `status()`: each wrapper adds a line under `details` (`search` for FTS5,
  `postings` for `indexing`) naming its scope.
- Errors from `receive` under `ftsSearch`: the index did not follow a write.
  Repair with `backfillFts`.
- `… the index is out of step` from a search: the same, seen from the read side.
- `… has layout …, this code reads layout 2`: a new version met an old index.
  Rebuild it.
- Rows read and written per search and per write, at the node that serves them
  (wrap the node; see the note on `SqliteExecutor`).
- The backfill mark: `null` once, then kept.

## Not covered yet

- Ranked orders beyond `relevance` and `recent`: "nearest in time to a moment"
  for events is not built (see [`README.md`](README.md#another-order-later)).
- `recent` on FTS5: the index keeps no time, so `ftsSearch` refuses it.
- `recent` on postings, and `relevance`: refused; postings are read in URI order
  and keep no key.
- A ranked search cannot stop early: every node reads every match in scope
  before it answers the first page (measured in
  [`README.md`](README.md#measured)).
- D1 is untested. FTS5 there should behave as in a Durable Object; nothing has
  checked it.
- A finished backfill cannot skip the listing: a rerun reads the whole scope. A
  resumable or skippable mark is not there.
- Postings: no backfill, and no writer that compacts stale postings into blocks.
- `nodeKeys` and the `OrderedKeys` type live in `src/template/seek.ts`, which is
  not on an exported path, so `postingSearch` can only be mounted inside this
  package, or with a `keys` function written by hand.
- Listings that carry bytes travel as bytes only over HTTP, with b3nd-move's
  nested frames. gRPC, WebSocket and NDJSON transports still carry them as JSON.
