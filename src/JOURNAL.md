# A change journal, in the grammar

A follower that keeps an index in step with a store needs to know what changed
since it last looked. `observe` cannot tell it: it reaches only writes made
through one `SaveClient` in one process, and replays nothing, so a follower had
to sweep the whole prefix on every start and could not see other processes'
writes. The journal (`./journal.ts`) answers that question with what b3nd
already has, outputs and reads. It adds nothing to a node.

It is one way of supplying `observe`, among several
([`OBSERVE.md`](OBSERVE.md)): `observeJournal` turns it into an `observe` that
resumes from a cursor carried in the locator,
`observe(["<prefix>**?cursor=<entry URI>"])`. A follower sees only `observe`;
`writeJournalled` is how a store keeps the journal, and nothing outside
`journalled` calls it.

## Why it stays inside the grammar

- **No new verb.** A node is still `{ receive, read, observe, status }`. For
  each change it accepts under a scope, the store also writes one ordinary
  output, `<prefix><seq>`, under a prefix the operator names. The record of the
  entry is what the operator's `entry(change)` makes of `{ seq, uri, op }`; the
  store does not encode it.
- **A tail is a read.** "What changed since entry 41" is
  `<prefix>?fn=ls&sortBy=uri&cursor=<prefix>0000000000000041&limit=200`: a paged
  listing with a cursor, which every store already answers, on SQLite as a range
  of the primary key. `tailJournal` builds that locator and reads it;
  `journalHead` is the same listing backwards, one long.
- **Entries are records.** They sit in the same entity, so they are read through
  the same client, carried by the same transports, and judged by the same doors
  as any other record. A store that cannot hold them under a prefix cannot hold
  anything.
- **The cost is O(changed)** where the store walks a listing by key, as SQLite
  does: a tail reads the entries after the cursor and the records they name.
  Memory answers every listing by walking its whole map, a tail included.
  Measured below: a restart after 100 changes read 282 rows at 16,000 records
  and 282 at 160,000; a sweep read 32,005 and 320,581.

## The three promises, and which stores keep them

A store carries a journal when it implements `JournalMedium.writeJournalled`,
and only then; `journalled(store, …)` refuses any other. Each call must keep:

1. **One unit**: the records' changes and their entries take effect together or
   not at all;
2. **Gap-free**: each journal's new entries take the next numbers after its
   newest, none skipped and none taken twice, whatever other writers do;
3. **Commit order is sequence order**: once entry `n` can be read, every entry
   before it, and the change behind it, can be read too.

Together they let a follower trust what it reads. A missing number can only mean
the journal let it go, never a writer still in flight; and a follower that has
read entry `n` will never later find a smaller one it skipped.

| Store          | Carries it | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SQLite         | yes, built | One transaction: the change, then the newest entry read, the batch's entries written in one plain `INSERT` (a number taken twice fails the transaction instead of overwriting), the ones past retention deleted in one statement. SQLite writes one transaction at a time across connections and processes, so all three hold across processes. Give the executor `BEGIN IMMEDIATE` and `busy_timeout`, or a writer that loses the race gets `SQLITE_BUSY` and its batch is refused. Tested with two writer processes and a follower in a third.                                                                                                      |
| Memory         | yes, built | Records are checked and streams collected first; from the first change to the last nothing awaits, so no other code in the process runs between them. All three hold, within the process, which is the only place the map exists.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Durable Object | yes, built | SQLite behind `transactionSync`, one request at a time: the SQLite path as it is. Checked in `workerd` (`src/durable/`): a statement may bind at most 100 values there, so a batch's entries and trims go in statements of at most 100.                                                                                                                                                                                                                                                                                                                                                                                                               |
| Postgres       | yes, built | One transaction; a `pg_advisory_xact_lock` per journal touched, taken in prefix order before the newest number is read, serializes journalled writers per journal across sessions and processes. Entries go in one multi-row `INSERT`, the trimmed in one `DELETE`. A `SEQUENCE` is not enough: numbers are drawn outside the commit, so a rolled-back write leaves a hole, and a later number can commit first, which a follower reads past and so loses the earlier one. Needs `C` collation (code-point order), as every listing here does. With `{ notify }` it also `NOTIFY`s in the same transaction. Tested with six sessions writing at once. |
| MongoDB        | could      | Not built. Multi-document transactions with a counter document per journal, on a replica set only. A standalone server cannot.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| IndexedDB      | could      | Not built. One `readwrite` transaction over the object store is atomic and serialized, across tabs too.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| fs, S3, IPFS   | no         | No unit across two keys. Record first, then entry: a crash between them loses the change for good. Entry first: a follower can read the entry, then the old record, and move past it. Neither is a journal.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| localStorage   | no         | Synchronous and single-threaded within a tab, but shared across tabs with no lock: two tabs take the same number.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Elasticsearch  | no         | No transaction across documents; refresh makes commit order and read order differ.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Where there is no unit, there is no journal: the wrapper refuses the store
rather than offering a weaker one that a follower would read as the strong one.

## Deletes

A delete is journalled like a write, with `op: "delete"`. An entry says that a
URI changed, not what it holds; the follower reads the URI when it gets to it,
finds nothing, and hands the target `[uri, null]`. So a delete followed by a
write, or several writes, are one change by the time they are read. A
`SaveClient.receive` that mixes writes and deletes hands the store its writes,
then its deletes: two units, each with its entries.

## Retention

`retain` is required: each journal keeps its newest `retain` entries. The call
that writes entry `n` deletes entry `n - retain` in the same unit, so the
journal never grows past `retain` and nothing else has to run to keep it there.
Each journalled change costs one row written and one deleted beyond the change
itself. The newest entry is never deleted, so the next number is always found in
the journal itself.

A follower whose cursor is older than the oldest entry kept sees the gap (the
first entry after its cursor is not the next number) and **sweeps the whole
prefix**, explicitly: `lag().sweepCause` says `compacted`. It saves the cursor
just before the oldest entry kept, with the sweep owed, before the first
backfill run. Size `retain` for the longest stop you would rather not sweep
after: changes per second under the scope times that stop.

A journal that holds nothing as far as a follower's cursor (it was cleared) is
also swept for (`reset`). A journal cleared and written past an old cursor again
cannot be told from the one before: to start a journal over, give it a new
prefix.

## Doors

A tail is a listing of the journal's prefix, so **the right to tail is the right
to list**. A door needs no rule of its own: it judges the tail locator like any
listing, and its cursor like any cursor, a URI under that prefix.

An entry names a URI that changed, so a journal tells whoever may list it what
changed in its scope, and when. Put each journal inside the same walls as its
scope, with a hole per owner. Not inside the scope itself, where its own entries
would be journalled (the wrapper refuses that), but beside it, under a root of
its own inside the same walls, as postings do:

```ts
journalled(store, {
  journals: [{
    scope: "mutable://app/orgs/{org}/{account}/notes/",
    prefix: "mutable://app/orgs/{org}/{account}/.journal/notes/",
  }],
  entry,
  retain,
});
```

A door that admits `mutable://app/orgs/o/u1/` admits u1's notes and u1's journal
of them, and no one else's. A journal over a whole app
(`mutable://ops/journal/app/`) is for the operator's followers only; no door
should admit a client to it. Each filled prefix is a journal of its own,
numbered on its own.

## What it does not do

- **It does not push.** `observeJournal` looks every `poll` ms, or sooner when a
  nudge says to: the writers' `SaveClient` emitter (this process),
  `dataVersionNudge` (SQLite, any process), `pgListenNudge` (Postgres `NOTIFY`,
  any process). A nudge carries nothing trusted; a lost one waits for the poll.
  Measured in [`OBSERVE.md`](OBSERVE.md).
- **It records store URIs.** Behind a `SaveMapper` that changes URIs, the
  follower's `changeOf` maps them back.
- **One store, one database.** Entries are numbered inside one store's unit; a
  rig that writes one scope to two databases has two journals.
- **MongoDB and IndexedDB** could carry it and do not yet.

## Measured

`deno run -A tests/journal-measure.ts`: a SQLite file with N records under
`mutable://app/`, one FTS5 index kept by a follower (batch 500), the writers on
a connection of their own. The follower is stopped, 100 records are changed (80
rewrites, 20 deletes), and it is restarted from its saved journal position; then
100 more are changed and it is restarted sweeping, as a follower of a
`SaveClient`'s emitter does on every start. Rows are every row the follower's
connection handed back (records, journal, FTS tables). Apple M-series laptop,
one run each.

| N       | restart      | ms      | rows read | backfill runs |
| ------- | ------------ | ------- | --------- | ------------- |
| 16,000  | from journal | 22.4    | 282       | 0             |
| 16,000  | sweep        | 85.8    | 32,005    | 32            |
| 160,000 | from journal | 132.5   | 282       | 0             |
| 160,000 | sweep        | 1,610.7 | 320,581   | 320           |
| 16,000  | first start  | 652.8   | 16,069    | 33            |
| 160,000 | first start  | 8,537.5 | 160,645   | 321           |

The rows a journal restart reads depend on the changes only; its time at 160,000
is mostly the FTS index taking 100 changes against a larger index. The first
start sweeps either way. Writing N records in batches of 500 cost 226 ms plain
and 443 ms journalled at 16,000 (1.96x), 7.2 s and 10.0 s at 160,000 (1.39x):
one more row written per change, one deleted once the journal is full. (Since
then the entries of a batch go in one statement: 1.08x at 160,000 records in a
same-process A/B, and no measurable change at 16,000; see
[`OBSERVE.md`](OBSERVE.md#write-overhead).)
