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
        { textOf },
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
    }, { seed, globs: true, deletes: true });
    assert(found > 0);
  }
});
```

A failure throws `search conformance (seed N): …`; run that seed again to replay
it.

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
