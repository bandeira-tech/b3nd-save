import { assertEquals, assertThrows } from "@std/assert";
import {
  answerPage,
  compareUris,
  isSearch,
  literalScope,
  parseSearchLocator,
} from "./locator.ts";
import { SearchError } from "./text.ts";

Deno.test("isSearch - only a locator with ?search= is one", () => {
  assertEquals(isSearch("mutable://a/{id}?search=x"), true);
  assertEquals(isSearch("mutable://a/**?fn=find&search="), true);
  assertEquals(isSearch("mutable://a/{id}"), false);
  assertEquals(isSearch("mutable://a/search=x"), false);
});

Deno.test("parseSearchLocator - a template", () => {
  const s = parseSearchLocator(
    "mutable://app/orgs/acme/{account}/notes/{id}?search=Dent%20TUE&limit=2&cursor=mutable://app/orgs/acme/u1/notes/3",
  );
  assertEquals(s.search.terms, ["dent", "tue"]);
  assertEquals(s.limit, 2);
  assertEquals(s.cursor, "mutable://app/orgs/acme/u1/notes/3");
  assertEquals(s.rows, "uris");
  assertEquals(s.listing, "mutable://app/orgs/acme/{account}/notes/{id}");
  assertEquals(s.lower, "mutable://app/orgs/acme/");
  assertEquals(s.upper, "mutable://app/orgs/acme0");
  assertEquals(s.inScope("mutable://app/orgs/acme/u1/notes/7"), true);
  assertEquals(s.inScope("mutable://app/orgs/acme/u1/notes/7/x"), false);
  assertEquals(s.inScope("mutable://app/orgs/beta/u1/notes/7"), false);
});

Deno.test("parseSearchLocator - a glob listing", () => {
  const deep = parseSearchLocator(
    "mutable://app/orgs/acme/**?fn=find&format=uris&search=x",
  );
  assertEquals(deep.rows, "uris");
  assertEquals(deep.listing, "mutable://app/orgs/acme/**?fn=find");
  assertEquals(deep.inScope("mutable://app/orgs/acme/u1/notes/7"), true);
  assertEquals(deep.inScope("mutable://app/orgs/acme/"), false);
  assertEquals(deep.inScope("mutable://app/orgs/acmex/1"), false);
  const shallow = parseSearchLocator(
    "mutable://app/orgs/acme/*?fn=ls&search=x",
  );
  assertEquals(shallow.rows, "records");
  assertEquals(shallow.inScope("mutable://app/orgs/acme/u1"), true);
  assertEquals(shallow.inScope("mutable://app/orgs/acme/u1/notes"), false);
});

Deno.test("parseSearchLocator - what a search refuses", () => {
  for (
    const bad of [
      "mutable://a/{id}?search=",
      "mutable://a/{id}?search=a&search=b",
      "mutable://a/{id}?search=a&limit=0",
      "mutable://a/{id}?search=a&limit=x",
      "mutable://a/{id}?search=a&sortBy=uri",
      "mutable://a/{id}?search=a&page=2",
      "mutable://a/{id}?search=a&fn=count",
      "mutable://a/{id}?search=a&format=full",
      "mutable://a/**?fn=count&search=a",
    ]
  ) {
    assertThrows(() => parseSearchLocator(bad), Error, undefined, bad);
  }
  assertThrows(() => parseSearchLocator("mutable://a/{id}"), SearchError);
});

Deno.test("answerPage - rows, then the cursor slot", () => {
  const s = parseSearchLocator("mutable://a/{id}?search=x&limit=2");
  assertEquals(
    answerPage(s, ["mutable://a/1", "mutable://a/2", "mutable://a/3"], false),
    [
      "mutable://a/1",
      "mutable://a/2",
      ["mutable://a/{id}?search=x&limit=2&cursor=mutable%3A%2F%2Fa%2F2", {
        next: "mutable://a/2",
      }],
    ],
  );
  assertEquals(answerPage(s, ["mutable://a/1"], false), [
    "mutable://a/1",
    ["mutable://a/{id}?search=x&limit=2&cursor=mutable%3A%2F%2Fa%2F1", {
      next: null,
    }],
  ]);
  assertEquals(answerPage(s, [], false), [
    ["mutable://a/{id}?search=x&limit=2", { next: null }],
  ]);
  const again = parseSearchLocator(
    "mutable://a/{id}?search=x&limit=2&cursor=mutable%3A%2F%2Fa%2F2",
  );
  assertEquals(again.cursor, "mutable://a/2");
  const all = parseSearchLocator("mutable://a/{id}?search=x");
  assertEquals(answerPage(all, ["mutable://a/1"], true), ["mutable://a/1"]);
});

Deno.test("compareUris - code-point order", () => {
  assertEquals(compareUris("a", "b") < 0, true);
  assertEquals(compareUris("a", "a"), 0);
  assertEquals(compareUris("a", "ab") < 0, true);
  // U+FFFF sorts below U+10000 by code point, above it in UTF-16.
  assertEquals(compareUris("￿", "\u{10000}") < 0, true);
  assertEquals("￿" < "\u{10000}", false);
});

Deno.test("literalScope - what a door judges a locator by", () => {
  assertEquals(
    literalScope("mutable://a/orgs/o/u1/notes/7"),
    "mutable://a/orgs/o/u1/notes/7",
  );
  assertEquals(
    literalScope("mutable://a/orgs/o/u1/notes/{id}?search=x&limit=2"),
    "mutable://a/orgs/o/u1/notes/",
  );
  // A hole in the owner's place leaves the org as the scope, which a door
  // that admits only her root refuses.
  assertEquals(
    literalScope("mutable://a/orgs/o/{account}/notes/{id}?search=x"),
    "mutable://a/orgs/o/",
  );
  assertEquals(
    literalScope("mutable://a/orgs/o/u{n}/notes/{id}"),
    "mutable://a/orgs/o/u",
  );
  assertEquals(
    literalScope("mutable://a/orgs/o/u1/**?fn=find&search=x"),
    "mutable://a/orgs/o/u1/",
  );
  assertEquals(
    literalScope("mutable://a/orgs/o/u*/notes?fn=ls"),
    "mutable://a/orgs/o/",
  );
  // A cursor in the query does not move the scope.
  assertEquals(
    literalScope("mutable://a/o/u1/{id}?cursor=mutable://a/o/u2/9"),
    "mutable://a/o/u1/",
  );
});

Deno.test("parseSearchLocator - x-order and x-after", () => {
  const none = parseSearchLocator("mutable://a/{id}?search=x");
  assertEquals(none.order, null);
  const first = parseSearchLocator(
    "mutable://a/{id}?search=x&x-order=relevance&limit=2",
  );
  assertEquals(first.order, "relevance");
  assertEquals(first.listing, "mutable://a/{id}");
  const next = parseSearchLocator(
    "mutable://a/{id}?search=x&x-order=recent&limit=2&cursor=mutable://a/7&x-after=1.5e%2B21",
  );
  assertEquals(next.after, 1.5e21);
  assertEquals(next.cursor, "mutable://a/7");
  const untimed = parseSearchLocator(
    "mutable://a/**?fn=find&search=x&x-order=recent&cursor=mutable://a/7&x-after=none",
  );
  assertEquals(untimed.after, null);
  // The order is not passed on to the node that lists.
  assertEquals(untimed.listing, "mutable://a/**?fn=find");
  for (
    const bad of [
      // An order no search knows: refused, never read as URI order.
      "mutable://a/{id}?search=x&x-order=nearest",
      "mutable://a/{id}?search=x&x-order=uri",
      "mutable://a/{id}?search=x&x-order=relevance&x-order=recent",
      // A cursor in a ranked order needs its key, and a key its order.
      "mutable://a/{id}?search=x&x-order=relevance&cursor=mutable://a/1",
      "mutable://a/{id}?search=x&cursor=mutable://a/1&x-after=3",
      "mutable://a/{id}?search=x&x-order=relevance&x-after=3",
      "mutable://a/{id}?search=x&x-order=relevance&cursor=mutable://a/1&x-after=none",
      "mutable://a/{id}?search=x&x-order=recent&cursor=mutable://a/1&x-after=",
      "mutable://a/{id}?search=x&x-order=recent&cursor=mutable://a/1&x-after=Infinity",
    ]
  ) {
    assertThrows(() => parseSearchLocator(bad), SearchError, undefined, bad);
  }
});

Deno.test("answerPage - a ranked page's cursor carries the key of its last row", () => {
  const s = parseSearchLocator(
    "mutable://a/{id}?search=x&x-order=recent&limit=2",
  );
  const [, , slot] = answerPage(
    s,
    ["mutable://a/2", "mutable://a/1", "mutable://a/3"],
    false,
    [9, null, null],
  ) as [string, string, [string, { next: string | null }]];
  assertEquals(
    slot[0],
    "mutable://a/{id}?search=x&x-order=recent&limit=2&cursor=mutable%3A%2F%2Fa%2F1&x-after=none",
  );
  assertEquals(slot[1].next, "mutable://a/1");
  assertThrows(() => answerPage(s, ["mutable://a/2"], false), Error);
});
