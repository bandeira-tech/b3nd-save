/// <reference lib="deno.ns" />
/**
 * `interpret`: a declaration, as data, turned into a `TextOf` and a
 * `TimeOf`, with no code of the app's in the node beyond a registered
 * decoder.
 */

import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  declarationHash,
  type Decoder,
  type IndexDeclaration,
  interpret,
  parseDeclaration,
  parseIndexKey,
} from "./declaration.ts";
import { matches, SearchError } from "./text.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** app-a: a note is one free-text body, with its dates inside. */
const notes: IndexDeclaration = {
  name: "app-a.notes",
  version: 1,
  covers: ["mutable://app/accounts/{account}/notes/{id}"],
  text: ["/title", "/body"],
  time: ["/updatedAt"],
};

/**
 * app-b: an event is kept as bytes in app-b's own frame,
 * `title|place|date|start`, which only its decoder reads. A status leaf
 * and link leaves sit beside it, and a `.draft` sibling at its own level.
 */
const events: IndexDeclaration = {
  name: "app-b.events",
  version: 1,
  covers: ["mutable://app/accounts/{account}/events/{id}"],
  except: ["mutable://app/accounts/{account}/events/{id}.draft"],
  decode: "app-b/event@1",
  text: ["/title", "/place"],
  time: ["/date", "/start"],
};
const eventFrame: Decoder = (payload) => {
  if (!(payload instanceof Uint8Array)) throw new Error("not an event");
  const [title, place, date, start] = decoder.decode(payload).split("|");
  if (start === undefined) throw new Error("not an event");
  return { title, place, date, start };
};
const frame = (...fields: string[]) => encoder.encode(fields.join("|"));

const note = {
  id: "42",
  title: "Dentist",
  body: "on Tuesday, bring the forms",
  createdAt: "2026-12-01T09:00:00Z",
  updatedAt: "2026-12-02T10:30:00Z",
};
const NOTE = "mutable://app/accounts/ana/notes/42";

Deno.test("interpret: a note's text is what the declaration names", () => {
  const { textOf, timeOf, key } = interpret(notes, { decoders: {} });
  assertEquals(key, "app-a.notes@1");
  const text = textOf(NOTE, note)!;
  assert(matches(text, "dent tue"));
  // The id and the dates are not the note's text.
  assert(!matches(text, "42"));
  assert(!matches(text, "2026"));
  assertEquals(timeOf!(NOTE, note), Date.parse("2026-12-02T10:30:00Z"));
});

Deno.test("interpret: bytes are read as UTF-8 JSON when nothing decodes them", () => {
  const { textOf, timeOf } = interpret(notes, { decoders: {} });
  const bytes = encoder.encode(JSON.stringify(note));
  assert(matches(textOf(NOTE, bytes)!, "forms"));
  assertEquals(timeOf!(NOTE, bytes), Date.parse("2026-12-02T10:30:00Z"));
  // Bytes that are not JSON: no text, no time, no error.
  assertEquals(textOf(NOTE, new Uint8Array([0xff, 0x00])), null);
  assertEquals(timeOf!(NOTE, new Uint8Array([0xff, 0x00])), null);
});

Deno.test("interpret: a URI the declaration does not cover has no text", () => {
  const { textOf, covers } = interpret(notes, { decoders: {} });
  for (
    const uri of [
      "mutable://app/accounts/ana/notes/42/status",
      "mutable://app/accounts/ana/notes/",
      "mutable://app/accounts/ana/tasks/42",
    ]
  ) {
    assert(!covers(uri), uri);
    assertEquals(textOf(uri, note), null, uri);
  }
});

Deno.test("interpret: an event is read through the decoder its declaration names", () => {
  const { textOf, timeOf } = interpret(events, {
    decoders: { "app-b/event@1": eventFrame },
  });
  const uri = "mutable://app/accounts/ana/events/7";
  const bytes = frame("Standup", "Room 4", "2026-12-21", "09:15");
  assert(matches(textOf(uri, bytes)!, "stand room"));
  // Event time, as written, read as UTC.
  assertEquals(timeOf!(uri, bytes), Date.parse("2026-12-21T09:15:00Z"));
  // Damaged, or not one of app-b's: not findable, not an error.
  assertEquals(textOf(uri, encoder.encode("half|a")), null);
  assertEquals(timeOf!(uri, { title: "an object" }), null);
});

Deno.test("interpret: siblings of an event are not records", () => {
  const { covers, textOf } = interpret(events, {
    decoders: { "app-b/event@1": eventFrame },
  });
  const bytes = frame("Standup", "Room 4", "2026-12-21", "09:15");
  assert(covers("mutable://app/accounts/ana/events/7"));
  // Below the record: left out by the template's shape.
  for (
    const uri of [
      "mutable://app/accounts/ana/events/7/status",
      "mutable://app/accounts/ana/events/7/links/notes-42",
    ]
  ) {
    assert(!covers(uri), uri);
    assertEquals(textOf(uri, bytes), null);
  }
  // Beside it, at its own level: left out by `except`.
  assert(!covers("mutable://app/accounts/ana/events/7.draft"));
  assertEquals(
    textOf("mutable://app/accounts/ana/events/7.draft", bytes),
    null,
  );
});

Deno.test("interpret: scheme-less covers, and dotted siblings left out by except", () => {
  const declaration = parseDeclaration({
    name: "app-b.events",
    version: 1,
    covers: [
      "orgs/{org}/{account}/notes/{id}",
      "orgs/{org}/apps/app-b/events/{id}",
    ],
    except: ["orgs/{org}/apps/app-b/events/{id}.status"],
    text: ["/title"],
  });
  const { covers, textOf } = interpret(declaration, { decoders: {} });
  assert(covers("orgs/o1/ana/notes/1"));
  assert(covers("orgs/o1/apps/app-b/events/7"));
  assert(!covers("orgs/o1/apps/app-b/events/7.status"));
  assert(!covers("orgs/o1/apps/app-b/events/7/links/8"));
  assertEquals(
    textOf("orgs/o1/apps/app-b/events/7", { title: "Roof" }),
    "Roof",
  );
  assertEquals(
    textOf("orgs/o1/apps/app-b/events/7.status", { title: "done" }),
    null,
  );
  assertThrows(() =>
    parseDeclaration({
      name: "app-b.events",
      version: 1,
      covers: ["{org}/notes/{id}"],
      text: ["/title"],
    })
  );
});

Deno.test("interpret: a decoder the operator did not register is refused at mount", () => {
  assertThrows(
    () => interpret(events, { decoders: {} }),
    Error,
    "no decoder here is registered",
  );
  assertThrows(
    // deno-lint-ignore no-explicit-any
    () => interpret(notes, undefined as any),
    Error,
    "decoders is required",
  );
});

Deno.test("interpret: no time declared is no TimeOf, not one that answers null", () => {
  const { timeOf } = interpret(
    { name: "app-a.notes", version: 2, covers: notes.covers, text: ["/body"] },
    { decoders: {} },
  );
  assertEquals(timeOf, null);
});

Deno.test("interpret: what a pointer finds", () => {
  const d: IndexDeclaration = {
    name: "app-a.tasks",
    version: 1,
    covers: ["mutable://app/tasks/{id}"],
    text: ["/tags", "/a~1b", "/list/1", "/missing", "/n"],
    time: ["/at"],
  };
  const { textOf, timeOf } = interpret(d, { decoders: {} });
  const uri = "mutable://app/tasks/1";
  const text = textOf(uri, {
    tags: ["red", { k: "blue" }],
    "a/b": "slash",
    list: ["zero", "one"],
    n: 7,
    at: 1766000000000,
  })!;
  for (const word of ["red", "blue", "slash", "one", "7"]) {
    assert(matches(text, word), word);
  }
  assert(!matches(text, "zero"));
  assert(!matches(text, "k"));
  assertEquals(timeOf!(uri, { at: 1766000000000 }), 1766000000000);
  assertEquals(timeOf!(uri, { at: "2026-12-20" }), Date.parse("2026-12-20"));
  assertEquals(
    timeOf!(uri, { at: "2026-12-20T10:00+02:00" }),
    Date.parse("2026-12-20T08:00Z"),
  );
  assertEquals(timeOf!(uri, { at: "next tuesday" }), null);
  assertEquals(timeOf!(uri, { at: true }), null);
});

Deno.test("parseDeclaration: refuses what it does not know", () => {
  const bad: [unknown, string][] = [
    [{ ...notes, rank: "/x" }, "has no key rank"],
    [{ ...notes, name: "App A" }, "name is"],
    [{ ...notes, version: 0 }, "version is"],
    [{ ...notes, version: 1.5 }, "version is"],
    [{ ...notes, covers: [] }, "covers must be"],
    [{ ...notes, covers: ["{+any}"] }, "spell out scheme"],
    [{ ...notes, covers: ["mutable://app/{a}{b}"] }, "share a path segment"],
    [{ ...notes, text: [] }, "text is a list"],
    [{ ...notes, text: ["title"] }, "not a JSON pointer"],
    [{ ...notes, time: ["/a", "/b", "/c"] }, "time is one"],
    [{ ...notes, decode: "" }, "decode names"],
    [[notes], "is an object"],
  ];
  for (const [value, message] of bad) {
    assertThrows(() => parseDeclaration(value), Error, message);
  }
  // As the data layer hands it back: bytes of JSON.
  assertEquals(
    parseDeclaration(encoder.encode(JSON.stringify(notes))),
    notes,
  );
});

Deno.test("parseIndexKey: name@version, or a SearchError", () => {
  assertEquals(parseIndexKey("app-a.notes@12"), {
    name: "app-a.notes",
    version: 12,
  });
  for (
    const bad of ["app-a.notes", "app-a.notes@", "@1", "a@0", "a@01", "A@1"]
  ) {
    assertThrows(() => parseIndexKey(bad), SearchError, "name@version");
  }
});

Deno.test("declarationHash: the content, not the record's spelling", async () => {
  const hash = await declarationHash(notes);
  assert(/^sha256:[0-9a-f]{64}$/.test(hash), hash);
  // Keys in another order, and the record as bytes with other spacing.
  const reordered = Object.fromEntries(Object.entries(notes).reverse());
  assertEquals(await declarationHash(reordered), hash);
  assertEquals(
    await declarationHash(encoder.encode(JSON.stringify(notes, null, 2))),
    hash,
  );
  // Anything it says differently is another hash, an empty except too.
  for (
    const other of [
      { ...notes, text: [...notes.text].reverse() },
      { ...notes, except: [] },
      { ...notes, version: notes.version + 1 },
    ]
  ) {
    assert(await declarationHash(other) !== hash, JSON.stringify(other));
  }
});
