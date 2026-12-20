import { assertEquals, assertThrows } from "@std/assert";
import {
  answerPage,
  compareUris,
  isSearch,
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
