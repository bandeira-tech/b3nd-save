import { assertEquals, assertThrows } from "@std/assert";
import {
  fold,
  jsonText,
  matches,
  MAX_WORD,
  parseSearch,
  SearchError,
  words,
} from "./text.ts";
import { searchConformance } from "./conformance.ts";
import type { Output } from "@bandeira-tech/b3nd-core/types";

Deno.test("fold - case, accents and compatibility forms do not count", () => {
  assertEquals(fold("José"), "jose");
  assertEquals(fold("TERÇA"), "terca");
  assertEquals(fold("ﬁle"), "file");
  assertEquals(fold("Ünïcödé"), "unicode");
  assertEquals(fold("ｆｕｌｌ"), "full");
});

Deno.test("words - runs of letters and digits, distinct, in order", () => {
  assertEquals(words("Ana Souza, dentist on Tuesday. ana!"), [
    "ana",
    "souza",
    "dentist",
    "on",
    "tuesday",
  ]);
  assertEquals(words("2026-12-20T10:00"), ["2026", "12", "20t10", "00"]);
  assertEquals(words(" ,, --"), []);
  assertEquals(words("x".repeat(MAX_WORD + 5)), ["x".repeat(MAX_WORD)]);
  // A cut never splits a surrogate pair.
  assertEquals(Array.from(words("😀".repeat(70))[0] ?? "").length, 0);
  assertEquals(Array.from(words("𝒜".repeat(70))[0]).length, MAX_WORD);
});

Deno.test("matches - every word of the search starts a word of the text", () => {
  const text = "Ana Souza, dentist on Tuesday";
  assertEquals(matches(text, "dent tue"), true);
  assertEquals(matches(text, "DENT"), true);
  assertEquals(matches(text, "tist"), false);
  assertEquals(matches(text, "dent wed"), false);
  assertEquals(matches(text, "ana ana"), true);
  assertEquals(matches("José", "jose"), true);
  assertEquals(matches("jose", "José"), true);
});

Deno.test("parseSearch - no words and too many words are refused", () => {
  assertThrows(() => parseSearch(""), SearchError);
  assertThrows(() => parseSearch(" ,, "), SearchError);
  assertThrows(() => parseSearch("a b c d e f g h i"), SearchError);
  assertEquals(parseSearch("a b c d e f g h a").terms.length, 8);
});

Deno.test("jsonText - strings and numbers of a JSON payload, keys left out", () => {
  assertEquals(
    jsonText("u", { title: "Ana", n: 3, tags: ["x", { deep: "y" }], ok: true }),
    "Ana 3 x y",
  );
  assertEquals(jsonText("u", { secret: null }), null);
  const bytes = new TextEncoder().encode(JSON.stringify({ title: "café" }));
  assertEquals(jsonText("u", bytes), "café");
  assertEquals(
    jsonText("u", new TextEncoder().encode("plain words")),
    "plain words",
  );
  assertEquals(jsonText("u", new Uint8Array([0xff, 0xfe, 0x00])), null);
  assertEquals(jsonText("u", { title: "title" }), "title");
});

// The check checks itself: a subject that does the obvious thing passes,
// and subjects that get one thing wrong fail.

function naive(
  textOf: Parameters<Parameters<typeof searchConformance>[0]>[0],
  flaw?: "stale" | "unordered" | "sealed" | "noRefusal" | "undeleted" | "shape",
) {
  const rows = new Map<string, unknown>();
  const history = new Map<string, unknown[]>();
  return Promise.resolve({
    write(outputs: Output[]) {
      for (const [uri, payload] of outputs) {
        if (payload === null && flaw !== "undeleted") {
          rows.delete(uri);
          continue;
        }
        if (payload === null) continue;
        rows.set(uri, payload);
        history.set(uri, [...(history.get(uri) ?? []), payload]);
      }
      return Promise.resolve();
    },
    read(locators: string[]) {
      return Promise.resolve(locators.map((locator): Output => {
        const [path, query = ""] = locator.split("?");
        const params = new URLSearchParams(query);
        const raw = params.get("search") ?? "";
        if (flaw !== "noRefusal" || raw.trim() !== "") parseSearch(raw);
        const search = raw.trim() === ""
          ? { terms: ["zzzz"] }
          : parseSearch(raw);
        const pattern = path.endsWith("/**")
          ? new RegExp(`^${path.slice(0, -2).replace(/[.]/g, "\\.")}`)
          : new RegExp(
            `^${path.replace(/[.]/g, "\\.").replace(/\{[^}]+\}/g, "[^/]+")}$`,
          );
        let uris = [...rows.keys()].filter((uri) => pattern.test(uri))
          .filter((uri) => {
            const texts = flaw === "stale"
              ? history.get(uri)!.map((p) => textOf(uri, p))
              : [
                flaw === "sealed"
                  ? JSON.stringify(rows.get(uri))
                  : textOf(uri, rows.get(uri)),
              ];
            return texts.some((t) =>
              t !== null &&
              search.terms.every((term) =>
                words(t).some((w) => w.startsWith(term))
              )
            );
          });
        uris.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
        if (flaw === "unordered") uris.reverse();
        const cursor = params.get("cursor");
        if (cursor !== null) uris = uris.filter((u) => u > cursor);
        const limit = params.get("limit");
        const records = path.includes("{")
          ? params.get("format") === "records"
          : params.get("format") !== "uris" && flaw !== "shape";
        const shape = (list: string[]) =>
          records ? list.map((uri) => [uri, rows.get(uri)]) : list;
        if (limit === null) return [locator, shape(uris)];
        const page = uris.slice(0, Number(limit));
        const more = uris.length > page.length;
        params.set("cursor", page[page.length - 1] ?? "");
        return [locator, [
          ...shape(page),
          [`${path}?${params}`, { next: more ? page[page.length - 1] : null }],
        ]];
      }));
    },
  });
}

Deno.test("searchConformance - the obvious subject passes", async () => {
  for (const seed of [1, 2, 3]) {
    const { found } = await searchConformance((t) => naive(t), {
      seed,
      globs: true,
    });
    if (found === 0) throw new Error("the corpus found nothing at all");
  }
});

for (
  const flaw of [
    "stale",
    "unordered",
    "sealed",
    "noRefusal",
    "undeleted",
    "shape",
  ] as const
) {
  Deno.test(`searchConformance - a subject that is ${flaw} fails`, async () => {
    let failed = "";
    try {
      for (const seed of [1, 2, 3, 4]) {
        await searchConformance((t) => naive(t, flaw), { seed, globs: true });
      }
    } catch (e) {
      failed = (e as Error).message;
    }
    const why = {
      // What a record said before still finds it.
      stale: /extra \["/,
      // Paging a reversed list by cursor also loses rows.
      unordered: /out of order|missing \["/,
      sealed: /extra \["/,
      noRefusal: /must be refused/,
      // What was deleted is still found.
      undeleted: /extra \["/,
      // URIs where rows were asked for.
      shape: /where it asked for records/,
    }[flaw];
    assertEquals(failed.startsWith("search conformance"), true, failed);
    assertEquals(why.test(failed), true, failed);
  });
}
