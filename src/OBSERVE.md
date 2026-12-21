# Observe: one protocol, several ways to supply it

A node is `{ receive, read, observe, status }`. `receive` promises nothing about
settlement: a client sends, then listens. It confirms that what it sent has
settled with `read` (ask) or `observe` (be told), and which one is the client's
choice. A follower that keeps a search index in step with a store is the same
client at scale: it is told what changed and reads it.

So `observe` is the protocol, and there is more than one way to supply it. Each
is a protocol of its own, with its own guarantee, its own cost, and its own
demand on the store and the deployment. This note names them, says what each
guarantees, measures them the same way, and says which to use where. The
follower (`search/follow.ts`) and a sender waiting for settlement see only
`observe`; neither knows which supplier is behind it.

## The protocol

Nothing is added to a node. The locator gets one parameter that this package's
grammar already has (`cursor`, in `url.ts`: "go on after this key"), and two
strings in a yielded batch get a meaning (`observe/mod.ts`):

| locator                     | means                                    |
| --------------------------- | ---------------------------------------- |
| `<prefix>**`                | live, from whenever the supplier listens |
| `<prefix>**?cursor=<token>` | every change after `<token>`, then live  |
| `<prefix>**?cursor=`        | live from now, and say where now is      |

| element of a yielded batch  | means                                                                                                 |
| --------------------------- | ----------------------------------------------------------------------------------------------------- |
| a URI                       | it changed; read it                                                                                   |
| `<prefix>**?cursor=<token>` | a **resume point**: everything before it has been yielded; observing it later resumes right after     |
| `<prefix>**`                | a **gap**: the stream does not account for changes before this point; sweep, every read after the gap |

A resumable supplier ends each batch with a resume point, and yields a batch of
only a resume point each time it looks and finds nothing new (it has reached its
head): two of those after a moment mean everything made before that moment has
been yielded. That is how a sender knows its sends have settled, and how
`caughtUp()` works.

**The cursor's value is the supplier's own token**, opaque to whoever observes:
a journal entry's URI, a Postgres LSN. A supplier that cannot resume **refuses**
a cursor: its iterator throws before yielding. `SaveClient`'s emitter does,
because b3nd-core's glob matcher refuses a segment like `**?cursor=`. That
refusal is the handshake: an observer asks with a cursor first, and falls back
to the bare pattern (and a sweep on every start) only when refused. Nothing
silently ignores a cursor, which would be the one failure an observer could not
see.

**Pulling acknowledges.** A resumable supplier is read on demand: it looks when
asked for the next batch. An observer asks only once it has handled the last
batch and kept its resume point, so asking is the acknowledgement a replication
slot needs. A supplier may let go of what came before the last resume point it
yielded once the next batch is asked for.

`cursor` or `after`? `after=<seq>` was the idea to test. `url.ts` keeps a closed
set of standard parameters (an unknown one throws) and an open space of
`x-<ns>.<key>` extensions. `cursor` is already in the closed set, and its
meaning in a listing, "go on after this key", is the meaning here; a journal's
token is the same entry URI a tail passes as `cursor`. So the resume point is in
the grammar with nothing added. Observe matching itself (b3nd-core's
`compilePattern`) treats locators as pure globs and rejects any query, which is
what makes a cursor fail loudly on a supplier that does not understand it. The
name is the owner's call; renaming it touches `observe/mod.ts` and nothing that
observes.

### Guarantees

| guarantee   | what a supplier promises                                                                                                      | resume                                |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `live`      | every change it can see, made while it listens; refuses a cursor                                                              | none: the observer sweeps every start |
| `heartbeat` | every change it can see, made while it listens; a gap first, then resume points as heartbeats                                 | every resume is a gap                 |
| `resumable` | every change after a resume point it still holds, from every writer, in commit order; past what it keeps, a gap; never a skip | exact                                 |

What none promises: order across URIs that a reader relies on, or one yield per
change. Observe says a URI changed and the reader reads it, so a URI yielded
twice, or two changes yielded as one, lose nothing. Every supplier here yields a
URI changed twice within one look once.

### Conformance

`observe/conformance.ts` holds any supplier to the guarantee it declares. It
keeps a copy of the observed prefix by hand, as a follower keeps an index:
yielded URIs are read and applied only when a resume point after them arrives,
what came after the last point is dropped at a stop, and a gap is answered by
sweeping. It stops and resumes repeatedly, sometimes while a batch of writes is
landing and sometimes after one batch of a replay, makes changes while stopped,
and after each phase waits for two idle batches and requires **the copy to equal
the store**. A change skipped leaves the copy behind and fails; a check that a
supplier dropping every fifth URI is caught is part of the suite. A resumable
supplier must not answer a gap for a point it holds, and must answer one past
what it keeps.

| supplier                                            | declared    | where checked                                                     |
| --------------------------------------------------- | ----------- | ----------------------------------------------------------------- |
| `SaveClient` emitter                                | `live`      | `observe/observe.test.ts`                                         |
| `observeJournal`, memory; nudged by the emitter     | `resumable` | `observe/observe.test.ts`                                         |
| `observeJournal`, SQLite file, `data_version`       | `resumable` | `observe/observe.test.ts` (writer on its own conn.)               |
| `observeBySweep`                                    | `heartbeat` | `observe/observe.test.ts`                                         |
| `observeJournal`, Postgres, polled and `LISTEN`     | `resumable` | `postgres/observe.test.ts` (with a Postgres)                      |
| `observePgChanges`, a replication slot              | `resumable` | `postgres/observe.test.ts` (with a Postgres)                      |
| `observeJournal` in a Durable Object, emitter nudge | `resumable` | `durable/durable.test.ts` (`workerd`; in the object and over RPC) |

## The suppliers

### 1. The emitter: `SaveClient`

Every `SaveClient` emits after the store's write or delete resolves, to
observers of that same object. **Live.**

- Sees: writes through that one `SaveClient`, in that process. Not another
  client over the same database, not another process, not SQL.
- Restart: nothing replays; the observer sweeps the whole prefix.
- Writes: nothing more.
- Order and repeats: one yield per write, in the order the writes resolved;
  repeats kept (the follower folds them).
- A door grants: the right to observe the prefix, on the node that writes.

### 2. A journal: `observeJournal`

The store writes one ordinary output per change, `<journal><seq>`, in the same
transaction ([`JOURNAL.md`](JOURNAL.md)); `observeJournal` tails it with paged
listings from the cursor. **Resumable.** The cursor is the last entry's URI.

- Sees: every writer that writes through a journalled store over the same
  database, in any process.
- Restart: reads the entries after the cursor and the records they name; a
  cursor older than retention, past the newest entry, or from another journal is
  a gap.
- Writes: one more row per change, and one deleted once the journal is full.
- Order and repeats: sequence order, which is commit order; a URI once per page;
  at least once across a resume.
- Needs a store that keeps the three promises (one unit, gap-free, commit order
  is sequence order): SQLite, Postgres, memory. Not fs, S3, IPFS, localStorage,
  Elasticsearch.
- A door grants: the right to list the journal's prefix. Put each journal inside
  the walls of its scope (one per owner, with holes), and a door that admits an
  owner's root admits that owner's journal and no one else's.

It looks every `poll` ms once it has reached the newest entry, or sooner when a
**nudge** says to. A nudge is any stream whose yields only mean "look now"; it
carries nothing the supplier trusts, and one lost only waits for the poll:

| nudge              | sees                                         | costs                                         |
| ------------------ | -------------------------------------------- | --------------------------------------------- |
| none (poll only)   | —                                            | one tail query per poll                       |
| `observeNudge`     | the writers' `SaveClient`, this process      | nothing                                       |
| `dataVersionNudge` | any commit to the SQLite file, any process   | `PRAGMA data_version` every ms (no page read) |
| `pgListenNudge`    | Postgres `NOTIFY` in the write's transaction | one `NOTIFY` per journal per transaction      |

### 3. A listing: `observeBySweep`

List the prefix every `interval`, compare each record's fingerprint with the
listing before, yield what was added, changed or removed. **Heartbeat.** It
needs nothing but reads, so it is the honest fallback for stores with no unit
across keys (fs, S3, IPFS), where no journal can be kept.

- Sees: every writer, anywhere, that writes where it lists.
- Restart: nothing to resume from (its last listing is in memory): a gap after
  its first listing, so the observer sweeps too. A restart reads the prefix
  twice.
- Writes: nothing more.
- Order and repeats: none; a change and its undoing between two listings are not
  seen (the store ends as it began, so nothing is missed).
- Each look reads every record under the prefix: the interval has to be longer
  than a listing takes, and delivery waits for it.
- A door grants: the right to list the prefix, which a reader has anyway.

### 4. Postgres itself: `observePgChanges`

A logical replication slot, read with the SQL functions, decoded by `pgoutput`
through a publication of the table's `uri` column alone. **Resumable.** The
cursor is the commit LSN of the last transaction yielded; the slot moves only
when the next batch is asked for.

- Sees: every committed change to the table, from any session, process, or plain
  SQL.
- Restart: replays every transaction after the cursor; a cursor behind the slot
  is a gap.
- Writes: nothing more in the application. The server needs
  `wal_level =
  logical` (a restart to turn on), and the slot keeps WAL from
  its point on: a follower that stops for good must have its slot dropped, or
  the disk fills.
- Order and repeats: commit order; a URI once per look; at least once across a
  resume.
- Needs Postgres 15 or later, a role with `REPLICATION`, one slot per follower.
- A door grants: nothing a b3nd door can judge. The slot is the operator's,
  reached by a session of its own, and it sees the whole table, every owner. It
  is for the operator's followers, never for a client.

### Considered, not built

- **`NOTIFY` carrying the URI, without a journal.** Live across processes, but a
  notification sent while nobody listens is gone, and the payload is limited to
  8,000 bytes: a `live` supplier with more machinery than the emitter, and no
  restart. The journal with a `LISTEN` nudge has its reach and resumes.
- **SQLite's `update_hook`.** In-process only, the emitter's reach at the
  driver's level, and not exposed by `@db/sqlite`.
- **MongoDB change streams.** The store-native resumable feed for a replica set:
  the same shape as the slot (a resume token as the cursor). Not built; no
  MongoDB here was a replica set.

## The numbers

`deno run -A tests/observe-measure.ts --sizes 16000,160000 --pg <url>`: a store
holding N records under `mutable://app/`, an in-memory index kept by a follower
(batch 500), the writers on connections of their own. Journal and slot polls 100
ms; the sweep lists every 1,000 ms. SQLite is a file on an Apple M-series
laptop; Postgres 16 runs in a podman container (768 MB) on the same machine,
reached over 127.0.0.1. **The host carried other agents' work throughout (load
average 8 to 13)**: times moved by up to 2x between runs. So:

- **confirmed**: counts (rows read, queries, sweeps, changes missed), which do
  not depend on load, and every comparison made within one run or one round;
- **median of n**: times over the runs where the code behind them did not change
  (n is given);
- **single run**: everything at 160,000, and some Postgres slot figures at
  16,000 after its climb. Read those as an order of magnitude.

**Changes missed: 0**, in every run of every strategy at both sizes, after
restarts and bursts, and in every conformance run. That is the confirmed result;
the rest is cost.

### Delivery and send→seen

Delivery: 200 single writes 5 ms apart in this process, from a write's return to
the index holding it. Send→seen: a sender observes with `?cursor=` (bare when
refused), sends 200 outputs in 10 receives of 20, and times from each receive's
return to the URI coming back through `observe`: how long until a client knows
its sends have settled.

| strategy                       | delivery p50 / p95 ms, 16k (median of 2) | send→seen p50 / p95 ms, 16k (1 run) | delivery p50 / p95 ms, 160k (1 run) | send→seen p50 / p95 ms, 160k (1 run) |
| ------------------------------ | ---------------------------------------- | ----------------------------------- | ----------------------------------- | ------------------------------------ |
| SQLite emitter                 | 0.1 / 0.6                                | 0.7 / 18                            | 0.1 / 0.7                           | 0.2 / 0.5                            |
| SQLite sweep                   | 691 / 1,028                              | 1,502 / 1,510                       | 1,233 / 1,624                       | 3,049 / 3,050                        |
| SQLite journal, poll           | 52 / 100                                 | 60 / 78                             | 52 / 99                             | 100 / 105                            |
| SQLite journal, `data_version` | 2.1 / 3.6                                | 15 / 20                             | 2.1 / 4.8                           | 15 / 22                              |
| SQLite journal, emitter nudge  | 0.2 / 0.7                                | 0.3 / 0.8                           | 0.2 / 1.5                           | 0.5 / 0.8                            |
| Postgres emitter               | 0.7 / 9                                  | 0.1 / 0.7                           | 1.2 / 6.9                           | 0.4 / 1.2                            |
| Postgres journal, poll         | 68 / 123                                 | 72 / 102                            | 76 / 160                            | 69 / 95                              |
| Postgres journal, `LISTEN`     | 2.2 / 11                                 | 4.3 / 5.9                           | 4.5 / 29                            | 1.1 / 15                             |
| Postgres slot (`pgoutput`)     | 54 (median of 3) / 115 (1 run)           | 69 / 97                             | 61 / 160                            | 61 / 96                              |

### Reach, restart, idle

Restart: the follower is stopped, another client makes 100 changes (80 rewrites,
20 deletes), and it is restarted from its saved position; rows are what the
follower's side read until the index agreed. Idle: what the follower's side asks
of the store in 2 s with nothing written.

| strategy                       | writers in other processes | restart rows, 16k / 160k (confirmed) | restart ms, 16k (median of 2) / 160k (1 run) | sweeps at restart | idle queries / rows per 2 s (confirmed)                         |
| ------------------------------ | -------------------------- | ------------------------------------ | -------------------------------------------- | ----------------- | --------------------------------------------------------------- |
| SQLite emitter                 | not seen                   | 16,580 / 160,580                     | 111 / 2,654                                  | 1                 | 0 / 0                                                           |
| SQLite sweep                   | seen                       | ~66,000 / ~803,000 (with timing)     | 45 / 1,077                                   | 1                 | 17 / 16,000 at 16k; 161 / 160,000 at 160k                       |
| SQLite journal, poll           | seen                       | 180 / 180                            | 3 / 3                                        | 0                 | 19 / 0                                                          |
| SQLite journal, `data_version` | seen                       | 180 / 180                            | 2 / 2                                        | 0                 | 1 / 0 (the probe's ~2,000 `data_version` reads are not counted) |
| SQLite journal, emitter nudge  | seen                       | 180 / 180                            | 6 / 5                                        | 0                 | 19 / 0                                                          |
| Postgres emitter               | not seen                   | 16,580 / 160,580                     | 293 / 5,234                                  | 1                 | 0 / 0                                                           |
| Postgres journal, poll         | seen                       | 180 / 180                            | 56 / 53                                      | 0                 | 18 / 0                                                          |
| Postgres journal, `LISTEN`     | seen                       | 180 / 180                            | 70 / 34                                      | 0                 | 1 / 0                                                           |
| Postgres slot (`pgoutput`)     | seen (plain SQL too)       | 188 / 188                            | 200 / 211                                    | 0                 | 18 / 0                                                          |

The emitter's and the sweep's restarts read the whole prefix (the sweep twice:
its own first listing, then the follower's sweep after the gap); the journal's
and the slot's read the 100 changes and their records, at either size.

### Burst: 10,000 writes

100 batches of 100, every 10 ms, 30 % rewrites of existing records, written in
this process while the follower runs. Drain: from the last write's return to the
index agreeing. Per URI: hand-ons per distinct URI written (above 1: a URI
rewritten after it was handed on is handed on again; nothing is lost either
way).

| strategy                       | burst written in, ms | drain ms    | p50 / p99 ms to the index  | per URI    |
| ------------------------------ | -------------------- | ----------- | -------------------------- | ---------- |
| SQLite emitter, 16k / 160k     | 1,159 / 1,212        | 1 / 1       | 1 / 6, 1 / 13              | 1.26, 1.03 |
| SQLite sweep                   | 1,298 / 4,328        | 904 / 1,376 | 678 / 1,064, 1,590 / 2,122 | 1.04, 1.03 |
| SQLite journal, poll           | 1,325 / 1,357        | 77 / 91     | 64 / 120, 64 / 117         | 1.26, 1.03 |
| SQLite journal, `data_version` | 2,210 / 1,212        | 2 / 1       | 12 / 168, 2 / 30           | 1.26, 1.03 |
| SQLite journal, emitter nudge  | 1,246 / 1,983        | 1 / 2       | 2 / 35, 6 / 191            | 1.26, 1.03 |
| Postgres emitter, 16k / 160k   | 6,559 / 8,418        | 77 / 46     | 71 / 188, 65 / 247         | 1.26, 1.03 |
| Postgres journal, poll         | 9,688 / 7,345        | 1,007 / 263 | 648 / 2,256, 484 / 1,151   | 1.26, 1.03 |
| Postgres journal, `LISTEN`     | 10,482 / 11,272      | 46 / 392    | 73 / 596, 63 / 751         | 1.26, 1.03 |
| Postgres slot (`pgoutput`)     | 5,927 / 9,397        | 517 / 416   | 208 / 1,276, 331 / 1,317   | 1.26, 1.03 |

SQLite columns are the median of 2 at 16,000 and one run at 160,000; Postgres at
16,000 is the median of 2 (the slot: of the 3 runs after its climb).
`PostgresStore` writes one row per statement, so 10,000 Postgres writes take 5
to 15 s here, not one: every Postgres burst is spread over that time.

### Write overhead

Writing N records in batches of 500, each kind once per round, interleaved so a
ratio compares runs under the same load.

| store                            | 16,000: x plain                                                                                | 160,000: x plain        |
| -------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------- |
| SQLite journalled (batched)      | 1.51 (A/B, median of 3)                                                                        | 1.08 (A/B, median of 3) |
| SQLite journalled (one row each) | 1.55 (A/B, median of 3)                                                                        | 1.48 (A/B, median of 3) |
| Postgres journalled              | 1.16 (median of 3)                                                                             | not measurable (below)  |
| Postgres journalled + `NOTIFY`   | 1.29 (median of 3)                                                                             | not measurable (below)  |
| Postgres plain, for the slot     | 1.00 (the cost is the server's `wal_level = logical`, not measured: it needs a server restart) |                         |

At 160,000 on Postgres one round ran while the host's load average was 17 to 21:
plain took 570 s, journalled 255 s, journalled with `NOTIFY` 70 s. That says the
load, not the journal; no ratio is given. At 16,000, where three rounds ran, the
journal cost 1.16x and `NOTIFY` 1.29x.

The A/B runs the old and new SQLite `writeJournalled` and a plain store in one
process, alternating, three rounds: at 160,000 the batched one was faster than
the old in all three rounds; at 16,000 the two cannot be told apart.

## The climbs

| what                            | before                                          | after                                                                     | how                                                                                                                                   | confirmed?                                                              |
| ------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| journal delivery, SQLite        | p50 52 ms (poll 100)                            | 2.1 ms (`data_version`), 0.2 ms (emitter)                                 | a nudge wakes the tail; the poll stays as a safety                                                                                    | yes: every run, both sizes                                              |
| journal delivery, Postgres      | p50 68 ms (poll 100)                            | 2.2 ms                                                                    | `NOTIFY` in the write's transaction, `pgListenNudge`                                                                                  | yes: 2 runs at 16k                                                      |
| slot under a burst, Postgres    | p99 2.3 to 7.4 s; writers 1.5x to 4.8x slower   | p99 0.5 to 1.4 s; writers as with no slot                                 | `pgoutput` with a publication of `uri` only, not `test_decoding` (every column as text): 16 ms against 73 ms to decode 10,000 changes | yes: 4 runs before, 3 after, back to back with the emitter as a control |
| journal write overhead, SQLite  | 1.48x at 160k                                   | 1.08x at 160k                                                             | a batch's entries in one `INSERT`, trims in one `DELETE`                                                                              | at 160k (3 of 3 rounds); **not at 16k** (1.55x against 1.51x)           |
| restart of a resumable follower | (journal prototype) a sweep owed was saved late | saved before the first backfill run, and after every run, stopping or not | the position is persisted on every step                                                                                               | tests                                                                   |

Where it flattened: the SQLite journal's remaining overhead is the second row
itself; a `data_version` probe every millisecond is at the timer's floor; the
slot's delivery is its poll (a faster poll is the knob, at one query per look);
the Postgres burst is bound by the store's one-row-per-statement writes, which
is the store's and not observe's.

## Recommendations

Which supplier, by store and deployment. Every one of them keeps the index in
step (nothing was missed in any run); they differ in what they see, what a
restart costs, how soon, and what they ask of the store.

| store, deployment                                                      | use                                                                                                  | why                                                                                                                                                                                         |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| any store; the follower runs in the writers' process; the prefix small | the `SaveClient` emitter                                                                             | free, sub-millisecond; but blind to every other writer, and every restart sweeps the prefix (O(records))                                                                                    |
| SQLite, writers in several processes                                   | a journal, `dataVersionNudge`, a poll of a second or so as a safety                                  | sees every process, ~2 ms delivery, a restart reads what changed (O(changes)); writes cost 1.1x plain at 160k records, 1.5x at 16k                                                          |
| SQLite (or memory), writers in the follower's process                  | a journal, `observeNudge` on the writers' client, a poll as a safety                                 | the emitter's latency with the journal's restart and reach                                                                                                                                  |
| Postgres, the operator controls the server                             | a replication slot (`observePgChanges`)                                                              | nothing written beyond the records, sees plain SQL too, resumes exactly; asks for `wal_level = logical`, a `REPLICATION` role, one slot per follower, and dropping slots that are done with |
| Postgres, an ordinary role                                             | a journal and `pgListenNudge` (`PostgresStore` with `{ notify }`)                                    | ~3 ms delivery, any process, exact resume; a journal row and a `NOTIFY` per write                                                                                                           |
| fs, S3, IPFS, localStorage, Elasticsearch                              | `observeBySweep`, an interval above a listing's time; or keep the prefix in a store that can journal | the only honest one: no unit across keys means no journal. Each look and each restart read the whole prefix: shard prefixes small, or move them                                             |
| MongoDB on a replica set                                               | not built: a change stream, the slot's shape                                                         | a resume token as the cursor                                                                                                                                                                |

For a client waiting on settlement (send, then listen), the same table holds,
with the client in the follower's place: observe with `?cursor=` before sending,
send, and wait for the URIs. A journal or slot tells a client of a send made
anywhere; the emitter only of sends through the client it observes. A door
admits a client to a journal by the right to list it, so a journal per owner
inside the owner's walls is what lets clients observe their own settlements; a
slot is never a client's.

Polls are knobs, not defaults: a journal's or slot's poll sets the delivery of
an un-nudged change (about half the poll) against one query per poll while idle;
a sweep's interval sets delivery against a whole listing per interval.

## The journal's API, revisited

- `followStore` has no `source` knob. It takes a node with `read` and `observe`
  and a `FollowPosition` (`{ resume, sweeping, sweepMark }`); what supplies
  `observe` is attached with `withObserve(node, observeJournal(…))`, and the
  follower behaves the same behind any of the four.
- `writeJournalled` stays where it was: the method a store implements to carry a
  journal (`JournalMedium`), called by `journalled` and nothing else. It is an
  implementation detail of the journal supplier. `observeJournal` replaces the
  follower's `journal: { prefix, changeOf, poll }`; it finds the journal from
  the observed prefix and the same layouts given to `journalled`.
- `tailJournal`, `journalHead` and the key helpers stay public: a tail is still
  an ordinary read, and a client may make one without observing.
- What the follower saves changed shape: `resume` is a resume point (a locator),
  not a journal entry; a position saved by the journal prototype (`cursor`) is
  refused with a message, and a follower started without one sweeps once.

## What is not done

- **Postgres write path.** `PostgresStore` upserts one row per statement, so
  10,000 writes take about 5 s here, not one: every Postgres burst row is a
  burst spread over 5 s. A multi-row upsert would serve every strategy; it is
  the store's, not observe's, and is not done.
- **Point reads on Postgres.** A follower's drain reads 500 URIs as 500
  statements; `uri = ANY($1)` would make it one.
- **IndexedDB, MongoDB.** Their journals (or change streams) are not built; the
  table above says which could. A Durable Object carries the SQLite journal
  (`durable/`).
- **A `pgoutput` slot nudged.** The slot is polled. A trigger-free nudge would
  need writers to `NOTIFY`, which is the journal's cost; a faster poll is the
  knob for now.
- **Noise.** The host ran other agents' work throughout (load average 10 to 13);
  Postgres ran in a 768 MB container on the same machine. Absolute numbers moved
  by 2x between runs; the comparisons above were made within a run, and the
  write ratios within a round.
