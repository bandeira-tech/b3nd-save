# Index declarations

Status: proposal on `feat/search-declare`. Prototype in
[`declaration.ts`](declaration.ts) (the interpreter) and
[`declared.ts`](declared.ts) (the node that serves declarations).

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
  the operator choose, instead of getting a function that always answers null;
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

`declaredSearch(records, { declarations, decoders, layer, unnamed })` serves
several declarations:

- **Served.** The param is stripped and the search goes to that declaration's
  own index. The cursor slot of the answer names the index again, so the next
  page is asked under the same contract.
- **Not served.** The search is refused with `SearchError` (`INVALID_URI`, a 400
  over b3nd-move), and the error names what the node does serve:
  `This node does not serve the index app-a.notes@2; it serves app-a.notes@1, app-b.notes@1`.
  A malformed `name@version` is refused the same way.
- **On a locator that is not a search.** The param is refused.
- **On a node that serves no declarations.** Every plain strategy (`searchable`,
  `ftsSearch`, `elasticsearchSearch`, `neo4jSearch`, `postingSearch`) refuses a
  search that names an index. Each reads text one way, its own `TextOf`, and
  must not answer under another contract's name. The check lives in
  `parseSearchLocator`, which they all share.

### A search with no `x-search.index`

The `unnamed` option says what a search with no index means. It is required,
because a node that picked an answer on its own would answer under a contract
the reader never chose.

| `unnamed`                 | a search with no index is                                                                                                                                                         |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"refuse"`                | Refused, and the refusal names the indexes served. This is the recommended setting.                                                                                               |
| `"pass"`                  | Sent untouched to the node behind. A store refuses it (`Unknown read param: search`); an older search node answers it under its own `TextOf`. Use this while moving readers over. |
| `{ as: "app-a.notes@1" }` | Answered under that declaration. The cursor slot carries `x-search.index=app-a.notes@1`, so the reader can see which contract answered.                                           |

## How one node serves several declarations

`layer(below, declared)` builds one search node per declaration, in front of the
node below it: the first in front of `records`, the next in front of that, and
so on.

- **Strategies fit unchanged.** Any strategy that stands in front of a node
  (`searchable`, `ftsSearch`) fits as it is, given `declared.textOf`.
- **Each declaration has its own index.** For FTS5 that is its own table; for
  Elasticsearch, its own index name. The operator names it from `declared.key`.
- **Writes.** A write reaches `records` once. Each index then indexes what its
  own declaration covers.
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
`covers`. Scan adds none.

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

1. The operator mounts both: `declarations: [v1, v2]`. v2 gets an index of its
   own (a table named from `app-a.notes@2`), so v1 keeps answering exactly as
   before.
2. The operator fills v2 from what the store holds:
   `backfillFts(records,
   { …, textOf: v2.textOf, table: … })`, a budget at a
   time. New writes reach both indexes meanwhile.
3. Readers move to `x-search.index=app-a.notes@2` at their own pace. Old and new
   are served side by side, and each answers under its own contract.
4. The operator retires v1 by unmounting it and dropping its table. A reader
   still asking for `@1` is then refused, and the refusal names `@2`. That
   reader is never quietly answered under v2.

Readers and writers never meet a mixed index: a version's index is either being
filled (a known window, the same as `backfillFts` today) or complete.
`declared.test.ts` runs this against FTS5.

## What is not built

- **No exported adapter for nodes beside the store.** Elasticsearch is tested
  live through a test-local one; Neo4j is not tested as a layer.
- **Declarations are taken at mount (a limit of this prototype, not of the
  contract).** A node that serves many tenants takes declarations as apps are
  installed, at run time. The shape that fits: a declaration added while running
  gets an index in a filling state until its backfill completes, and while
  filling a search naming it is refused, or answered with the filling state
  visible, never quietly partial. Not built.
- **Postings.** `indexing` takes a `TextOf` and would take `declared.textOf`,
  but it is not shown as a layer.
