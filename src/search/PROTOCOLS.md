# A protocol's text

A store keeps payloads it does not read, so it cannot say what a record says.
The protocol that wrote the record can. It says so with one function, a
`TextOf`, and every way of answering a search calls it: on `receive` to index a
record, and on a scan to check one.

```ts
type TextOf = (uri: string, payload: unknown) => string | null;
```

- Return the record's text: what a person would search it by.
- Return `""` or `null` for a leaf that is not a record a person looks for: a
  status sibling, a link, an aggregate that repeats its children's text and
  would match every search.
- Return `null` when the text cannot be read here (see
  [Sealed records](#sealed-and-encrypted-records)).

The words are folded and cut by `text.ts`, so a `TextOf` returns plain text: no
lowercasing, no accent stripping, no tokenizing.

## The default, and why to replace it

`jsonText` takes the strings and numbers of a JSON payload, keys left out. A
payload of bytes is read as UTF-8 JSON, then as UTF-8 text; bytes that are
neither have no text.

It is a default, not a recommendation. On a real app it also took ids and
timestamps, so a one-letter search found every note. Name the fields:

```ts
import type { TextOf } from "@bandeira-tech/b3nd-save/search";

/** A note's title and body; its id, dates and links are not its text. */
export const noteText: TextOf = (uri, payload) => {
  if (!uri.includes("/notes/")) return null;
  const note = payload as { title?: unknown; body?: unknown } | null;
  if (note === null || typeof note !== "object") return null;
  return [note.title, note.body]
    .filter((part): part is string => typeof part === "string")
    .join(" ");
};
```

The `TextOf` receives the payload as the node in front of the store sees it.
Behind a `SaveClient` whose mapper turns bytes into objects, that is the object;
over a node that receives raw bytes, it is the bytes.

## Binary payloads

A record encoded as bytes in a schema of its own (protobuf, CBOR, a custom
frame) has no text `jsonText` can find. Decode it with the protocol's own
decoder and return the fields:

```ts
import type { TextOf } from "@bandeira-tech/b3nd-save/search";

/** Stands in for the protocol's own decoder (protobuf, CBOR, …). */
interface Event {
  title: string;
  place: string;
  start: number;
}
declare function decodeEvent(bytes: Uint8Array): Event;

export const eventText: TextOf = (_uri, payload) => {
  if (!(payload instanceof Uint8Array)) return null;
  try {
    const event = decodeEvent(payload);
    return `${event.title} ${event.place}`;
  } catch {
    return null; // not one of ours, or damaged: not findable, not an error
  }
};
```

## Sealed and encrypted records

A `TextOf` runs where the index is written: on the node, for `ftsSearch` and
`searchable`. It cannot see inside a payload the node cannot decrypt, so it
returns `null`, and such a record is never found by a search on the server. That
is not the same as the record not being there; a listing still lists it.

Finding sealed records is the client's job, after it decrypts them: read the
region, decrypt, and match with `matches(text, search)` from `text.ts`, which is
the same definition every node uses. Postings offer a middle way: a client that
can read the text writes the postings itself through `indexing`, with `blind`
turning each head into a token the node cannot read. The node then finds
candidates without reading words, at the price [`postings.ts`](postings.ts)
spells out (the node still sees which records share a token, and every URI).

## Where it lives

In the producer's library, beside the codec that writes the payload: whoever
defines what a record is defines what its text is. Apps that read the same
records import the same `TextOf`, so a record is found the same way whichever
app asks, and an app that only reads needs no indexing code of its own. The
operator who mounts the search node takes the `TextOf` from that library.

Changing a `TextOf` changes what is indexed. Records indexed under the old one
keep their old words until they are written again. For FTS5, run `backfillFts`
over the scope once (see [`OPERATING.md`](OPERATING.md)); it rewrites every
record whose words changed.

## A protocol's time

`x-order=recent` orders matches latest first by a time that, like the text, only
the protocol knows. A store keeps no time this package reads: records carry no
written-at time in general, and the time a person means is rarely the time the
bytes landed. So a node orders by time only when it is given a `TimeOf`, beside
the `TextOf`, with no default:

```ts
type TimeOf = (uri: string, payload: unknown) => number | null;
```

- Return a finite number, larger meaning later, in the protocol's own unit.
- Return `null` for a record with no time: it is still found, after every record
  that has one, by URI.
- A note returns its `updatedAt`:

```ts
import type { TimeOf } from "@bandeira-tech/b3nd-save/search";

const decoder = new TextDecoder();
export const noteTime: TimeOf = (_uri, payload) => {
  const note = JSON.parse(decoder.decode(payload as Uint8Array));
  return typeof note.updatedAt === "number" ? note.updatedAt : null;
};
```

An event's time is its own date and start, which is when it happens, not when it
was written. Latest first is seldom the order events want; nearest to now, in
both directions, is. That order is not built. It would come as another `x-order`
whose key is the distance from a moment the locator carries (see
[`README.md`](README.md#another-order-later)), with the same `TimeOf`.

Do not fall back on a written-at time. If a store does keep one and a protocol
wants it, the caller passes a `TimeOf` that reads it, explicitly.

A search node that keeps an index (Elasticsearch, Neo4j, FTS5) stores the time
it got from `TimeOf` when the record was written, as it stores the words.
Records indexed under another `TimeOf` keep the time they had until they are
written again or backfilled. On Elasticsearch and Neo4j, so do records indexed
before the node had one: they are answered as records with no time. An FTS5
index made without times refuses `x-order=recent` instead, until it is made
again and filled (see [`OPERATING.md`](OPERATING.md#latest-first)).

## A search's answer, or its refusal

A `read` answers one slot per locator. b3nd-core leaves what a slot holds to the
client's convention: transport and programmer errors throw, and "anything else …
is encoded in the payload" (`ProtocolRead`). This is the convention of a search
slot, and a protocol's reader should hold to it.

A search slot holds one of two things:

- **its answer**, always an array: the URIs or rows found, ending in the cursor
  slot `[<locator with cursor=…>, { next }]` when the search is paged;
- **a refusal**, never an array:

  ```ts
  { refused: { code, message, waitingOn? } }
  ```

`isSearchRefusal(payload)` tells them apart (exported from
`@bandeira-tech/b3nd-save/search`, with the `SearchRefusal` type, the
`searchRefusal(code, message, waitingOn?)` constructor, and `EngineRefusalCode`,
the codes a node refuses with). Ask it of a search locator's slot only: a plain
read's slot holds a record, and a record may look like anything.

| `code`     | what happened                                                                                                                                                 | `waitingOn`                                                       | a reader                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------- |
| `deadline` | the node's `deadlineMs` passed before this search was answered                                                                                                | what it was waiting on (`Neo4j`, `FTS5`, the store)               | shows the others' answers; may ask again                   |
| `engine`   | the search engine failed: an error, a refused request, a layer that threw, a fill that failed                                                                 | the engine (`Elasticsearch (index notes)`), or `the index's fill` | shows the others' answers; may ask again later             |
| `store`    | the node that holds the rows (for postings and scans, the index too) failed                                                                                   | `the store`, or `the node behind`                                 | shows the others' answers; may ask for URIs only meanwhile |
| `unserved` | the index the search names (`x-search.index`) is not served here: never, or retired                                                                           | absent                                                            | asks under one the message says is served                  |
| `filling`  | the index the search is answered from is filling (the one it names; a Durable Object node's own, while its follower sweeps); it is never answered part-filled | absent                                                            | asks the version served meanwhile, or again later          |

| `spent` | **provisional, and a door's only**
([below](#spent-provisional-and-a-doors-only)): the asker's search allowance is
used up; no search node emits it | when the allowance resets | shows the others'
answers; asks again after `waitingOn` |

`message` is for people: what happened, and, for `unserved` and `filling`, what
the node does serve and how far the fill stands. Switch on `code`, never on
`message`.

### Never a wall

Every code describes the state of the service (the node's; for `spent`, the
door's toward this asker), never the asker's rights. No refusal means "you may
not": there is no `forbidden` code, and a door must not invent one. A door in
front of a search node keeps the reader inside their walls by answering a
locator outside them as nothing (an empty answer), so a miss and a wall read the
same and a refusal never tells a reader that something they may not see exists.
Authorization stays at the door; a refusal slot is only ever the node saying
what state it is in.

### What reaches a browser

`waitingOn` and `message` name internal things: an engine, an index, the store
behind. An operator's edge may strip or rename them before an answer leaves for
a browser (`waitingOn: "search"`, a generic message). `code` stays as it is: it
is the stable part a reader switches on.

### `spent`: provisional, and a door's only

> **Provisional.** The code below is here so that a door has something honest to
> answer with today. The owner of this convention has not yet confirmed that it
> exists, or that `spent` is its name. Until that is settled, treat both as
> subject to change, and do not build on the name beyond one switch arm.

A door that charges an asker for searches (see [`cost.ts`](cost.ts)) reaches a
point where the asker's allowance is used up. What it puts in the search's slot
then must not be a quiet partial answer. Reading fewer places than asked, or
answering an empty page, both tell the reader "nothing matched" where the truth
is "I did not look", and this package refuses that everywhere else. So the door
answers the slot with a refusal:

```ts
searchRefusal(
  "spent",
  "This key's search allowance for the hour is used up",
  "2026-12-21T06:00:00Z", // waitingOn: when the allowance resets
);
// { refused: { code: "spent", message, waitingOn } }
```

- **Only a door emits it.** No search node here ever answers `spent`: a node
  does not know who asks, or what they may spend. `EngineRefusalCode` is every
  code but this one, and it is the type the nodes refuse with. `isSearchRefusal`
  recognises it, so a reader tells it from an answer as it does any other
  refusal.
- **`waitingOn` is when the allowance resets**, as the door words it (an
  instant, "the next hour"). For the other codes `waitingOn` names what the node
  waited on; here it names what the asker waits on.
- **A reader** shows the other slots' answers, and asks again after `waitingOn`.
  Asking sooner is answered the same.

It is not a wall, and must not become one. Like `deadline` and `unserved`, it
states the condition of the service toward this asker now: what the door will
do, not what the asker may see. It says nothing about whether records exist
behind a locator. A door must never use it to say "you may not", and must not
let it show where the walls are either: once the allowance is spent, every
search of the read is answered `spent` alike, those outside the asker's walls
included. Were only the locators inside the walls refused, and the others
answered as nothing ([Never a wall](#never-a-wall)), the difference would tell
the asker which is which.

Of [what reaches a browser](#what-reaches-a-browser): the `code` stays as it is,
and `waitingOn` here names nothing internal, so an edge may pass it on.

### What throws instead

A refusal is what a well-formed search meets at this node now, and it may not
hold for another locator of the same read, or for the same locator later. A
locator the node could never answer as it is configured is not refused in its
slot: it throws, and the whole read with it, before anything is asked. b3nd-core
calls those programmer errors.

- The caller's grammar, `SearchError` (`code: "INVALID_URI"`, a 4xx): no words,
  more than eight, an unknown or undeclared `x-order`, a malformed
  `name@version`, `x-search.index` twice or on a locator that is not a search, a
  search that names no index where the node refuses those
  (`unnamed:
  "refuse"`), a search naming an index on a node that serves no
  declarations, a search outside an FTS5 index's `scope`, rows asked of a node
  with no store, a plain locator sent to a node that answers searches only.
- The operator's mistakes: an index of another layout, a database that does not
  compare by code point, a node behind that lists out of order under
  `ordered: true`.
- A plain locator's failure. A refusal is a search slot's convention; a plain
  read that fails throws, as it would alone.

The line between the two: index states (`unserved`, `filling`) are refusals
because they change while the node runs (an app installed, a version retired),
and an omnibar's read holds one search per app: one app's index not being served
must not take the others' answers with it. A grammar error is the caller's to
fix, and answering the rest of a read whose caller is wrong helps no one.

### Over the wire

A refusal is a JSON object, so b3nd-move's HTTP binding carries it like any
payload that is not bytes (the outputs frame's JSON slot): one `200`, each slot
its own payload. Checked against b3nd-move 0.21.0: a read of four locators, one
on a stalled Elasticsearch, one on an index not served, one answered and one
plain, came back as one `200` in 216 ms (deadline 200 ms), two refusals, a page
and the record's bytes.

### Behind a rig

b3nd-core's `Rig.read` sends each route its locators and waits for all of them
(`Promise.all`): a route whose node throws (it is down, its transport failed)
rejects the whole read, refusals or not. Search nodes no longer throw for an
engine, a store or a deadline, so this is left for a node that cannot be reached
at all. Until the rig settles each route apart, put search nodes where a failed
route is one you can afford to lose whole, or read them without a rig.

## Testing it

`searchConformance` checks a search node against the definition in `text.ts`: it
writes a random corpus, rewrites and deletes part of it, and asks random
searches over random templates and pages. It brings its own `TextOf` (JSON text,
with sealed records under `-sealed` ids), and passes it to the factory you give
it, so it tests the node, not your `TextOf`:

```ts
import { assert } from "@std/assert";
import { MemoryStore } from "@bandeira-tech/b3nd-save/memory";
import { mapToBytes, SaveClient } from "@bandeira-tech/b3nd-save/clients";
import { BYTES_ENTITY } from "@bandeira-tech/b3nd-save/entity";
import { searchable, searchConformance } from "@bandeira-tech/b3nd-save/search";

const encoder = new TextEncoder();

Deno.test("my search node holds to the search contract", async () => {
  for (const seed of [1, 2, 3]) {
    const { found } = await searchConformance(async (textOf) => {
      const store = new MemoryStore();
      await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
      const node = searchable(
        new SaveClient(mapToBytes, BYTES_ENTITY, store),
        { textOf, page: 256 },
      );
      return {
        write: async (outputs) => {
          const results = await node.receive(
            outputs.map(([uri, payload]) => [
              uri,
              payload === null ? null : encoder.encode(JSON.stringify(payload)),
            ]),
          );
          if (!results.every((r) => r.accepted)) throw new Error("refused");
        },
        read: (locators) => node.read(locators),
      };
      // A scan answers x-order=relevance; it must say so, since an order a
      // subject does not declare must be refused.
    }, { seed, globs: true, deletes: true, orders: ["relevance"] });
    assert(found > 0);
  }
});
```

A failure throws `search conformance (seed N): …`; run that seed again to replay
it.

The factory is also handed a `TimeOf` (the corpus's records then carry a time,
`at`, that is not their text). A node that answers `x-order=recent` takes it and
says so in `orders: ["relevance", "recent"]`; the check then asks ranked
searches too, writes between their pages, and checks the rows of each paging
(see [`README.md`](README.md#pages-under-writes)).

To test the `TextOf` itself, check it against `matches` on records of your
protocol:

```ts
import { assert } from "@std/assert";
import { matches } from "@bandeira-tech/b3nd-save/search";
import { noteText } from "./note-text.ts";

Deno.test("a note is found by its title, not its id", () => {
  const uri = "mutable://app/accounts/ana/notes/42";
  const note = { id: "42", title: "Dentist on Tuesday", body: "" };
  assert(matches(noteText(uri, note) ?? "", "dent tue"));
  assert(!matches(noteText(uri, note) ?? "", "42"));
});
```
