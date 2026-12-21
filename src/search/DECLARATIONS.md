# Index declarations

Status: proposal on `feat/search-declare`. Prototype in
[`declaration.ts`](declaration.ts) (the interpreter) and
[`declared.ts`](declared.ts) (the node that serves declarations). A node takes
declarations at mount and while it runs (`feat/search-declare-live`; see
[Declarations while running](#declarations-while-running)).

## The ask

An app controls the contracts it holds with the apps it shares data with. So an
app says what it expects indexed, both where it writes and where it reads. It
does not leave that to code the operator happens to mount.

Until now, the operator gave every search node a `TextOf` in code
([`PROTOCOLS.md`](PROTOCOLS.md)). That had two gaps:

- An app could not say, as data, what it expects indexed.
- A reader could not say which index it expects, so it could be answered under
  another one without knowing it.

A declaration closes both gaps. Read it as one sentence from an app's library:
"this app writes ABC and indexes XYZ".

## Layers

| layer    | examples                                | what it owns here                                                                                                                                         |
| -------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| domain   | notes, tasks, events, payments          | The payload's shape. The declaration: which records, which fields are text, which field is time. The decoder for its own byte schema.                     |
| workflow | sharing, auth, collaboration, timelines | Who may read what. Doors judge a search by `literalScope` as before. Two apps agree on a declaration. A sealed record's app chooses what leaves the seal. |
| data     | index, mutate, delete, search, rank     | The interpreter, the search strategies, `x-search.index`, refusals, reindexing. None of it holds domain code.                                             |

A search node never authenticates or authorizes. Auth is workflow and lives at
the door in front of the node. The declaration is the seam between the layers:
the domain writes it, and the data layer runs it without knowing what a note is.

## Writing: a declaration is data

```json
{
  "name": "app-a.notes",
  "version": 1,
  "covers": ["mutable://app/accounts/{account}/notes/{id}"],
  "text": ["/title", "/body"],
  "time": ["/updatedAt"]
}
```

The app writes this as an ordinary output, at a URI it owns. The recommended URI
holds one record per version, and a version is never rewritten:

```
mutable://app/apps/app-a/indexes/notes/1
```

That URI is the touchpoint where the app produces data: its library ships the
codec that writes notes and the declaration that says how notes are found.

| key       | required | meaning                                                                                                                                                                                                                                                                                                                                                                                             |
| --------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`    | yes      | Lower case letters, digits, `.`, `_`, `-`, `/`. Put the app's own prefix first (`app-a.notes`), since one node may serve several apps.                                                                                                                                                                                                                                                              |
| `version` | yes      | A whole number above 0. Any change to what is indexed is a new version. A version names a contract, not a release, so there is no "compatible" bump: any change can change answers.                                                                                                                                                                                                                 |
| `covers`  | yes      | URI templates of the records indexed. Each is matched whole: `{var}` is one segment, `{+var}` is any text. So `…/events/{id}` does not cover `…/events/{id}/status` or `…/events/{id}/links/{to}`.                                                                                                                                                                                                  |
| `except`  | no       | Templates of URIs inside `covers` that are not records, for leaves that sit at the record's own level. A dotted sibling (`…/events/{id}.status`, `…/events/{id}.draft`) is one segment, so `{id}` covers it unless `except` names it.                                                                                                                                                               |
| `decode`  | no       | The name of a decoder the operator registers (`app-b/event@1`). Without it, a payload is JSON: an object as the node hands it over, or UTF-8 JSON bytes.                                                                                                                                                                                                                                            |
| `text`    | yes      | JSON pointers (RFC 6901). A string or number is taken as it is. An array or object gives every string and number inside it, keys left out. `""` is the whole payload.                                                                                                                                                                                                                               |
| `time`    | no       | One pointer to an instant, or two pointers to a date and a time of day. An instant is milliseconds since the epoch or an ISO 8601 date or date-time. The pair is a date (`2026-12-21`) and a time of day (`09:15`). A date-time with no offset is read as UTC, so every node reads it the same. A note uses `["/updatedAt"]`; an event uses `["/date", "/start"]`, which is when the event happens. |

`parseDeclaration` refuses unknown keys. A node that skipped a key it did not
know would be keeping a different contract from the one written.

`interpret(declaration, { decoders })` returns three things:

- `textOf`, the `TextOf` every strategy already takes;
- `timeOf`, the `TimeOf` (`(uri, payload) => number | null`) the ranking seam
  takes, or `null` when the declaration names no `time`. A null `timeOf` makes
  the operator choose, instead of getting a function that always answers null.
  `ftsSearch` takes it as it is (`timeOf: d.timeOf`), and its index is made to
  keep times when there is one
  (`provisionFtsSearch(…, { prefixes, times: d.timeOf !== null })`): a
  declaration that names a `time` answers `x-order=recent`, one that names none
  refuses it. `declaredSearch` holds the layer to that: when it takes a
  declaration that names a `time` (at mount, and at `declare`) it asks the layer
  one search in `x-order=recent`, and a layer that refuses the order (an index
  made without times, a strategy handed no `timeOf`) refuses the mount, with
  what to do. The one search is a read of the layer, and over an engine that
  does not answer it takes the layer's deadline;
- `covers(uri)`.

Uncovered URIs, excluded siblings, and payloads that fail to decode have no text
and no time. They are not errors. Nothing else in the node changes: every
strategy still takes a `TextOf`, so they all benefit.

### Bytes in an app's own schema: a named decoder

An event kept as bytes in the app's own schema (protobuf, CBOR, a frame of its
own) has no fields JSON pointers can reach. There were two ways to handle it:

1. Bytes payloads need a `TextOf` and a `TimeOf` written in code.
2. The declaration names a decoder (`"decode": "app-b/event@1"`). The operator
   registers the decoder explicitly in `interpret(…, { decoders })`. Pointers
   then read what it returns.

The prototype takes (2):

- **The contract stays one thing.** With (1), a bytes app falls out of
  declarations altogether: it has no `name@version`, no `x-search.index` and no
  refusal. The contract would then live in code again, which is the gap this
  closes.
- **A decoder is a codec, not an index policy.** It turns bytes into the record,
  the same decoder the app's library already ships to read its own records.
  Which fields are text, which are time, and which records count all stay in the
  declaration, as data. The node still knows nothing of events.
- **It is explicit.** The decoder name carries its own version. A declaration
  naming a decoder that is not registered is refused when the node is mounted,
  not on the first record. The registry is required even when it is empty.

The cost is that code of the app's does run in the node. It is a function from
bytes to a value, so it is small and easy to review, but the operator still has
to trust it.

## Reading: naming the contract

A reader names the declaration it expects on the search locator. The param
follows the `x-<ns>.<key>` extension grammar of [`src/url.ts`](../url.ts):

```
mutable://app/accounts/ana/notes/{id}?search=dent&limit=20&x-search.index=app-a.notes@1
```

`await declaredSearch(records, { declarations, decoders, layer, unnamed, ledger })`
serves several declarations, the ones given at mount and the ones it takes while
running:

- **Served.** The param is stripped and the search goes to that declaration's
  own index. The cursor slot of the answer names the index again, so the next
  page is asked under the same contract.
- **Not served.** The search is refused in its own slot, with the payload
  `{ refused: { code: "unserved", message } }` (see
  [`PROTOCOLS.md`](PROTOCOLS.md#a-searchs-answer-or-its-refusal)); the other
  locators of the read answer. The message names what the node does serve:
  `This node does not serve the index app-a.notes@2; it serves app-a.notes@1, app-b.notes@1`.
  A malformed `name@version` is the caller's grammar: it throws `SearchError`
  (`INVALID_URI`, a 400), and the whole read with it.
- **Filling.** An index declared while running is refused in its slot
  (`code: "filling"`) until its fill completes, and the message says how far the
  fill stands:
  `This node does not serve the index app-a.notes@2 yet: it is filling (120 records listed, at mutable://app/accounts/ana/notes/3), and is answered once its fill completes, never part-filled; it serves app-a.notes@1`.
- **Retired.** Refused in its slot (`code: "unserved"`):
  `This node does not serve the index app-a.notes@1, which is retired; it serves app-a.notes@2. …`
- **On a locator that is not a search.** The param is the caller's grammar: it
  throws `SearchError`, and the whole read with it.
- **On a node that serves no declarations.** Every plain strategy (`searchable`,
  `ftsSearch`, `elasticsearchSearch`, `neo4jSearch`, `postingSearch`) refuses a
  search that names an index. Each reads text one way, its own `TextOf`, and
  must not answer under another contract's name. The check lives in
  `parseSearchLocator`, which they all share.

### A search with no `x-search.index`

The `unnamed` option says what a search with no index means. It is required,
because a node that picked an answer on its own would answer under a contract
the reader never chose.

| `unnamed`                 | a search with no index is                                                                                                                                                                           |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"refuse"`                | Thrown as `SearchError`, naming the indexes served: it is a rule of this node the caller broke, so the whole read is refused. This is the recommended setting.                                      |
| `"pass"`                  | Sent untouched to the node behind. A store refuses it (`Unknown read param: search`); an older search node answers it under its own `TextOf`. Use this while moving readers over.                   |
| `{ as: "app-a.notes@1" }` | Answered under that declaration. The cursor slot carries `x-search.index=app-a.notes@1`, so the reader can see which contract answered. Refused in its slot while that index is filling or retired. |

## How one node serves several declarations

`layer(below, declared, cost)` builds one search node per declaration, in front
of the node below it: the first in front of `records`, the next in front of
that, and so on.

- **Strategies fit unchanged.** Any strategy that stands in front of a node
  (`searchable`, `ftsSearch`) fits as it is, given `declared.textOf`.
- **Each declaration has its own index.** For FTS5 that is its own table; for
  Elasticsearch, its own index name; for Neo4j, its own `space` in the one graph
  (`neo4jSearch({ space: declared.key, covers: declared.covers, … })`). The
  operator names it from `declared.key`. Two declarations over the same records
  keep their own words and answer apart, and filling one reads and writes
  nothing of another's.
- **Writes.** A write reaches `records` once. Each index then indexes what its
  own declaration covers.
- **What a read cost.** `declaredSearch` takes a required `cost` (`null` tells
  nobody), told once per read with the array the read was given
  ([`OPERATING.md`](OPERATING.md#charging-a-read)). A read is answered by one
  layer per index it names, each counting its own statements, so `layer` is
  handed the listener to give its strategy (`ftsSearch(below, { …, cost })`),
  and the layers' counts of one read are summed into one report. The slots are
  the node's own count of what each search was answered or refused with, its own
  `unserved` and `filling` among them. A layer whose strategy reports nothing (a
  scan, a node beside the store) adds nothing to the sums, and `rowsRead` and
  `rowsWritten` are then `null`.
- **Reads.** A search goes straight to its own layer. That layer reads rows
  through the layers below, which pass rows through untouched. Every other
  locator goes to `records`.
- **Nodes beside the store.** Strategies that sit beside the store
  (`elasticsearchSearch`, `neo4jSearch`) are put in front of it with the
  receive-then-index split shown in [`OPERATING.md`](OPERATING.md), and become
  layers the same way. `declared.test.ts` does this for Elasticsearch with a
  test-local adapter (`inFront`), against a live cluster when `B3ND_ES_URL` is
  set. The package does not export the adapter.

Each declaration served adds its own index writes to every receive under its
`covers`. Scan adds none. A node beside the store is given `covers` and sends
nothing to its engine for a URI outside them.

### What a fill reads

A fill reads the declaration's reach, not the store: `coversReach(covers)` lists
each template from its literal prefix through a glob of its holes, and
`backfillReach` walks the reaches with one mark (see
[`OPERATING.md`](OPERATING.md#filling-only-what-an-index-covers)). An app among
five under `mutable://app/orgs/{org}/{space}/<app>/{id}` reads about a fifth of
the records under `mutable://app/orgs/`, and the other four indexes are not
touched.

## Collaboration

Two apps sharing records each declare their own index over the same records.
app-a writes the notes and finds them by title and body. app-b works over the
same notes and finds them by title only:

```json
{ "name": "app-a.notes", "version": 1, "covers": ["mutable://app/accounts/{account}/notes/{id}"], "text": ["/title", "/body"] }
{ "name": "app-b.notes", "version": 1, "covers": ["mutable://app/accounts/{account}/notes/{id}"], "text": ["/title"] }
```

One node serves both, and the same words answer differently under each
(`declared.test.ts`):

- "dentist" finds notes 1 and 2 under app-a, and only note 1 under app-b.

No app's index changes another's answers. Neither app needs the other's code, or
even the other's declaration, to keep its own contract.

A declaration reads only what the node already holds. It does not widen what
anyone may read. A door judges a search by its literal prefix whatever the
index, and a reader who may read the records may read their fields anyway.
Whether app-a must agree before a node serves app-b's index over app-a's records
is a workflow question; see the open questions.

A door that grants a key a pair (a template and an index) rather than a template
alone reads the index a locator asks for with `indexAsked(locator)` (null when
it names none) and `parseIndexKey` for its parts, so it never parses the param
itself.

## Sealed records

The app that seals a record holds its key, so the app decides what leaves the
seal. A node never does. Sealed records are a minority. There are two ways to
find them, and an app may use both.

### On the device (no server index)

The client reads the region, decrypts, and matches with `matches(text, search)`
from [`text.ts`](text.ts), the same definition every node uses. The server
learns nothing new. The cost is a read of the whole region, which is fine for a
minority of records and grows with them. Postings written by the client under
blinded words (`indexing` with `blind`, [`postings.ts`](postings.ts)) are a
middle way: the node finds candidates without reading words.

### On the server (a plain companion output)

The app writes a second, plain output beside the sealed record, holding only the
words it chooses to let out. The app's declaration covers the companion, not the
sealed record:

```
mutable://app/accounts/ana/notes/9          ← sealed bytes
mutable://app/accounts/ana/notes-search/9   ← { "title": "Lawyer" }
```

```json
{
  "name": "app-a.sealed-notes",
  "version": 1,
  "covers": ["mutable://app/accounts/{account}/notes-search/{id}"],
  "text": ["/title"]
}
```

A search answers the companion's URI. The app reads the sealed record by the
same `{id}`.

The words in the companion are not sealed, so the companion reveals them:

- **to the store and the index**, in plaintext at rest;
- **to the operator** of each;
- **to whoever the door lets read or list the companion's region.** Keep it
  inside the same walls as the sealed record, and not under a root a client
  lists for other reasons.

It also reveals that a record exists, when it was written, and which records
share a word. It reveals nothing of the fields left out. Without a companion, a
sealed record is never found by a server search, and that is not the same as it
not being there.

## Lifecycle: a new version

A change to `covers`, `except`, `decode`, `text` or `time` is a new version,
written at a new URI. The old version is left in place.

1. The operator declares v2 on the running node: `await node.declare(v2)`. v2
   gets an index of its own (a table named from `app-a.notes@2`), filling, so v1
   keeps answering exactly as before. New writes reach both indexes from then
   on.
2. The operator fills v2 from what the store holds, a run at a time:
   `await node.fill("app-a.notes@2", (from) => backfillFts(records, { …, textOf: v2.textOf, timeOf: v2.timeOf, table: … }, { from, budget: 500 }))`,
   until a run answers `mark: null`. Then v2 is served.
3. Readers move to `x-search.index=app-a.notes@2` at their own pace. Old and new
   are served side by side, and each answers under its own contract.
4. The operator retires v1: `await node.retire("app-a.notes@1")`, then drops its
   table. A reader still asking for `@1` is then refused, and the refusal says
   it is retired and names `@2`. That reader is never quietly answered under v2.

Readers and writers never meet a mixed index: a version's index is either
filling (and refused) or complete. `declared.test.ts` runs this against scan,
FTS5 and, when `B3ND_ES_URL` is set, Elasticsearch.

## Declarations while running

A node that serves many tenants gets declarations when a person installs an app,
at run time and per org. Remounting a shared node per install does not work. So
`declaredSearch` answers a node with four more methods:

| method           | what it does                                                                                                                                                                                                                      |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `declare(d)`     | Checks `d` (`interpret`), refuses it if its key is declared here already or if the ledger holds another hash for it, builds its layer with `layer`, puts it on top, filling. Answers the `Interpreted`, for binding the backfill. |
| `fill(key, run)` | Runs one step of the fill: `run(from)` is the strategy's backfill, bound by the operator, from where the last step stopped. The mark it answers is kept; `null` serves the index.                                                 |
| `retire(key)`    | Takes the index out of the stack at once, filling or served. Resolves when nothing that began before is still reading or writing through it, so the operator may drop it then.                                                    |
| `indexes()`      | Every index the node knows, `{ key, state, hash, mark, records }`.                                                                                                                                                                |

`status()` shows the same to a reader: `details.indexes` (served),
`details.filling` (`{ key: { mark, records } }`) and `details.retired`.

### An index is filling, then serving, then retired

```
declare ──► filling ──fill…fill(mark: null)──► serving ──retire──► retired
               └───────────────retire──────────────────────────────►┘
```

- **Filling.** Writes reach the index from the moment `declare` resolves. What
  the store held before is brought in by `fill`, a step at a time; a follower
  can drive the steps too (below). Searches naming it are refused.
- **Serving.** The step whose run answers `mark: null` checks the content hash
  against the ledger, records it the first time the key is served, and serves
  the index.
- **Retired.** The index is out of the stack: the layer above it now stands on
  the layer below it, so writes skip it and searches naming it are refused. A
  retired key may be declared again (under the hash it was served with, if it
  ever was) and fills again from the head.

Declarations given at mount are served at once: the operator vouches their
indexes are filled. Their hashes are checked and recorded too.

### Adding them: an explicit method, not records the node follows

There were two ways in: a method on the node, or declaration records the node
follows under a prefix the operator names. The prototype takes the method:

- **It is the primitive.** Following a prefix is `followStore` with a target
  whose `receive` calls `declare` for each declaration record it is handed. That
  is composition, which belongs in the operator's code or an SDK, not in this
  package (no auto-wiring, no sugar). The other way round does not work: a node
  that only follows records cannot be told "declare this now" by an install flow
  that must wait for the answer.
- **An install has a caller who needs the answer.** `declare` is refused when
  the version was rewritten, when a decoder is missing, or when the key is
  declared already. An install flow can show that refusal to the person
  installing. A record followed from the store has already been written by the
  time the node reads it, and the node has no one to answer.
- **Retiring has no natural record.** A version is never rewritten and the old
  one is left in place, so a declaration record does not go away when the app
  stops using it. Retiring by deleting it would make a missing record mean "stop
  serving", and a store that lost a record would retire an index.
- **Followed records see only what observe sees.** A store here is observed only
  through the `SaveClient` its writers write through; a declaration written by
  another process is found only by a sweep.

Declarations stay data either way: the app writes the record, and the operator's
install flow reads it, `parseDeclaration`s it and calls `declare`.
`declared.test.ts` ("a ledger kept as records") does exactly that.

### While filling: refused, not answered with the state

A search naming a filling index is refused, always. There is no knob, because
only one behaviour is offered:

- **An unpaged answer has nowhere to carry a state.** A template search without
  `limit` answers a plain list of URIs, with no cursor slot. Flagging the state
  would change the answer's shape, and a search changes which rows come back,
  never their shape (`conformance.ts`).
- **A flag a reader can miss is a quiet partial answer.** The driver of this
  work is "never quietly partial". A refusal cannot be mistaken for an answer.
- **The reader has a way on.** The refusal names the indexes served, so a reader
  can ask under the previous version meanwhile, and says how far the fill
  stands; `status()` shows the same.

### A fill step holds back the writes it covers

While a fill step runs, a write to a URI the declaration covers waits for it,
and the step waits for writes already going before it reads the store. Writes to
other URIs do not wait. Without this, a step could read a record, a write could
change it and index the new text, and the step would then index the old text
over it: a stale index that no later step repairs. The conformance check under
concurrent writes (`declared.test.ts`) finds exactly that when the hold is taken
out. A write waits at most one step, so the operator sizes `budget` to the pause
it accepts (on FTS5, a run of 500 took at most 36 ms; see
[`OPERATING.md`](OPERATING.md#filling-an-index-for-records-already-held)).

### A version is never rewritten: the content hash

`declarationHash(d)` is `sha256:` and the hex SHA-256 of the declaration's
canonical JSON (keys sorted), after `parseDeclaration`. The order of keys and
the spacing of the record do not count; any change to what it says does.

The node records the hash in the `ledger` the first time it serves a key (at
mount, or when its fill completes), and from then on refuses a declaration with
that key and another hash, at mount or at `declare`:

```
app-a.notes@1 was first served as sha256:9f…; this declaration hashes sha256:41…. A version is never rewritten: declare app-a.notes@2
```

`ledger` is required: `{ recorded(key), record(key, hash) }`. Without it, a
restarted node, or a second node, would take a rewritten version as new. Over
the data layer it is one record per key under a prefix the operator owns; a
ledger shared by several nodes should refuse to overwrite a key. A version
declared and retired before it was ever served records nothing.

### After a restart

A node keeps its states in memory. On the way up the operator mounts the
declarations it knows were filled, and declares again the ones that were
filling. Those fill again from the head, not from the last mark: a write made
while the node was down may lie before the mark, and a fill from the head finds
it (the same reasoning as a follower's sweep, in [`follow.ts`](follow.ts)). A
fill over an index that is nearly in step writes little.

### Filling with a follower

A follower can drive the fill instead, since its sweep is a fill. Its `backfill`
runs the strategy's backfill inside `node.fill(key, …)` while the index is
filling, ignores the `from` the node hands it (the follower keeps its own mark),
and gives the backfill's `{ mark, records }` back to the follower. Once the node
answers `serving`, it calls the strategy's backfill directly. Start the follower
at the head (`mark: null`), so the first run answering `mark: null` ends a whole
sweep. The follower is then the only writer of the index, so the layer must not
index on its own `receive`. Changes the follower saw during the sweep are
drained after it, so the index serves with the follower's usual lag (`lag()`).
This wiring is not exported and not tested.

### Per tenant: not built

A declaration's `covers` are templates over every tenant
(`mutable://app/orgs/{org}/…`), so one index per version serves all of them, and
the door keeps each reader to its own literal scope. A second org installing the
same app version finds the key declared already and needs nothing more.

Serving a declaration only for the root that installed it would mean one index
per (key, root): a `root` beside the key in `declare`, `covers` narrowed to URIs
under that root, a search routed by its `literalScope` to the root that holds
it, and a table named from both. It is not built: routing would need a second
key everywhere a key goes (the refusal, the cursor slot, `status()`), and the
door already gives the isolation that matters. Build it if one org must be able
to hold an index another org's records never enter.

## What is not built

- **No exported adapter for nodes beside the store.** Elasticsearch is tested
  live through a test-local one; Neo4j is not tested as a layer (its spaces are
  tested in `neo4j.test.ts`).
- **Per-tenant indexes.** One index per declaration version serves every tenant;
  see [Per tenant: not built](#per-tenant-not-built).
- **A follower driving the fill** is described above and not tested as a layer.
- **States live in memory.** After a restart the operator mounts what was served
  and declares again what was filling; the node does not keep its states itself.
- **Postings.** `indexing` takes a `TextOf` and would take `declared.textOf`,
  but it is not shown as a layer.
