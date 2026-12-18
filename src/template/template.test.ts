/// <reference lib="deno.ns" />
/**
 * RFC 6570 expansion against the RFC's own examples, then the part this
 * module adds: a template with values left out, read as a query.
 */

import { assertEquals, assertThrows } from "@std/assert";
import {
  expand,
  matcher,
  parseTemplate,
  plan,
  TemplateError,
  toGlobLocator,
  upperBound,
} from "./template.ts";

// The variables of RFC 6570 section 1.2.
const RFC = {
  var: "value",
  hello: "Hello World!",
  empty: "",
  path: "/foo/bar",
  x: "1024",
  y: "768",
};

Deno.test("expand: RFC 6570 section 1.2, Level 1", () => {
  assertEquals(expand("{var}", RFC), "value");
  assertEquals(expand("{hello}", RFC), "Hello%20World%21");
});

Deno.test("expand: RFC 6570 section 1.2, Level 2", () => {
  assertEquals(expand("{+var}", RFC), "value");
  assertEquals(expand("{+hello}", RFC), "Hello%20World!");
  assertEquals(expand("{+path}/here", RFC), "/foo/bar/here");
  assertEquals(expand("here?ref={+path}", RFC), "here?ref=/foo/bar");
  assertEquals(expand("X{#var}", RFC), "X#value");
  assertEquals(expand("X{#hello}", RFC), "X#Hello%20World!");
});

Deno.test("expand: RFC 6570 section 1.2, Level 3", () => {
  const cases: [string, string][] = [
    ["map?{x,y}", "map?1024,768"],
    ["{x,hello,y}", "1024,Hello%20World%21,768"],
    ["{+x,hello,y}", "1024,Hello%20World!,768"],
    ["{+path,x}/here", "/foo/bar,1024/here"],
    ["{#x,hello,y}", "#1024,Hello%20World!,768"],
    ["{#path,x}/here", "#/foo/bar,1024/here"],
    ["X{.var}", "X.value"],
    ["X{.x,y}", "X.1024.768"],
    ["{/var}", "/value"],
    ["{/var,x}/here", "/value/1024/here"],
    ["{;x,y}", ";x=1024;y=768"],
    ["{;x,y,empty}", ";x=1024;y=768;empty"],
    ["{?x,y}", "?x=1024&y=768"],
    ["{?x,y,empty}", "?x=1024&y=768&empty="],
    ["?fixed=yes{&x}", "?fixed=yes&x=1024"],
    ["{&x,y,empty}", "&x=1024&y=768&empty="],
  ];
  for (const [template, expected] of cases) {
    assertEquals(expand(template, RFC), expected, template);
  }
});

Deno.test("expand: a variable with no value contributes nothing", () => {
  assertEquals(expand("a{/b}/c{?d,e}", { e: 1 }), "a/c?e=1");
  assertEquals(expand("{undef}", {}), "");
});

Deno.test("expand: non-ASCII text and existing percent-escapes", () => {
  assertEquals(expand("{v}", { v: "ü/%" }), "%C3%BC%2F%25");
  // Reserved expansion leaves a percent-escape that is already there.
  assertEquals(expand("{+v}", { v: "a%20b c" }), "a%20b%20c");
  assertEquals(expand("{+v}", { v: "100%" }), "100%25");
});

Deno.test("parse: what RFC 6570 forbids, and what this profile leaves out", () => {
  const refused = [
    "a{b", // never closed
    "a}b", // closed, never opened
    "a{}b", // empty
    "a b", // a space in literal text
    "50%off", // a bare percent
    "{=x}", // an operator the RFC reserves
    "{x:3}", // Level 4 prefix modifier
    "{x*}", // Level 4 explode modifier
    "{a b}", // not a variable name
  ];
  for (const template of refused) {
    assertThrows(
      () => parseTemplate(template),
      TemplateError,
      undefined,
      template,
    );
  }
  assertThrows(
    () => expand("{x}", { x: [1, 2] as unknown as string }),
    TemplateError,
  );
  // The code is the one b3nd uses for a locator a node rejects.
  try {
    parseTemplate("{x*}");
  } catch (e) {
    assertEquals((e as TemplateError).code, "INVALID_URI");
  }
});

const NOTES = "mutable://app/users/{user}/notes/{id}";

Deno.test("plan: the values given are expanded, the rest are holes", () => {
  const p = plan(NOTES, { user: "alice" });
  assertEquals(p.prefix, "mutable://app/users/alice/notes/");
  assertEquals(p.upper, "mutable://app/users/alice/notes0");
  assertEquals(p.tail, [{ kind: "hole", name: "id", many: false }]);
  assertEquals(p.names, ["id"]);
  assertEquals(p.regex, "^mutable://app/users/alice/notes/([^/]+)$");
  assertEquals(p.query, "");
});

Deno.test("plan: every value given is one URI, with nothing to range over", () => {
  const p = plan(NOTES, { user: "alice", id: 7 });
  assertEquals(p.prefix, "mutable://app/users/alice/notes/7");
  assertEquals(p.tail, []);
  assertEquals(p.prefix, expand(NOTES, { user: "alice", id: 7 }));
});

Deno.test("plan: no value given ranges over both", () => {
  const p = plan(NOTES);
  assertEquals(p.prefix, "mutable://app/users/");
  assertEquals(p.names, ["user", "id"]);
  const match = matcher(p);
  assertEquals(match("mutable://app/users/alice/notes/7"), {
    user: "alice",
    id: "7",
  });
  assertEquals(match("mutable://app/users/alice/notes/7/draft"), null);
  assertEquals(match("mutable://app/users/alice/files/7"), null);
  assertEquals(match("mutable://app/users//notes/7"), null); // an empty segment
  assertEquals(match("mutable://app/users/Alice/notes/7")?.user, "Alice");
});

Deno.test("plan: {+rest} spans segments, {var} does not", () => {
  const p = plan("mutable://app/users/{user}/{+rest}", { user: "alice" });
  const match = matcher(p);
  assertEquals(match("mutable://app/users/alice/notes/7/draft"), {
    rest: "notes/7/draft",
  });
  assertEquals(match("mutable://app/users/alice/"), null); // nothing after it
  assertEquals(match("mutable://app/users/alice2/notes/7"), null);
});

Deno.test("plan: a hole inside a segment", () => {
  const p = plan("mutable://app/logs/{day}.json");
  assertEquals(matcher(p)("mutable://app/logs/2026-12-18.json"), {
    day: "2026-12-18",
  });
  assertEquals(matcher(p)("mutable://app/logs/2026/12.json"), null);
});

Deno.test("plan: what was expanded comes back from a match, whatever it held", () => {
  for (const user of ["alice", "a b", "a/b", "ü", "100%", "x*y?z", "{}"]) {
    const uri = expand(NOTES, { user, id: "1" });
    assertEquals(matcher(plan(NOTES))(uri), { user, id: "1" }, user);
  }
});

Deno.test("plan: directives ride in the query string and are never ranged over", () => {
  const p = plan("mutable://app/notes/{id}?fn=ls{&limit,cursor}", {
    limit: 10,
  });
  assertEquals(p.prefix, "mutable://app/notes/");
  assertEquals(p.query, "?fn=ls&limit=10");
  assertThrows(
    () => plan("mutable://app/notes?after={cursor}"),
    TemplateError,
    "query string",
  );
});

Deno.test("plan: two holes with nothing between them are refused", () => {
  assertThrows(() => plan("mutable://app/{a}{b}"), TemplateError, "told apart");
  // With a value for either, it is a query again.
  assertEquals(
    plan("mutable://app/{a}{b}", { a: "x" }).prefix,
    "mutable://app/x",
  );
});

Deno.test("upperBound: the next string after every string with the prefix", () => {
  assertEquals(upperBound("a/"), "a0");
  assertEquals(upperBound("a"), "b");
  assertEquals(upperBound(""), null);
  assertEquals(upperBound("a\u{10ffff}"), "b");
  assertEquals(upperBound("\u{10ffff}"), null);
  assertEquals(upperBound("a퟿"), "a"); // steps over the surrogates
  assertEquals(upperBound("a😀"), "a😁");
});

Deno.test("toGlobLocator: the same query in the grammar the stores serve today", () => {
  assertEquals(
    toGlobLocator(plan(NOTES, { user: "alice" })),
    "mutable://app/users/alice/notes/*?fn=ls&format=uris",
  );
  assertEquals(
    toGlobLocator(plan(NOTES)),
    "mutable://app/users/**/notes/**?fn=find&format=uris",
  );
  assertEquals(
    toGlobLocator(
      plan("mutable://app/users/{user}/{+rest}", { user: "alice" }),
    ),
    "mutable://app/users/alice/**?fn=find&format=uris",
  );
  assertEquals(
    toGlobLocator(plan(NOTES, { user: "alice", id: "7" })),
    "mutable://app/users/alice/notes/7",
  );
  assertThrows(
    () => toGlobLocator(plan("mutable://app/a*b/{x}")),
    TemplateError,
  );
  assertThrows(
    () => toGlobLocator(plan("mutable://app/{x}?fn=count")),
    TemplateError,
  );
});
