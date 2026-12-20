/**
 * What postings cost, measured: rows written per record, and keys and
 * rows read per search, on 10,000 records of 10 to 60 words drawn from a
 * vocabulary with a long tail. A scan reads every record in scope.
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

// ── rows written ────────────────────────────────────────────────────

const written: string[] = [];
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
for (
  const [heads, wordLists] of [
    [[1], false],
    [[1], true],
    [[1, 2], false],
    [[1, 2], true],
    [[1, 2, 3], false],
    [[1, 2, 3], true],
    [[1, 2, 4], true],
    [[1, 2, 3, 4], false],
    [[1, 2, 3, 5, 8], false],
    [range(64), false],
  ] as [number[], boolean][]
) {
  const c = compileLayout(layoutOf(heads, wordLists));
  let rows = 0;
  let again = 0;
  const leaves = new Map<string, string[]>();
  for (const [uri, payload] of corpus) {
    const text = jsonText(uri, payload)!;
    rows += indexRecord(c, uri, text, null).outputs.length;
    leaves.set(uri, words(text));
  }
  for (const [uri, payload] of rewrites) {
    again += indexRecord(c, uri, jsonText(uri, payload), {
      words: leaves.get(uri)!,
    }).outputs.length;
  }
  written.push(
    `| ${heads.length > 8 ? "1..64" : heads.join(",")} | ${
      wordLists ? "yes" : "no"
    } | ${(rows / corpus.length).toFixed(1)} | ${
      (again / rewrites.length).toFixed(1)
    } |`,
  );
}
const wordsPer = corpus.reduce(
  (n, [uri, p]) => n + words(jsonText(uri, p)!).length,
  0,
) / corpus.length;
console.log(
  `\n${corpus.length} records, ${wordsPer.toFixed(1)} distinct words each\n`,
);
console.log(
  "| heads | word lists | rows written per record | per rewrite (leaf known) |",
);
console.log("|---|---|---|---|");
for (const line of written) console.log(line);

// ── keys and rows read ──────────────────────────────────────────────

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
const long = byDf.find(([w, n]) => w.length >= 7 && n > RECORDS / 50)![0];
const SEARCHES: [string, string][] = [
  ["dense word", dense],
  ["medium word", medium],
  ["rare word", rare],
  ["no match, rare start", "zqxj"],
  ["no match, dense start", dense + "zq"],
  ["two medium words", `${medium} ${medium2}`],
  ["dense + rare", `${dense} ${rare}`],
  ["1-letter prefix", dense.slice(0, 1)],
  ["2-letter prefix", medium.slice(0, 2)],
  ["5-letter prefix", long.slice(0, 5)],
];
const truth = (search: string) =>
  [...now].filter(([uri, p]) => matches(jsonText(uri, p)!, search)).length;

for (
  const [heads, wordLists] of [
    [[1, 2], true],
    [[1, 2, 3], false],
    [[1, 2, 3], true],
    [[1, 2, 4], true],
    [[1, 2, 3, 5, 8], false],
  ] as [number[], boolean][]
) {
  const { db, rows, executor } = sqlite();
  const store = new SqliteStore("t", executor);
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  const client = new SaveClient(mapToBytes, BYTES_ENTITY, store);
  const layout = layoutOf(heads, wordLists);
  const writer = indexing(client, { ...layout, textOf: jsonText });
  const encoder = new TextEncoder();
  const bytes = (o: Output[]): Output[] =>
    o.map(([u, p]) => [u, encoder.encode(JSON.stringify(p))]);
  const started = performance.now();
  for (let i = 0; i < corpus.length; i += 500) {
    await writer.receive(bytes(corpus.slice(i, i + 500)));
  }
  for (let i = 0; i < rewrites.length; i += 500) {
    await writer.receive(bytes(rewrites.slice(i, i + 500)));
  }
  const [[, count]] = await client.read<number>([
    "mutable://app/accounts/a1/.search/notes/**?fn=count",
  ]);
  const reader = postingSearch(metered(client), { ...layout, keys: nodeKeys });
  console.log(
    `\nheads ${heads.join(",")}${
      wordLists ? " and word lists" : ""
    }: ${count} index rows, written in ${
      ((performance.now() - started) / 1000).toFixed(1)
    }s\n`,
  );
  console.log(
    "| search | matches | keys | leaves+records | sqlite rows | round trips | keys (limit=20) | leaves+records (limit=20) | sqlite rows (limit=20) | round trips (limit=20) |",
  );
  console.log("|---|---|---|---|---|---|---|---|---|---|");
  for (const [name, search] of SEARCHES) {
    const cells: string[] = [];
    let got = 0;
    for (const limit of ["", "&limit=20"]) {
      Object.assign(meter, { keys: 0, points: 0, calls: 0 });
      rows.n = 0;
      const [[, answer]] = await reader.read<unknown[]>([
        `${NOTES}{id}?search=${encodeURIComponent(search)}${limit}`,
      ]);
      if (limit === "") got = answer.length;
      cells.push(
        `${meter.keys} | ${meter.points} | ${rows.n} | ${meter.calls}`,
      );
    }
    const want = truth(search);
    if (got !== want) throw new Error(`${search}: ${got} found, ${want} true`);
    console.log(`| ${name} (\`${search}\`) | ${got} | ${cells.join(" | ")} |`);
  }
  db.close();
}
console.log(`\nA scan reads ${RECORDS} records for every search.`);
