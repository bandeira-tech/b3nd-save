/// <reference lib="deno.ns" />

import { assert, assertEquals } from "@std/assert";
import {
  isSearchRefusal,
  SEARCH_REFUSAL_CODES,
  searchRefusal,
} from "./refusal.ts";

Deno.test("refusal - every code makes a refusal the guard knows", () => {
  for (const code of SEARCH_REFUSAL_CODES) {
    const refusal = searchRefusal(code, "why");
    assertEquals(refusal, { refused: { code, message: "why" } });
    assert(isSearchRefusal(refusal));
  }
  assertEquals(searchRefusal("deadline", "late", "Neo4j"), {
    refused: { code: "deadline", message: "late", waitingOn: "Neo4j" },
  });
  // It survives JSON, as it travels over HTTP.
  assert(
    isSearchRefusal(
      JSON.parse(JSON.stringify(searchRefusal("engine", "down", "x"))),
    ),
  );
});

Deno.test("refusal - an answer is never a refusal, nor is anything near one", () => {
  for (
    const payload of [
      [],
      ["mutable://a/1"],
      [["mutable://a/1", { t: 1 }], ["mutable://a/{id}?search=x", {
        next: null,
      }]],
      // An array that holds one is still an answer.
      [{ refused: { code: "engine", message: "x" } }],
      undefined,
      null,
      "refused",
      new Uint8Array([1]),
      {},
      { refused: null },
      { refused: { code: "nope", message: "x" } },
      { refused: { code: "engine" } },
      { refused: { code: "engine", message: 1 } },
      { refused: { code: "engine", message: "x", waitingOn: 3 } },
    ]
  ) {
    assert(!isSearchRefusal(payload), JSON.stringify(payload));
  }
});
