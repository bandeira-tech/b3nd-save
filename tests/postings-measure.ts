/**
 * What postings cost, measured, on 10,000 records of 10 to 60 words drawn
 * from a vocabulary with a long tail, a third of them then rewritten:
 *
 *   1. rows written per save, for each layout, as outputs and as rows
 *      of the SQLite store here (a row and its two indexes: 3 per new
 *      key, 1 per key overwritten);
 *   2. keys and leaves read per search, for each layout;
 *   3. round trips against keys, for larger first pages.
 *
 * A scan reads every record in scope.
 *
 *     deno run -A tests/postings-measure.ts [records]
 */

import { type BindValue, Database } from "@db/sqlite";
import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../src/clients/mod.ts";
import { BYTES_ENTITY } from "../src/entity.ts";
import { SqliteStore } from "../src/sqlite/store.ts";
import type {
  SqliteExecutor,
  SqliteExecutorResult,
} from "../src/sqlite/mod.ts";
import { nodeKeys } from "../src/template/seek.ts";
import { postingSearch } from "../src/search/posting-search.ts";
import {
  compileLayout,
  indexing,
  indexRecord,
  type PostingLayout,
} from "../src/search/postings.ts";
import { jsonText, matches, words } from "../src/search/text.ts";

const RECORDS = Number(Deno.args[0] ?? 10_000);

function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = prng(42);

// Words made of syllables, so starts are shared the way a language
// shares them; drawn by Zipf rank, so a few are everywhere and most are
// rare.
const ONSETS = [
  "",
  "b",
  "c",
  "d",
  "f",
  "g",
  "l",
  "m",
  "n",
  "p",
  "r",
  "s",
  "t",
  "v",
  "br",
  "tr",
  "pl",
  "st",
  "ch",
];
const VOWELS = ["a", "e", "i", "o", "u", "ai", "ou"];
const CODAS = ["", "", "", "n", "r", "s", "l", "m"];
const vocabulary = new Set<string>();
while (vocabulary.size < 30_000) {
  const syllables = 1 + Math.floor(random() * 4);
  let word = "";
  for (let i = 0; i < syllables; i++) {
    word += ONSETS[Math.floor(random() * ONSETS.length)] +
      VOWELS[Math.floor(random() * VOWELS.length)] +
      CODAS[Math.floor(random() * CODAS.length)];
  }
  if (word.length >= 2) vocabulary.add(word);
}
const vocab = [...vocabulary];
const weights = vocab.map((_, i) => 1 / Math.pow(i + 1, 1.05));
const cumulative: number[] = [];
weights.reduce((sum, w, i) => (cumulative[i] = sum + w), 0);
const total = cumulative[cumulative.length - 1];
const draw = () => {
  const x = random() * total;
  let lo = 0;
  let hi = cumulative.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cumulative[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return vocab[lo];
};
const sentence = () =>
  Array.from({ length: 10 + Math.floor(random() * 51) }, draw).join(" ");

const NOTES = "mutable://app/accounts/a1/notes/";
const corpus: Output[] = Array.from({ length: RECORDS }, (_, i) => [
  `${NOTES}${String(i).padStart(5, "0")}`,
  { body: sentence() },
]);
const rewrites: Output[] = corpus.filter(() => random() < 0.33).map((
  [uri],
) => [uri, { body: sentence() }]);

const layoutOf = (heads: number[], words: boolean): PostingLayout => ({
  scope: "mutable://app/accounts/{account}/notes/",
  root: "mutable://app/accounts/{account}/.search/notes",
  heads,
  words,
});

const LAYOUTS: [string, number[], boolean][] = [
  ["leaf only", [], false],
  ["heads 1 + leaf", [1], false],
  ["words + leaf", [], true],
  ["heads 3 + words + leaf", [3], true],
  ["heads 1 + words + leaf", [1], true],
  ["heads 1,2,3 + words + leaf", [1, 2, 3], true],
];

// ── 1. rows written per save ────────────────────────────────────────

// Notes as short as an app's: six words.
const short: Output[] = Array.from({ length: 2000 }, (_, i) => [
  `${NOTES}s${i}`,
  { body: Array.from({ length: 6 }, draw).join(" ") },
]);

/** Rows of this SQLite store: a new key is a row and two index entries. */
const storeRows = (outputs: Output[], overwritten: number) =>
  3 * (outputs.length - overwritten) + overwritten;

console.log(
  `\n${corpus.length} records, ${
    (corpus.reduce((n, [u, p]) => n + words(jsonText(u, p)!).length, 0) /
      corpus.length).toFixed(1)
  } distinct words each; short notes 6 words\n`,
);
console.log(
  "| layout | outputs per new record | store rows | per rewrite | store rows | 6-word note | store rows |",
);
console.log("|---|---|---|---|---|---|---|");
for (const [name, heads, wordLists] of LAYOUTS) {
  const c = compileLayout(layoutOf(heads, wordLists));
  let made = 0;
  let madeRows = 0;
  let again = 0;
  let againRows = 0;
  let small = 0;
  let smallRows = 0;
  const leaves = new Map<string, string[]>();
  for (const [uri, payload] of corpus) {
    const text = jsonText(uri, payload)!;
    const { outputs } = indexRecord(c, uri, text, null);
    made += outputs.length;
    madeRows += storeRows(outputs, 0);
    leaves.set(uri, words(text));
  }
  for (const [uri, payload] of rewrites) {
    const { outputs } = indexRecord(c, uri, jsonText(uri, payload), {
      words: leaves.get(uri)!,
    });
    again += outputs.length;
    // The leaf is overwritten; every posting written is a new key.
    againRows += storeRows(outputs, 1);
  }
  for (const [uri, payload] of short) {
    const { outputs } = indexRecord(c, uri, jsonText(uri, payload), null);
    small += outputs.length;
    smallRows += storeRows(outputs, 0);
  }
  const avg = (n: number, d: number) => (n / d).toFixed(1);
  console.log(
    `| ${name} | ${avg(made, corpus.length)} | ${
      avg(madeRows, corpus.length)
    } | ${avg(again, rewrites.length)} | ${avg(againRows, rewrites.length)} | ${
      avg(small, short.length)
    } | ${avg(smallRows, short.length)} |`,
  );
}
console.log("\nThe record itself adds one output (3 store rows) to each save.");

// ── reading ─────────────────────────────────────────────────────────

function sqlite() {
  const db = new Database(":memory:");
  const rows = { n: 0 };
  const executor: SqliteExecutor = {
    query(sql: string, args?: unknown[]): SqliteExecutorResult {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) {
        const got = stmt.all(...((args ?? []) as BindValue[])) as Record<
          string,
          unknown
        >[];
        rows.n += got.length;
        return { rows: got, rowCount: got.length };
      }
      stmt.run(...((args ?? []) as BindValue[]));
      return { rows: [], rowCount: db.changes };
    },
    transaction: (fn) => {
      db.exec("BEGIN");
      const out = fn(executor);
      db.exec("COMMIT");
      return out;
    },
  };
  return { db, rows, executor };
}

const meter = { keys: 0, points: 0, calls: 0 };
function metered(inner: ProtocolInterfaceNode): ProtocolInterfaceNode {
  return {
    receive: (o) => inner.receive(o),
    async read<T = unknown>(locators: string[]) {
      meter.calls++;
      const out = await inner.read<T>(locators);
      for (const [locator, answer] of out) {
        if (!locator.includes("?")) meter.points++;
        else if (Array.isArray(answer)) {
          meter.keys += answer.filter((k) => typeof k === "string").length;
        }
      }
      return out;
    },
    observe: (l, s) => inner.observe(l, s),
    status: () => inner.status(),
  };
}

// Searches, picked from the corpus as it is now.
const now = new Map(corpus.map(([uri, p]) => [uri, p]));
for (const [uri, p] of rewrites) now.set(uri, p);
const df = new Map<string, number>();
for (const [uri, p] of now) {
  for (const w of words(jsonText(uri, p)!)) df.set(w, (df.get(w) ?? 0) + 1);
}
const byDf = [...df.entries()].sort((a, b) => b[1] - a[1]);
const near = (n: number) =>
  byDf.reduce((best, e) =>
    Math.abs(e[1] - n) < Math.abs(best[1] - n) ? e : best
  )[0];
const dense = byDf[0][0];
const medium = near(RECORDS / 20);
const medium2 =
  byDf.find(([w, n]) =>
    w !== medium && n < RECORDS / 10 && n > RECORDS / 40
  )![0];
const rare = near(3);
const truth = (search: string) =>
  [...now].filter(([uri, p]) => matches(jsonText(uri, p)!, search)).length;

type Search = [name: string, search: string, limit: number | undefined];
const SEARCHES: Search[] = [
  ["rare word", rare, undefined],
  ["no match", "zqxj", undefined],
  ["typo of a dense word", dense + "zq", undefined],
  ["2 letters, limit=20", medium.slice(0, 2), 20],
  ["2 letters", medium.slice(0, 2), undefined],
  ["dense word, limit=20", dense, 20],
  ["1 letter, limit=20", dense.slice(0, 1), 20],
  ["medium word", medium, undefined],
  ["two medium words", `${medium} ${medium2}`, undefined],
];

async function build(heads: number[], wordLists: boolean) {
  const { db, rows, executor } = sqlite();
  const store = new SqliteStore("t", executor);
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  const client = new SaveClient(mapToBytes, BYTES_ENTITY, store);
  const layout = layoutOf(heads, wordLists);
  const writer = indexing(client, { ...layout, textOf: jsonText });
  const encoder = new TextEncoder();
  const bytes = (o: Output[]): Output[] =>
    o.map(([u, p]) => [u, encoder.encode(JSON.stringify(p))]);
  for (let i = 0; i < corpus.length; i += 500) {
    await writer.receive(bytes(corpus.slice(i, i + 500)));
  }
  for (let i = 0; i < rewrites.length; i += 500) {
    await writer.receive(bytes(rewrites.slice(i, i + 500)));
  }
  const ask = async ([, search, limit]: Search, firstPage = 4) => {
    const reader = postingSearch(metered(client), {
      ...layout,
      keys: nodeKeys,
      page: 256,
      firstPage,
    });
    Object.assign(meter, { keys: 0, points: 0, calls: 0 });
    rows.n = 0;
    const [[, answer]] = await reader.read<unknown[]>([
      `${NOTES}{id}?search=${encodeURIComponent(search)}${
        limit === undefined ? "" : `&limit=${limit}`
      }`,
    ]);
    const got = limit === undefined ? answer.length : answer.length - 1;
    const want = truth(search);
    if (limit === undefined ? got !== want : got !== Math.min(limit, want)) {
      throw new Error(`${search}: ${got} found, ${want} true`);
    }
    return { ...meter, want };
  };
  return { ask, close: () => db.close() };
}

// ── 2. keys + leaves read per search ────────────────────────────────

const table: string[][] = SEARCHES.map(([name, search]) => [
  `${name} (\`${search}\`)`,
  String(truth(search)),
]);
for (const [, heads, wordLists] of LAYOUTS) {
  const { ask, close } = await build(heads, wordLists);
  for (const [i, s] of SEARCHES.entries()) {
    const m = await ask(s);
    table[i].push(`${m.keys} + ${m.points}`);
  }
  close();
}
console.log("\nKeys + leaves read per search (each is one store row read)\n");
console.log(`| search | matches | ${LAYOUTS.map(([n]) => n).join(" | ")} |`);
console.log(`|---|---|${LAYOUTS.map(() => "---").join("|")}|`);
for (const row of table) console.log(`| ${row.join(" | ")} |`);

// ── 3. round trips against keys ─────────────────────────────────────

{
  const { ask, close } = await build([1, 2, 3], true);
  const firsts = [1, 4, 16, 64];
  console.log(
    "\nRound trips / keys + leaves, heads 1,2,3 + words, by first page\n",
  );
  console.log(
    `| search | ${firsts.map((f) => `first page ${f}`).join(" | ")} |`,
  );
  console.log(`|---|${firsts.map(() => "---").join("|")}|`);
  for (const s of SEARCHES) {
    const cells: string[] = [];
    for (const f of firsts) {
      const m = await ask(s, f);
      cells.push(`${m.calls} / ${m.keys + m.points}`);
    }
    console.log(`| ${s[0]} | ${cells.join(" | ")} |`);
  }
  close();
}
console.log(`\nA scan reads ${RECORDS} records for every search.`);
