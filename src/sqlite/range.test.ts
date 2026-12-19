/// <reference lib="deno.ns" />

import { assert, assertEquals } from "@std/assert";
import { compareCodePoints, likeLead, upperBound, walkRange } from "./range.ts";

Deno.test("upperBound — the last code point, incremented", () => {
  assertEquals(upperBound("x://a/"), "x://a0");
  assertEquals(upperBound("x://a/b"), "x://a/c");
  assertEquals(upperBound("é"), "ê");
});

Deno.test("upperBound — nothing above an empty prefix or U+10FFFF alone", () => {
  assertEquals(upperBound(""), null);
  assertEquals(upperBound("\u{10ffff}"), null);
  assertEquals(upperBound("\u{10ffff}\u{10ffff}"), null);
});

Deno.test("upperBound — a trailing U+10FFFF carries into the one before", () => {
  assertEquals(upperBound("a\u{10ffff}"), "b");
  assertEquals(upperBound("x/\u{10ffff}\u{10ffff}"), "x0");
});

Deno.test("upperBound — steps over the surrogate range, and counts code points", () => {
  assertEquals(upperBound("a\ud7ff"), "a\ue000");
  assertEquals(upperBound("a😀"), "a\u{1f601}");
  assertEquals(upperBound("a\uffff"), "a\u{10000}");
});

Deno.test("upperBound — sorts after everything under the prefix, by code point", () => {
  const prefix = "x://a/\uffff";
  const top = upperBound(prefix)!;
  for (const tail of ["", "0", "/", "\uffff", "\u{10ffff}", "😀z"]) {
    assert(
      compareCodePoints(prefix + tail, top) < 0,
      `${JSON.stringify(tail)} not below the bound`,
    );
    assert(compareCodePoints(prefix + tail, prefix) >= 0);
  }
  // The next sibling is not below it.
  assert(compareCodePoints("x://a/\u{10000}", top) >= 0);
});

Deno.test("compareCodePoints — astral sorts after U+FFFF, unlike a JavaScript <", () => {
  assert(
    "\u{10000}" < "\uffff",
    "the premise: UTF-16 units order these the other way",
  );
  assert(compareCodePoints("\u{10000}", "\uffff") > 0);
  assert(compareCodePoints("a", "a/") < 0);
  assertEquals(compareCodePoints("é/1", "é/1"), 0);
});

Deno.test("likeLead — stops at a wildcard or an ASCII letter", () => {
  assertEquals(likeLead("2026-12-%"), "2026-12-");
  assertEquals(likeLead("2026_%"), "2026");
  assertEquals(likeLead("note-%"), "");
  assertEquals(likeLead("12a%"), "12");
  assertEquals(likeLead("%"), "");
  assertEquals(likeLead(""), "");
});

Deno.test("likeLead — an escaped wildcard is a literal; non-ASCII letters do not fold", () => {
  assertEquals(likeLead("100\\%-%"), "100%-");
  assertEquals(likeLead("1\\_2%"), "1_2");
  assertEquals(likeLead("1\\\\%"), "1\\");
  assertEquals(likeLead("é1%"), "é1");
  assertEquals(likeLead("12\\"), "12");
});

Deno.test("walkRange — a prefix alone", () => {
  assertEquals(walkRange("x://a/"), {
    lower: { value: "x://a/", inclusive: true },
    upper: { value: "x://a0", inclusive: false },
  });
  assertEquals(walkRange("").upper, null);
});

Deno.test("walkRange — a lead narrows both ends", () => {
  assertEquals(walkRange("x://a/", { lead: "2026-" }), {
    lower: { value: "x://a/2026-", inclusive: true },
    upper: { value: "x://a/2026.", inclusive: false },
  });
});

Deno.test("walkRange — an ascending cursor inside the range becomes its lower end", () => {
  assertEquals(walkRange("x://a/", { cursor: "x://a/m" }), {
    lower: { value: "x://a/m", inclusive: false },
    upper: { value: "x://a0", inclusive: false },
  });
  // On the prefix itself: still the tighter of the two.
  assertEquals(walkRange("x://a/", { cursor: "x://a/" }).lower, {
    value: "x://a/",
    inclusive: false,
  });
  // Before the range: the range already starts after it.
  assertEquals(walkRange("x://a/", { cursor: "x://a" }).lower, {
    value: "x://a/",
    inclusive: true,
  });
  // Past the range: nothing is left, and the two ends say so.
  const past = walkRange("x://a/", { cursor: "x://b/1" });
  assert(compareCodePoints(past.lower.value, past.upper!.value) >= 0);
});

Deno.test("walkRange — a descending cursor inside the range becomes its upper end", () => {
  assertEquals(walkRange("x://a/", { cursor: "x://a/m", desc: true }), {
    lower: { value: "x://a/", inclusive: true },
    upper: { value: "x://a/m", inclusive: false },
  });
  // Past the range: the range already ends before it.
  assertEquals(walkRange("x://a/", { cursor: "x://b/1", desc: true }).upper, {
    value: "x://a0",
    inclusive: false,
  });
  // With no upper bound of its own, the cursor is the only one.
  assertEquals(walkRange("", { cursor: "x://a/m", desc: true }).upper, {
    value: "x://a/m",
    inclusive: false,
  });
});

Deno.test("walkRange — a cursor is compared by code point", () => {
  // U+10000 sorts after U+FFFF, so this cursor is inside the range.
  const range = walkRange("x://a/\uffff", { cursor: "x://a/\uffff\u{10000}" });
  assertEquals(range.lower, {
    value: "x://a/\uffff\u{10000}",
    inclusive: false,
  });
});
