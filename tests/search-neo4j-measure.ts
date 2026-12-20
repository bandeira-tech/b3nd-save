/**
 * What the Neo4j search node costs, measured against a real Neo4j, on
 * about 10,000 records of 10 to 60 words drawn from a vocabulary with a
 * long tail, kept under many owners:
 *
 *   1. ms per record written (store, then the search node);
 *   2. per kind of search: wall time p50 and p95 over many runs, URIs
 *      only and with rows (`format=records`, read from the store), and
 *      the db hits Neo4j's `PROFILE` reports for every round;
 *   3. a batch of searches, one per owner, against the same searches
 *      asked one at a time;
 *   4. the size of the graph and of the files it is kept in;
 *   5. each kind of search in URI order and in the ranked orders
 *      (`x-order=relevance`, `x-order=recent`), URIs only, same limits.
 *
 * Each record carries an `updatedAt`, its time and not its text.
 *
 * It wipes the database it is pointed at. Neo4j Community has no
 * `db.checkpoint()`, and what a store's files hold is only written out at
 * a checkpoint, so with `--checkpoint` it restarts the container (a clean
 * stop checkpoints) before it reads their size, at the start and at the
 * end.
 *
 *     B3ND_NEO4J_URL=http://localhost:7474 deno run -A tests/search-neo4j-measure.ts [records] [runs] [--checkpoint]
 */

import type { Output } from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../src/clients/mod.ts";
import { BYTES_ENTITY } from "../src/entity.ts";
import { MemoryStore } from "../src/memory/mod.ts";
import {
  type Neo4jExecutor,
  neo4jSearch,
  provisionNeo4jSearch,
} from "../src/search/neo4j.ts";
import {
  matches,
  type TextOf,
  type TimeOf,
  words,
} from "../src/search/text.ts";
import { neo4jHttp } from "./helpers/neo4j-http.ts";

const URL = Deno.env.get("B3ND_NEO4J_URL") ?? "http://localhost:7474";
const CONTAINER = Deno.env.get("B3ND_NEO4J_CONTAINER") ?? "b3nd-search-neo4j";
const args = Deno.args.filter((a) => !a.startsWith("--"));
const RECORDS = Number(args[0] ?? 10_000);
const RUNS = Number(args[1] ?? 60);
const CHECKPOINT = Deno.args.includes("--checkpoint");
const WARM = 20;

const decoder = new TextDecoder();
const valueOf = (p: unknown) =>
  (p instanceof Uint8Array ? JSON.parse(decoder.decode(p)) : p) as {
    body: string;
    updatedAt: number;
  };
/** A record's text: its body, not its time. */
const jsonText: TextOf = (_uri, p) => valueOf(p).body;
const timeOf: TimeOf = (_uri, p) => valueOf(p).updatedAt;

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

// The vocabulary of `postings-measure.ts`: syllable words, by Zipf rank.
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
const cumulative: number[] = [];
vocab.map((_, i) => 1 / Math.pow(i + 1, 1.05))
  .reduce((sum, w, i) => (cumulative[i] = sum + w), 0);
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

// One owner holds a fifth of the records; the rest share the others.
// `kwarg` is said by half the records of everyone but the big owner, and
// by two of the big owner's: rare for that owner, dense for the others.
const OWNERS = 41;
const BIG = "o00";
const SHARED = "kwarg";
const owner = (i: number) =>
  i < RECORDS / 5 ? BIG : `o${String(1 + (i % (OWNERS - 1))).padStart(2, "0")}`;
const corpus: Output[] = [];
let bigSeen = 0;
for (let i = 0; i < RECORDS; i++) {
  const who = owner(i);
  let body = sentence();
  if (who === BIG ? bigSeen++ % 1000 === 7 : random() < 0.5) {
    body += ` ${SHARED}`;
  }
  corpus.push([
    `mutable://app/accounts/${who}/notes/${String(i).padStart(5, "0")}`,
    { body, updatedAt: 1_700_000_000_000 + ((i * 7919) % 100_000) * 1000 },
  ]);
}

const truth = (scope: string, search: string) =>
  corpus.filter(([uri, p]) =>
    uri.startsWith(scope) && matches(jsonText(uri, p)!, search)
  ).length;

// ── write ───────────────────────────────────────────────────────────

const http = neo4jHttp(URL);
await provisionNeo4jSearch(http);
await http.wipe();
const du = async (path: string) => {
  const out = await new Deno.Command("podman", {
    args: ["exec", CONTAINER, "du", "-sk", path],
  }).output();
  return Number(new TextDecoder().decode(out.stdout).split(/\s/)[0]) || NaN;
};
/** Restart the container, which checkpoints, and wait for it to answer. */
const checkpoint = async () => {
  if (!CHECKPOINT) return;
  await new Deno.Command("podman", { args: ["restart", CONTAINER] }).output();
  for (let i = 0; i < 120; i++) {
    try {
      await http.run("RETURN 1");
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error(`${CONTAINER} did not come back`);
};
await checkpoint();
const filesBefore = {
  db: await du("/data/databases/neo4j"),
  tx: await du("/data/transactions/neo4j"),
};

// Db hits, summed over every statement while `profiling` is on.
let profiling = false;
let dbHits = 0;
let rounds = 0;
const executor: Neo4jExecutor = {
  async run(cypher, params, options) {
    if (!profiling) return http.run(cypher, params, options);
    const run = await http.profile(cypher, params);
    dbHits += run.dbHits;
    rounds++;
    return run.rows;
  },
};

const memory = new MemoryStore();
await memory.provisionEntity(memory.entitySupport(BYTES_ENTITY));
const store = new SaveClient(mapToBytes, BYTES_ENTITY, memory);
const search = neo4jSearch({
  executor,
  space: "measure",
  covers: () => true,
  textOf: jsonText,
  timeOf,
  store,
  page: 256,
  deadlineMs: 60_000,
});

const encoder = new TextEncoder();
const bytes = (o: Output[]): Output<Uint8Array>[] =>
  o.map(([u, p]) => [u, encoder.encode(JSON.stringify(p))]);
const BATCH = 500;
let storeMs = 0;
let searchMs = 0;
for (let i = 0; i < corpus.length; i += BATCH) {
  const batch = bytes(corpus.slice(i, i + BATCH));
  let t = performance.now();
  await store.receive(batch);
  storeMs += performance.now() - t;
  t = performance.now();
  const results = await search.receive(batch);
  searchMs += performance.now() - t;
  if (!results.every((r) => r.accepted)) {
    throw new Error(JSON.stringify(results.find((r) => !r.accepted)));
  }
}
const wordsEach = corpus.reduce(
  (n, [u, p]) => n + words(jsonText(u, p)!).length,
  0,
) / corpus.length;
console.log(
  `\n${corpus.length} records under ${OWNERS} owners (${BIG}: ${
    RECORDS / 5
  }, others about ${Math.round(RECORDS * 0.8 / (OWNERS - 1))} each), ${
    wordsEach.toFixed(1)
  } distinct words each, written ${BATCH} at a time\n`,
);
console.log("| written | ms per record |");
console.log("|---|---|");
console.log(`| memory store | ${(storeMs / corpus.length).toFixed(3)} |`);
console.log(
  `| search node (Neo4j) | ${(searchMs / corpus.length).toFixed(3)} |`,
);

// ── search ──────────────────────────────────────────────────────────

const BIG_NOTES = `mutable://app/accounts/${BIG}/notes/`;
const df = new Map<string, number>();
for (const [uri, p] of corpus) {
  if (!uri.startsWith(BIG_NOTES)) continue;
  for (const w of words(jsonText(uri, p)!)) df.set(w, (df.get(w) ?? 0) + 1);
}
const globalDf = new Map<string, number>();
for (const [uri, p] of corpus) {
  for (const w of words(jsonText(uri, p)!)) {
    globalDf.set(w, (globalDf.get(w) ?? 0) + 1);
  }
}
const byDf = [...df.entries()].sort((a, b) => b[1] - a[1]);
const dense = byDf[0][0];
// Rare here and everywhere: three of the owner's records, few elsewhere.
const rare = byDf.filter(([w, n]) => n === 3 && (globalDf.get(w) ?? 0) <= 6)
  .sort((a, b) => (globalDf.get(a[0]) ?? 0) - (globalDf.get(b[0]) ?? 0))[0][0];

type Kind = [name: string, search: string, limit: number | undefined];
const KINDS: Kind[] = [
  ["absent word", "zqxjv", undefined],
  ["rare word", rare, undefined],
  ["dense word, limit=20", dense, 20],
  ["rare here, dense elsewhere", SHARED, undefined],
  ["rare here, dense elsewhere, limit=20", SHARED, 20],
];

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
const time = async (locator: string) => {
  const t = performance.now();
  const [[, answer]] = await search.read([locator]);
  return { ms: performance.now() - t, answer: answer as unknown[] };
};

console.log(
  `\nSearches under ${BIG_NOTES}{id} (${
    RECORDS / 5
  } records), ${RUNS} runs each after ${WARM} to warm; ms wall time from the caller, through HTTP\n`,
);
console.log(
  "| search | matches here / everywhere | rows answered | db hits | rounds | URIs p50 | URIs p95 | records p50 | records p95 |",
);
console.log("|---|---|---|---|---|---|---|---|---|");
for (const [name, words_, limit] of KINDS) {
  const base = `${BIG_NOTES}{id}?search=${encodeURIComponent(words_)}${
    limit === undefined ? "" : `&limit=${limit}`
  }`;
  const here = truth(BIG_NOTES, words_);
  const everywhere = truth("mutable://", words_);
  const uris = base;
  const records = `${base}&format=records`;
  profiling = true;
  dbHits = 0;
  rounds = 0;
  const { answer } = await time(uris);
  profiling = false;
  const answered = limit === undefined ? answer.length : answer.length - 1;
  if (answered !== (limit === undefined ? here : Math.min(limit, here))) {
    throw new Error(`${name}: ${answered} answered, ${here} true`);
  }
  const cells: string[] = [];
  // URIs and records taken in turn, so neither gets the warmer cache.
  for (let i = 0; i < WARM; i++) await time(i % 2 ? records : uris);
  const ms: [number[], number[]] = [[], []];
  for (let i = 0; i < RUNS; i++) {
    ms[0].push((await time(uris)).ms);
    ms[1].push((await time(records)).ms);
  }
  for (const m of ms) {
    cells.push(pct(m, 0.5).toFixed(1), pct(m, 0.95).toFixed(1));
  }
  console.log(
    `| ${name} (\`${words_}\`) | ${here} / ${everywhere} | ${answered} | ${dbHits} | ${rounds} | ${
      cells.join(" | ")
    } |`,
  );
}

// ── the same searches, by order ─────────────────────────────────────

console.log(
  "\nBy order, URIs only:\n\n| search | order | matches here | db hits | rounds | p50 | p95 |",
);
console.log("|---|---|---|---|---|---|---|");
for (const [name, words_, limit] of KINDS) {
  for (const order of ["uri", "relevance", "recent"] as const) {
    const locator = `${BIG_NOTES}{id}?search=${encodeURIComponent(words_)}${
      limit === undefined ? "" : `&limit=${limit}`
    }${order === "uri" ? "" : `&x-order=${order}`}`;
    const here = truth(BIG_NOTES, words_);
    profiling = true;
    dbHits = 0;
    rounds = 0;
    const { answer } = await time(locator);
    profiling = false;
    const answered = limit === undefined ? answer.length : answer.length - 1;
    if (answered !== (limit === undefined ? here : Math.min(limit, here))) {
      throw new Error(`${name} ${order}: ${answered} answered, ${here} true`);
    }
    for (let i = 0; i < WARM; i++) await time(locator);
    const ms: number[] = [];
    for (let i = 0; i < RUNS; i++) ms.push((await time(locator)).ms);
    console.log(
      `| ${name} | ${order} | ${here} | ${dbHits} | ${rounds} | ${
        pct(ms, 0.5).toFixed(1)
      } | ${pct(ms, 0.95).toFixed(1)} |`,
    );
  }
}

// ── a batch, one search per owner ───────────────────────────────────

{
  const owners = Array.from(
    { length: 10 },
    (_, i) => `o${String(1 + i).padStart(2, "0")}`,
  );
  const locators = owners.map((o) =>
    `mutable://app/accounts/${o}/notes/{id}?search=${
      encodeURIComponent(rare.slice(0, 3))
    }&limit=5`
  );
  const together: number[] = [];
  const alone: number[] = [];
  for (let i = 0; i < WARM; i++) await search.read(locators);
  for (let i = 0; i < RUNS; i++) {
    let t = performance.now();
    await search.read(locators);
    together.push(performance.now() - t);
    t = performance.now();
    for (const l of locators) await search.read([l]);
    alone.push(performance.now() - t);
  }
  profiling = true;
  dbHits = 0;
  rounds = 0;
  await search.read(locators);
  const batchHits = dbHits;
  const batchRounds = rounds;
  dbHits = 0;
  rounds = 0;
  for (const l of locators) await search.read([l]);
  profiling = false;
  console.log(
    `\n10 searches for \`${
      rare.slice(0, 3)
    }\`, limit=5, one per owner (an omnibar's batch)\n`,
  );
  console.log("| asked | round trips | db hits | p50 ms | p95 ms |");
  console.log("|---|---|---|---|---|");
  console.log(
    `| one read of 10 locators | ${batchRounds} | ${batchHits} | ${
      pct(together, 0.5).toFixed(1)
    } | ${pct(together, 0.95).toFixed(1)} |`,
  );
  console.log(
    `| 10 reads one at a time | ${rounds} | ${dbHits} | ${
      pct(alone, 0.5).toFixed(1)
    } | ${pct(alone, 0.95).toFixed(1)} |`,
  );
}

// ── size ────────────────────────────────────────────────────────────

const [counts] = await http.run(
  `CALL () { MATCH (d:Doc) RETURN count(d) AS docs }
   CALL () { MATCH (f:Folder) RETURN count(f) AS folders }
   CALL () { MATCH (w:Word) RETURN count(w) AS words }
   CALL () { MATCH ()-[s:SAYS]->() RETURN count(s) AS says }
   CALL () { MATCH ()-[h:HOLDS]->() RETURN count(h) AS holds }
   RETURN docs, folders, words, says, holds`,
);
await checkpoint();
const filesAfter = {
  db: await du("/data/databases/neo4j"),
  tx: await du("/data/transactions/neo4j"),
};
const payloadBytes = corpus.reduce(
  (n, [, p]) => n + encoder.encode(JSON.stringify(p)).length,
  0,
);
console.log("\nSize\n");
console.log(
  `- graph: ${counts.docs} Doc, ${counts.folders} Folder, ${counts.words} Word nodes; ${counts.says} SAYS, ${counts.holds} HOLDS edges`,
);
console.log(
  `- store files and indexes (/data/databases/neo4j)${
    CHECKPOINT ? ", checkpointed" : ", not checkpointed (pass --checkpoint)"
  }: ${filesBefore.db} KiB before, ${filesAfter.db} KiB after (${
    ((filesAfter.db - filesBefore.db) / 1024).toFixed(1)
  } MiB grown)`,
);
console.log(
  `- transaction logs (/data/transactions/neo4j): ${filesBefore.tx} KiB before, ${filesAfter.tx} KiB after`,
);
console.log(
  `- the records' payloads, as JSON: ${
    (payloadBytes / 1048576).toFixed(1)
  } MiB`,
);
