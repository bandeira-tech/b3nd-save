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
import { compareRanked, relevance } from "./rank.ts";
import type { Output } from "@bandeira-tech/b3nd-core/types";
import type { SearchOrder } from "./locator.ts";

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

type Flaw =
  | "stale"
  | "unordered"
  | "sealed"
  | "noRefusal"
  | "undeleted"
  | "shape"
  // Answers x-order in URI order instead of refusing it.
  | "silentOrder"
  // Weighs a word by how many records say it, as BM25's idf does.
  | "idf"
  // Pages a ranked order by URI alone, as if the key were not there.
  | "uriCursor"
  // Answers recent oldest first.
  | "oldestFirst"
  // A cursor slot whose locator is not the search as asked: another path,
  // other words, an index nobody named.
  | "cursorPath"
  | "cursorSearch"
  | "cursorIndex";

function naive(
  textOf: Parameters<Parameters<typeof searchConformance>[0]>[0],
  flaw?: Flaw,
  timeOf?: Parameters<Parameters<typeof searchConformance>[0]>[1],
  offered: SearchOrder[] = timeOf === undefined ? [] : ["relevance", "recent"],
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
        const order = params.get("x-order") as SearchOrder | null;
        if (order !== null && flaw !== "silentOrder") {
          if (!offered.includes(order)) {
            throw new SearchError(`not an order this answers: ${order}`);
          }
        }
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
        const ranked = order !== null && flaw !== "silentOrder";
        const df = (term: string) =>
          [...rows].filter(([u, p]) => words(textOf(u, p) ?? "").includes(term))
            .length;
        const keyOf = (uri: string): number | null => {
          const payload = rows.get(uri);
          if (order === "recent") {
            const t = timeOf!(uri, payload);
            return flaw === "oldestFirst" && t !== null ? -t : t;
          }
          const said = words(textOf(uri, payload)!);
          if (flaw !== "idf") return relevance(said, search);
          return search.terms.reduce(
            (sum, term) => sum + (said.includes(term) ? 1e6 / df(term) : 0),
            0,
          );
        };
        const keys = new Map(uris.map((u) => [u, ranked ? keyOf(u) : null]));
        if (ranked) {
          uris.sort((a, b) => compareRanked(keys.get(a)!, a, keys.get(b)!, b));
        }
        if (cursor !== null) {
          if (ranked && flaw !== "uriCursor") {
            const raw = params.get("x-after")!;
            const after = raw === "none" ? null : Number(raw);
            uris = uris.filter((u) =>
              compareRanked(keys.get(u)!, u, after, cursor) > 0
            );
          } else if (ranked) {
            uris = uris.slice(uris.indexOf(cursor) + 1);
          } else uris = uris.filter((u) => u > cursor);
        }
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
        if (ranked && page.length > 0) {
          const key = keys.get(page[page.length - 1]);
          params.set("x-after", key === null ? "none" : String(key));
        }
        // The cursor slot's locator: the search as asked, to read again.
        let again = path;
        if (flaw === "cursorPath") {
          // The literal prefix the template was resolved to, not the
          // template: the next page would be another search.
          const hole = path.search(/[{*]/);
          again = hole < 0 ? path : `${path.slice(0, hole)}**`;
        }
        if (flaw === "cursorSearch") params.set("search", search.terms[0]);
        if (flaw === "cursorIndex") {
          params.set("x-search.index", "app-a.notes@1");
        }
        return [locator, [
          ...shape(page),
          [`${again}?${params}`, { next: more ? page[page.length - 1] : null }],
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
    "silentOrder",
    "cursorPath",
    "cursorSearch",
    "cursorIndex",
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
      silentOrder: /x-order=\w+ was answered; it must be refused/,
      // The cursor slot's locator is the search as asked: its path (the
      // template, hole for hole), its search, and no index nobody named.
      cursorPath: /cursor slot that does not keep the path/,
      cursorSearch: /cursor slot that does not keep its search/,
      cursorIndex: /cursor slot that names app-a\.notes@1 in x-search\.index/,
    }[flaw];
    assertEquals(failed.startsWith("search conformance"), true, failed);
    assertEquals(why.test(failed), true, failed);
  });
}

Deno.test("searchConformance - the obvious ranked subject passes", async () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const { found } = await searchConformance(
      (t, time) => naive(t, undefined, time),
      { seed, globs: true, orders: ["relevance", "recent"] },
    );
    if (found === 0) throw new Error("the corpus found nothing at all");
    // One order declared: the other must be refused, and is.
    await searchConformance(
      (t, time) => naive(t, undefined, time, ["relevance"]),
      { seed, orders: ["relevance"] },
    );
  }
});

Deno.test("searchConformance - an order answered and not declared fails", async () => {
  let failed = "";
  try {
    await searchConformance((t, time) => naive(t, undefined, time), {
      orders: ["relevance"],
    });
  } catch (e) {
    failed = (e as Error).message;
  }
  assertEquals(/x-order=recent was answered/.test(failed), true, failed);
});

for (
  const [flaw, why] of [
    // Keys that move when other records are written skip or repeat rows
    // nobody touched.
    ["idf", /missing \["|twice \["/],
    // A cursor without its key loses rows a rewrite moved, and the rows
    // a page in the middle would have held.
    ["uriCursor", /missing \["|twice \["|does not stop/],
    ["oldestFirst", /out of order/],
  ] as const
) {
  Deno.test(`searchConformance - a ranked subject that is ${flaw} fails`, async () => {
    let failed = "";
    try {
      for (let seed = 1; seed <= 12; seed++) {
        await searchConformance((t, time) => naive(t, flaw, time), {
          seed,
          globs: true,
          searches: 200,
          orders: ["relevance", "recent"],
        });
      }
    } catch (e) {
      failed = (e as Error).message;
    }
    assertEquals(failed.startsWith("search conformance"), true, failed);
    assertEquals(why.test(failed), true, failed);
  });
}
