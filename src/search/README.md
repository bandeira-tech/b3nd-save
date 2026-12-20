# Search as a locator

Status: proposal on `feat/search`, built on the URI Template spike. Exported as
`@bandeira-tech/b3nd-save/search` on this branch only; nothing is released.

## The ask

Finding records by what they say should be one read, carried in the address:

```
mutable://app/orgs/acme/{account}/notes/{id}?search=dent%20tue&limit=20
```

The part before `?` names the records, as a template with holes left in it or as
a glob listing (`…/**?fn=find`). `search` keeps the ones whose text matches.
`limit` and `cursor` page through them in ascending code-point order of URI,
each page ending in the cursor slot every listing here already ends in when it
is paged: `[<this locator with cursor=…>, { next }]`.

What travels is the matches, not the region.

## What a match is (`text.ts`)

A record matches when every word of the search starts some word of the record's
text. Words are runs of letters and digits, compared without case, accents or
compatibility forms (`José` is found by `jose`, `ﬁle` by `file`). A search with
no words is refused, not answered with everything. So is one of more than eight
words.

This is the one definition. Every way of answering below must give exactly the
records it gives, which `conformance.ts` checks: a random corpus, written then
partly rewritten, searched under random templates with random pages.

## Who knows a record's text

The protocol, never the store. A store keeps payloads it does not read. A
protocol says what a record's text is with a `TextOf`
(`(uri, payload) => string | null`); `jsonText`, the default, takes the strings
and numbers of a JSON payload. `null` means a search cannot reach the record (a
sealed payload): such a record is never found, which is not the same as it not
being there.

## Who answers

`search` is not a read param of `src/url.ts`, on purpose. A store that does not
search refuses the locator (`Unknown read param: search`) rather than ignoring
the param and answering the whole listing. A search is answered only by a node
that was put there to answer it, in front of the node that keeps the records.
Each of these answers searches and nothing else, all held to the same check
(`conformance.ts`):

- **scan** (`searchable`, `scan.ts`): walk what the locator names inside the
  node that holds it and keep what matches. Nothing new is written. Only matches
  cross the wire, but every record in scope is still read where it is kept,
  unless the word is dense and a `limit` stops the walk early. Behind a node
  that lists in code-point order (`ordered: true`) the walk starts at the cursor
  and stops at `limit + 1` matches.
- **engine** (`ftsSearch`, `fts5.ts`): an SQLite FTS5 index beside the store, in
  the same database (D1, Durable Objects, any SQLite with FTS5). It holds words
  already folded by `text.ts`, so the engine and the contract agree, and every
  candidate is checked against `text.ts` before it is answered. Each record also
  carries a token per `/`-ended prefix of its URI, and a search asks for its own
  prefix's token, so a node shared by many members reads only the asking
  member's matches. `scope` names what is indexed, as prefixes or templates with
  whole-segment holes; a search wider than one scope entry is refused.
  `backfillFts` fills an index from what the node already holds, a budget at a
  time. An index made by another layout is refused, not searched.
- **postings** (`indexing` + `postingSearch`, `postings.ts`,
  `posting-search.ts`): an index kept as plain outputs under a root of its own,
  read by seeking through posting lists over ordered keys. It runs on any store
  that lists in order, and a client that alone can read a record's text can
  write its postings under blinded words. Its reads are the cheapest of the
  three. Its writes depend on the layout: with whole-word lists and the leaf
  only (`heads: []`, `words: true`) a six-word note writes about 7 outputs and
  rare, no-match and mistyped searches still read 0 to 7 rows; with word heads
  `[1, 2, 3]` too, short prefixes get cheap and a save writes about 22 outputs.
  Each output is a store row, and the SQLite store keeps a second index on `uri`
  that triples what a row costs to write (dropped for new tables on
  `perf/sqlite-one-index`).

## Measured

On a fixture shaped like a production node: 16,302 records in one SQLite Durable
Object (run locally), many members, one of them holding 2,000 notes and 3,000
other records. Today, without search, every query reads both regions whole:
8,305 rows and about 3.8 MB of URIs and payloads, whatever was asked. On the
wire that was 31.4 MB: a listing's rows travel as one JSON slot, so each
payload's bytes went out as `{"0":123,…}` (b3nd-move
`fix/listing-bytes-over-http` carries them as bytes for a client that asks).
Rows read per search over that member's two regions, `limit=20`:

| search                                   | scan  | engine | postings |
| ---------------------------------------- | ----- | ------ | -------- |
| no match                                 | 5,301 | 0      | 2        |
| rare (4 matches)                         | 5,301 | 12     | 21       |
| dense for her (800 matches)              | 3,363 | 124    | 75       |
| rare for her, dense for other members    | 5,301 | 0      | 1        |
| index rows written per new record        | 0     | 3      | ≈ 60     |
| database size (11.2 MB without an index) | —     | 16.4   | 349.5    |

Every answer in every column was exact. Wire bytes with `limit=20` were about 12
KB or less in all three. For a node on SQLite with FTS5, the engine is the one
to use; scan is the floor any node can offer.

## Doors

A search answers inside its locator's literal prefix and nowhere else:
`literalScope(locator)` is that prefix (the text before the first hole or
wildcard; the query string never widens it). A door judges a search the way it
should judge any read, by asking whether that prefix lies under a root it
admits. A hole in the owner's place (`orgs/o/{account}/notes/{id}`) leaves the
org as the prefix, which a door that admits only her root refuses. A door that
reads the owner out of the third segment would have to guess what `{account}`
is; a door that reads the literal prefix does not.

A paged search's cursor is the URI of the last row it returned, inside the same
prefix, so a door that checks cursors as URIs under the root admits it.

## Where an index lives

Not under any root a client lists. Every listing of such a root (a region's
pages, its count, an export) would list the index too. That is wider than the
scope being indexed: an app whose screen lists `apps/agenda/` must not keep the
index of `apps/agenda/bookings/` under `apps/agenda/.search/`. Postings go under
a root of their own inside the same walls (`<org>/.search/agenda/bookings`,
`<account>/.search/notes`), and a node that writes them refuses a configuration
that puts them inside a scope it indexes; staying out of the other listed
regions is the protocol's to choose.

## What a protocol's text is

`jsonText` is a default, not a recommendation. Measured on a real app it also
takes ids and timestamps, so a one-letter search found every note. An app says
what its records' text is, and returns `""` or `null` for the leaves that are
not records (a status sibling, a link, an aggregate that repeats its children's
text and would match every search).
