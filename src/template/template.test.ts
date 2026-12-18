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

// The variables of RFC 6570 section 3.2, without the lists and maps.
const RFC3 = {
  dub: "me/too",
  hello: "Hello World!",
  half: "50%",
  var: "value",
  who: "fred",
  base: "http://example.com/home/",
  path: "/foo/bar",
  v: "6",
  x: "1024",
  y: "768",
  empty: "",
  undef: null,
};

Deno.test("expand: every Level 1 to 3 example of RFC 6570 sections 3.2.2 to 3.2.9", () => {
  const cases: [string, string][] = [
    // 3.2.2 simple string expansion
    ["{var}", "value"],
    ["{hello}", "Hello%20World%21"],
    ["{half}", "50%25"],
    ["O{empty}X", "OX"],
    ["O{undef}X", "OX"],
    ["{x,y}", "1024,768"],
    ["{x,hello,y}", "1024,Hello%20World%21,768"],
    ["?{x,empty}", "?1024,"],
    ["?{x,undef}", "?1024"],
    ["?{undef,y}", "?768"],
    // 3.2.3 reserved expansion
    ["{+var}", "value"],
    ["{+hello}", "Hello%20World!"],
    ["{+half}", "50%25"],
    ["{base}index", "http%3A%2F%2Fexample.com%2Fhome%2Findex"],
    ["{+base}index", "http://example.com/home/index"],
    ["O{+empty}X", "OX"],
    ["O{+undef}X", "OX"],
    ["{+path}/here", "/foo/bar/here"],
    ["here?ref={+path}", "here?ref=/foo/bar"],
    ["up{+path}{var}/here", "up/foo/barvalue/here"],
    ["{+x,hello,y}", "1024,Hello%20World!,768"],
    ["{+path,x}/here", "/foo/bar,1024/here"],
    // 3.2.4 fragment expansion
    ["{#var}", "#value"],
    ["{#hello}", "#Hello%20World!"],
    ["{#half}", "#50%25"],
    ["foo{#empty}", "foo#"],
    ["foo{#undef}", "foo"],
    ["{#x,hello,y}", "#1024,Hello%20World!,768"],
    ["{#path,x}/here", "#/foo/bar,1024/here"],
    // 3.2.5 label expansion
    ["{.who}", ".fred"],
    ["{.who,who}", ".fred.fred"],
    ["{.half,who}", ".50%25.fred"],
    ["X{.var}", "X.value"],
    ["X{.empty}", "X."],
    ["X{.undef}", "X"],
    // 3.2.6 path segment expansion
    ["{/who}", "/fred"],
    ["{/who,who}", "/fred/fred"],
    ["{/half,who}", "/50%25/fred"],
    ["{/who,dub}", "/fred/me%2Ftoo"],
    ["{/var}", "/value"],
    ["{/var,empty}", "/value/"],
    ["{/var,undef}", "/value"],
    ["{/var,x}/here", "/value/1024/here"],
    // 3.2.7 path-style parameters
    ["{;who}", ";who=fred"],
    ["{;half}", ";half=50%25"],
    ["{;empty}", ";empty"],
    ["{;v,empty,who}", ";v=6;empty;who=fred"],
    ["{;v,bar,who}", ";v=6;who=fred"],
    ["{;x,y}", ";x=1024;y=768"],
    ["{;x,y,empty}", ";x=1024;y=768;empty"],
    ["{;x,y,undef}", ";x=1024;y=768"],
    // 3.2.8 form-style query
    ["{?who}", "?who=fred"],
    ["{?half}", "?half=50%25"],
    ["{?x,y}", "?x=1024&y=768"],
    ["{?x,y,empty}", "?x=1024&y=768&empty="],
    ["{?x,y,undef}", "?x=1024&y=768"],
    // 3.2.9 form-style query continuation
    ["{&who}", "&who=fred"],
    ["{&half}", "&half=50%25"],
    ["?fixed=yes{&x}", "?fixed=yes&x=1024"],
    ["{&x,y,empty}", "&x=1024&y=768&empty="],
    ["{&x,y,undef}", "&x=1024&y=768"],
  ];
  for (const [template, expected] of cases) {
    assertEquals(expand(template, RFC3), expected, template);
  }
  assertEquals(cases.length, 61);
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
  // The same reason when the name also stands in the path.
  assertThrows(
    () => plan("mutable://app/{x}?a={x}"),
    TemplateError,
    "query string",
  );
});

Deno.test("expand: literal text a URI cannot hold is percent-encoded (RFC 6570 section 3.1)", () => {
  assertEquals(expand("caf\u00e9/{var}", RFC), "caf%C3%A9/value");
  assertEquals(expand("\u{1f600}{var}", RFC), "%F0%9F%98%80value");
  // So a literal and a value name the same URI.
  assertEquals(
    plan("mutable://app/\u00fclrich/{id}").prefix,
    plan("mutable://app/{user}/{id}", { user: "\u00fclrich" }).prefix,
  );
});

Deno.test("parse: the RFC's ranges for literal text beyond ASCII", () => {
  for (
    const ok of ["caf\u00e9", "\u65e5\u672c", "\u{1f600}", "\ue000"]
  ) {
    parseTemplate(`mutable://app/${ok}/{x}`);
  }
  const refused = [
    "\u0080", // a C1 control
    "\ufdd0", // noncharacters
    "\ufffd", // the specials block ends the allowed range at U+FFEF
    "\ufffe",
    "\uffff",
    "\u{1fffe}",
    "\u{e0001}", // a tag
    "\u{10ffff}",
    "\ud800", // half a surrogate pair
  ];
  for (const bad of refused) {
    assertThrows(
      () => parseTemplate(`mutable://app/${bad}/{x}`),
      TemplateError,
      undefined,
      bad.codePointAt(0)!.toString(16),
    );
  }
});

Deno.test("expand, plan: a variable may be named like something every object has", () => {
  assertEquals(expand("x/{constructor}", {}), "x/");
  assertEquals(expand("x/{toString}", { toString: "y" }), "x/y");
  assertEquals(plan("x/{constructor}").names, ["constructor"]);
});

Deno.test("plan: a path segment holds one hole, and a name is left out once", () => {
  // "a.tar.gz" could be name "a" + ext "tar.gz" or name "a.tar" + ext "gz".
  assertThrows(
    () => plan("mutable://app/files/{name}.{ext}"),
    TemplateError,
    "told apart",
  );
  assertThrows(() => plan("mutable://app/{+dir}-{x}"), TemplateError);
  assertEquals(
    plan("mutable://app/files/{name}.{ext}", { ext: "gz" }).names,
    ["name"],
  );
  assertThrows(() => plan("mutable://app/{a}/{a}"), TemplateError, "twice");
  // "1/2/3" could be x "1" + y "2/3" or x "1/2" + y "3".
  assertThrows(() => plan("mutable://app/{+x}/{+y}"), TemplateError, "span");
  assertThrows(() => plan("mutable://app/{+x}/b/{+y}"), TemplateError, "span");
  // One that spans, among others that do not, reads one way only.
  assertEquals(
    matcher(plan("mutable://app/{a}/{+x}/k/{b}"))("mutable://app/1/2/3/k/4"),
    { a: "1", x: "2/3", b: "4" },
  );
  // Given once, a name fills both places.
  assertEquals(
    plan("mutable://app/{a}/{a}", { a: "x" }).prefix,
    "mutable://app/x/x",
  );
});

Deno.test("matcher: an empty value expands, and is never found by ranging", () => {
  const uri = expand(NOTES, { user: "", id: "1" });
  assertEquals(uri, "mutable://app/users//notes/1");
  assertEquals(matcher(plan(NOTES))(uri), null);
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
  // Also when no hole is left, so the store never sees the "*".
  assertThrows(
    () => toGlobLocator(plan("mutable://app/{+p}", { p: "a*b" })),
    TemplateError,
  );
  // One URI that ends in "/" is read, not listed.
  assertEquals(
    toGlobLocator(plan(NOTES, { user: "alice", id: "" })),
    "mutable://app/users/alice/notes/?fn=read",
  );
});
