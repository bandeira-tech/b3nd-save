# Search as a locator

Status: work in progress on `feat/search`, built on the URI Template spike.
Nothing outside `src/search/` imports it and it is not exported yet.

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
Three are being built, all to the same check:

- **scan**: walk what the locator names inside the node that holds it, keep what
  matches. Nothing new is written. Only matches cross the wire, but every record
  in scope is still read where it is kept.
- **postings**: an index kept as outputs: for each word of a record, an output
  under an index root whose URI is the word and then the record's URI. A search
  seeks through the posting lists of its words together, over ordered keys,
  inside the range its template names, so it reads about as many keys as it
  finds. Works on any store that lists in order. Whoever can read a record's
  text writes its postings, so a client can index sealed records under blinded
  words the node cannot read.
- **engine**: the full-text index a backend already has (SQLite FTS5 on D1 and
  Durable Objects), used to find candidates, checked against `text.ts`.

`locator.ts` reads a search locator and composes its pages, so each of the three
answers searches and nothing else.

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
