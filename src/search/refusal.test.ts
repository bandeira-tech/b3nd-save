/// <reference lib="deno.ns" />

import { assert, assertEquals } from "@std/assert";
import {
  type EngineRefusalCode,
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

Deno.test("refusal - spent (provisional) is a door's refusal: recognised, and no search node emits it", async () => {
  // What a door answers when the asker's allowance is used up: when it
  // resets goes in `waitingOn`.
  const refusal = searchRefusal(
    "spent",
    "This key's search allowance for the hour is used up",
    "2026-12-21T06:00:00Z",
  );
  assertEquals(refusal, {
    refused: {
      code: "spent",
      message: "This key's search allowance for the hour is used up",
      waitingOn: "2026-12-21T06:00:00Z",
    },
  });
  assert(isSearchRefusal(refusal));
  assert(isSearchRefusal(JSON.parse(JSON.stringify(refusal))));
  assert(SEARCH_REFUSAL_CODES.includes("spent"));

  // The codes a node refuses with are every code but this one.
  const engine: EngineRefusalCode[] = SEARCH_REFUSAL_CODES.filter(
    (code): code is EngineRefusalCode => code !== "spent",
  );
  assertEquals(engine, ["deadline", "engine", "store", "unserved", "filling"]);

  // No node of this package writes the code: only this file's convention
  // and the type that carries it name it.
  for (const dir of ["../search/", "../durable/"]) {
    const base = new URL(dir, import.meta.url);
    for await (const entry of Deno.readDir(base)) {
      if (
        !entry.isFile || !entry.name.endsWith(".ts") ||
        entry.name.endsWith(".test.ts") || entry.name === "refusal.ts"
      ) continue;
      const source = await Deno.readTextFile(new URL(entry.name, base));
      assert(
        !/["'`]spent["'`]/.test(source),
        `${dir}${entry.name} names the code "spent"; only a door emits it`,
      );
    }
  }
});
