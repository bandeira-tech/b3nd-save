/**
 * What an omnibar's reads cost, for every way of answering a search, on
 * one fixture:
 *
 *   - 16,302 records under one org: one tenant's 5,000 searchable records
 *     (2,000 notes, 3,000 events) and 3,000 sibling leaves of its events
 *     that no search reads (text null), among 40 other members' 200 each
 *     (80 notes, 60 events, 60 sibling leaves) and 302 shared records.
 *     With `--org=typical`, every one of the 41 members holds what the
 *     tenant holds (328,302 records);
 *   - an omnibar sends one `read` per keystroke holding one search
 *     locator per grant, each with `limit=5`: the tenant's notes and
 *     events, the shared folder, a glob over the whole org, then other
 *     members' notes and events. Batches of 1, 5, 20 and 50 take the
 *     first 1, 5, 20 or 50 of those;
 *   - what is typed grows a letter at a time: a name, a topic then a
 *     name, a date, and a word rare in the tenant's records and dense in
 *     everyone else's (the graph's weak case);
 *   - per keystroke: wall time p50 and p95 over runs that type the whole
 *     sequence, rows answered, SQLite rows read (the store, and the index
 *     when it lives in SQLite), and what the engine examined where it
 *     says (Elasticsearch: docs its queries iterated, from the profile
 *     API; Neo4j: db hits, from `PROFILE`), and round trips.
 *
 * Every answer is checked against `matches` before it is timed.
 *
 * The SQLite strategies (scan, FTS5, postings) run in this process, as
 * they do inside a Durable Object. Elasticsearch and Neo4j are a local
 * network hop away, and read their rows from the same SQLite store.
 *
 *     B3ND_ES_URL=http://127.0.0.1:9200 B3ND_NEO4J_URL=http://127.0.0.1:7477 \
 *       deno run -A tests/search-omnibar-measure.ts [runs] \
 *       [--only=scan,fts5,fts5-prefixes,postings,elasticsearch,neo4j] [--batches=1,5,20,50] \
 *       [--json=<file>] [--org=typical] [--roles=name,topic,date,rare] [--reuse]
 *
 * A strategy whose URL is not set is skipped. The Elasticsearch index is
 * `omni-search-measure`, made and deleted here; the Neo4j database the URL
 * points at is wiped.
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
import { searchable } from "../src/search/scan.ts";
import { ftsSearch, provisionFtsSearch } from "../src/search/fts5.ts";
import { indexing, type PostingLayout } from "../src/search/postings.ts";
import { postingSearch } from "../src/search/posting-search.ts";
import {
  elasticsearchSearch,
  type ElasticsearchSearchExecutor,
  provisionElasticsearchSearch,
} from "../src/search/elasticsearch.ts";
import {
  type Neo4jExecutor,
  neo4jSearch,
  provisionNeo4jSearch,
} from "../src/search/neo4j.ts";
import { compareUris, parseSearchLocator } from "../src/search/locator.ts";
import {
  jsonText,
  matchesWords,
  type TextOf,
  words,
} from "../src/search/text.ts";
import { fetchExecutor } from "./helpers/elasticsearch-search-executor.ts";
import { neo4jHttp } from "./helpers/neo4j-http.ts";

const args = Deno.args.filter((a) => !a.startsWith("--"));
const flag = (name: string) =>
  Deno.args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const RUNS = Number(args[0] ?? 30);
const WARM = 3;
const ALL = [
  "scan",
  "fts5",
  "fts5-prefixes",
  "postings",
  "elasticsearch",
  "neo4j",
];
const ONLY = (flag("only") ?? ALL.join(",")).split(",");
const BATCHES = (flag("batches") ?? "1,5,20,50").split(",").map(Number);
const JSON_OUT = flag("json");
const REUSE = Deno.args.includes("--reuse");
const ES_URL = Deno.env.get("B3ND_ES_URL");
const NEO4J_URL = Deno.env.get("B3ND_NEO4J_URL");
const ES_INDEX = "omni-search-measure";
const LIMIT = 5;

// ── fixture ─────────────────────────────────────────────────────────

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

// Words made of syllables, drawn by Zipf rank, as in postings-measure.ts.
const ONSETS = ["", "b", "c", "d", "f", "g", "l", "m", "n", "p", "r", "s"]
  .concat(["t", "v", "br", "tr", "pl", "st", "ch"]);
const VOWELS = ["a", "e", "i", "o", "u", "ai", "ou"];
const CODAS = ["", "", "", "n", "r", "s", "l", "m"];
function syllables(n: number): string {
  let word = "";
  for (let i = 0; i < n; i++) {
    word += ONSETS[Math.floor(random() * ONSETS.length)] +
      VOWELS[Math.floor(random() * VOWELS.length)] +
      CODAS[Math.floor(random() * CODAS.length)];
  }
  return word;
}
function zipf(list: string[], exponent: number): () => string {
  const cumulative: number[] = [];
  list.map((_, i) => 1 / Math.pow(i + 1, exponent))
    .reduce((sum, w, i) => (cumulative[i] = sum + w), 0);
  const total = cumulative[cumulative.length - 1];
  return () => {
    const x = random() * total;
    let lo = 0;
    let hi = cumulative.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumulative[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    return list[lo];
  };
}
const topics = new Set<string>();
while (topics.size < 30_000) {
  const word = syllables(1 + Math.floor(random() * 4));
  if (word.length >= 2) topics.add(word);
}
const topic = zipf([...topics], 1.05);
// People's names: two or three syllables, capitalized, a few hundred.
const names = new Set<string>();
while (names.size < 400) {
  const name = syllables(2 + Math.floor(random() * 2));
  if (name.length >= 4) names.add(name[0].toUpperCase() + name.slice(1));
}
const person = zipf([...names], 0.9);
const sentence = (n: number) => Array.from({ length: n }, topic).join(" ");
const pad = (n: number, width: number) => String(n).padStart(width, "0");
const date = () =>
  `2026-${pad(1 + Math.floor(random() * 12), 2)}-${
    pad(1 + Math.floor(random() * 28), 2)
  }`;

/** A word nobody's topics start with ("q" starts none): rare here only. */
const ELSEWHERE = "quorvex";
const ORG = "mutable://app/orgs/o/";
const TENANT = "u00";
const OTHERS = 40;
const member = (i: number) => `u${pad(i, 2)}`;

const corpus: Output[] = [];
const elsewhere = (here: boolean, i: number) =>
  here ? i % 700 === 5 : random() < 0.5;
function addMember(
  who: string,
  notes: number,
  events: number,
  siblings: number,
) {
  const here = who === TENANT;
  for (let i = 0; i < notes; i++) {
    corpus.push([`${ORG}${who}/notes/n${pad(i, 5)}`, {
      title: `${person()} ${topic()} ${topic()}`,
      body: sentence(6 + Math.floor(random() * 20)) +
        (elsewhere(here, i) ? ` ${ELSEWHERE}` : ""),
      day: date(),
    }]);
  }
  for (let i = 0; i < events; i++) {
    corpus.push([`${ORG}${who}/events/e${pad(i, 5)}`, {
      title: `${topic()} ${topic()}`,
      with: person(),
      date: date(),
    }]);
    if (i < siblings) {
      corpus.push([`${ORG}${who}/events/e${pad(i, 5)}/seen`, {
        at: 1_780_000_000 + i,
      }]);
    }
  }
}
const TYPICAL = flag("org") === "typical";
addMember(TENANT, 2_000, 3_000, 3_000);
for (let i = 1; i <= OTHERS; i++) {
  if (TYPICAL) addMember(member(i), 2_000, 3_000, 3_000);
  else addMember(member(i), 80, 60, 60);
}
for (let i = 0; i < 302; i++) {
  corpus.push([`${ORG}shared/docs/d${pad(i, 4)}`, {
    title: sentence(4),
    body: sentence(10 + Math.floor(random() * 30)),
  }]);
}

/** What a record says: a sibling leaf says nothing a search reads. */
const textOf: TextOf = (uri, payload) =>
  uri.endsWith("/seen") ? null : jsonText(uri, payload);

const said = new Map<string, string[]>();
for (const [uri, p] of corpus) {
  const text = textOf(uri, p);
  if (text !== null) said.set(uri, words(text));
}
const sortedUris = [...said.keys()].sort(compareUris);

// ── what is typed ───────────────────────────────────────────────────

const tenantDf = new Map<string, number>();
for (const [uri, w] of said) {
  if (!uri.startsWith(`${ORG}${TENANT}/`)) continue;
  for (const x of w) tenantDf.set(x, (tenantDf.get(x) ?? 0) + 1);
}
const near = (pick: (w: string) => boolean, n: number) =>
  [...tenantDf].filter(([w]) => pick(w)).reduce((best, e) =>
    Math.abs(e[1] - n) < Math.abs(best[1] - n) ? e : best
  )[0];
const lowerNames = new Set([...names].map((n) => n.toLowerCase()));
const name = near((w) => lowerNames.has(w) && w.length >= 5, 40);
const subject = near(
  (w) => !lowerNames.has(w) && w.length >= 4 && w.length <= 6,
  30,
);
const nameOf = [...names].find((n) => n.toLowerCase() === name)!;
const other = [...names].find((n) =>
  n[0].toLowerCase() !== subject[0] && (tenantDf.get(n.toLowerCase()) ?? 0) > 20
)!;
const typing = (text: string) =>
  Array.from({ length: text.length }, (_, i) => text.slice(0, i + 1))
    .filter((t) => !t.endsWith(" ") && !t.endsWith("-"));

interface Sequence {
  role: string;
  keys: string[];
}
const ROLES = flag("roles")?.split(",");
const SEQUENCES: Sequence[] = [
  { role: "name", keys: typing(nameOf).slice(0, 5) },
  {
    role: "topic, then a name",
    keys: typing(`${subject} ${other.slice(0, 2)}`),
  },
  { role: "date", keys: typing("2026-03") },
  { role: "rare here, dense elsewhere", keys: typing(ELSEWHERE) },
].filter((s) => ROLES === undefined || ROLES.some((r) => s.role.startsWith(r)));

/** The grants of an omnibar, in the order a batch takes them. */
interface Shape {
  role: string;
  locator: (q: string) => string;
}
const search = (q: string) => `search=${encodeURIComponent(q)}&limit=${LIMIT}`;
const template = (role: string, path: string): Shape => ({
  role,
  locator: (q) => `${ORG}${path}/{id}?${search(q)}&format=records`,
});
const SHAPES: Shape[] = [
  template("tenant's notes", `${TENANT}/notes`),
  template("tenant's events", `${TENANT}/events`),
  template("shared folder", "shared/docs"),
  { role: "whole org (glob)", locator: (q) => `${ORG}**?fn=find&${search(q)}` },
];
for (let i = 1; SHAPES.length < 50; i++) {
  SHAPES.push(template("another member's notes", `${member(i)}/notes`));
  SHAPES.push(template("another member's events", `${member(i)}/events`));
}

/** The first `limit` URIs each locator should answer. */
const truthCache = new Map<string, string[]>();
function truth(locator: string): string[] {
  let got = truthCache.get(locator);
  if (got !== undefined) return got;
  const asked = parseSearchLocator(locator);
  got = [];
  // Every URI in scope is at or after `lower` and before `upper`.
  let lo = 0;
  let hi = sortedUris.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareUris(sortedUris[mid], asked.lower) < 0) lo = mid + 1;
    else hi = mid;
  }
  for (let k = lo; k < sortedUris.length; k++) {
    const uri = sortedUris[k];
    if (asked.upper !== null && compareUris(uri, asked.upper) >= 0) break;
    if (!asked.inScope(uri)) continue;
    if (!matchesWords(said.get(uri)!, asked.search)) continue;
    got.push(uri);
    if (got.length === LIMIT) break;
  }
  truthCache.set(locator, got);
  return got;
}
const urisOf = (answer: unknown): string[] =>
  (answer as unknown[]).slice(0, -1).map((row) =>
    typeof row === "string" ? row : (row as Output)[0]
  );

// ── SQLite, metered ─────────────────────────────────────────────────

interface Meter {
  rows: number;
  statements: number;
}
function sqlite() {
  const db = new Database(":memory:");
  const meter: Meter = { rows: 0, statements: 0 };
  const executor: SqliteExecutor = {
    query(sql: string, params?: unknown[]): SqliteExecutorResult {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql)) {
        const got = stmt.all(...((params ?? []) as BindValue[])) as Record<
          string,
          unknown
        >[];
        meter.rows += got.length;
        meter.statements++;
        return { rows: got, rowCount: got.length };
      }
      stmt.run(...((params ?? []) as BindValue[]));
      return { rows: [], rowCount: db.changes };
    },
    transaction: (fn) => {
      db.exec("BEGIN");
      try {
        const out = fn(executor);
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  return { db, meter, executor };
}
const encoder = new TextEncoder();
const bytes = (o: Output[]): Output[] =>
  o.map(([u, p]) => [u, encoder.encode(JSON.stringify(p))]);

async function storeOn(
  executor: SqliteExecutor,
): Promise<ProtocolInterfaceNode> {
  const store = new SqliteStore("t", executor);
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  return new SaveClient(mapToBytes, BYTES_ENTITY, store);
}

// ── measuring ───────────────────────────────────────────────────────

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};

interface Cell {
  strategy: string;
  batch: number;
  role: string;
  typed: string;
  p50: number;
  p95: number;
  rows: number;
  sqliteRows: number;
  rounds: number;
  engine: number | null;
}
const cells: Cell[] = [];

interface Subject {
  strategy: string;
  node: ProtocolInterfaceNode;
  /** SQLite rows read and statements run, since the last reset. */
  meter: Meter;
  /** Round trips to an engine beside the store, and what it examined. */
  engine?: {
    reset(): void;
    rounds(): number;
    /** One read with profiling on; what the engine examined. */
    profile(read: () => Promise<unknown>): Promise<number>;
  };
}

async function measure(s: Subject): Promise<void> {
  console.log(`\n### ${s.strategy}\n`);
  console.log(
    "| batch | typed | role | rows | SQLite rows read | round trips | engine examined | p50 ms | p95 ms |",
  );
  console.log("|---|---|---|---|---|---|---|---|---|");
  for (const batch of BATCHES) {
    const shapes = SHAPES.slice(0, batch);
    for (const seq of SEQUENCES) {
      const reads = seq.keys.map((q) => shapes.map((sh) => sh.locator(q)));
      // Checked and metered once per keystroke, before it is timed.
      const metered: Omit<Cell, "p50" | "p95">[] = [];
      for (const [k, locators] of reads.entries()) {
        s.meter.rows = 0;
        s.meter.statements = 0;
        s.engine?.reset();
        const out = await s.node.read(locators);
        let rows = 0;
        out.forEach(([locator, answer], i) => {
          const got = urisOf(answer);
          const want = truth(locators[i]);
          if (got.join("\n") !== want.join("\n")) {
            throw new Error(
              `${s.strategy}: ${locator} answered ${got.length} rows, not the ${want.length} true`,
            );
          }
          rows += got.length;
        });
        const cell = {
          strategy: s.strategy,
          batch,
          role: seq.role,
          typed: seq.keys[k],
          rows,
          sqliteRows: s.meter.rows,
          rounds: s.engine ? s.engine.rounds() : s.meter.statements,
          engine: s.engine
            ? await s.engine.profile(() => s.node.read(locators))
            : null,
        };
        metered.push(cell);
      }
      // Each run types the whole sequence, a read per keystroke.
      const times: number[][] = reads.map(() => []);
      for (let r = 0; r < WARM + RUNS; r++) {
        for (const [k, locators] of reads.entries()) {
          const t = performance.now();
          await s.node.read(locators);
          if (r >= WARM) times[k].push(performance.now() - t);
        }
      }
      metered.forEach((m, k) => {
        const cell = {
          ...m,
          p50: pct(times[k], 0.5),
          p95: pct(times[k], 0.95),
        };
        cells.push(cell);
        console.log(
          `| ${batch} | \`${cell.typed}\` | ${cell.role} | ${cell.rows} | ${cell.sqliteRows} | ${cell.rounds} | ${
            cell.engine ?? "–"
          } | ${cell.p50.toFixed(2)} | ${cell.p95.toFixed(2)} |`,
        );
      });
    }
  }
}

console.log(
  `${corpus.length} records under ${ORG}: ${TENANT} holds 2,000 notes, 3,000 events and 3,000 sibling leaves; ${OTHERS} others ${
    TYPICAL ? "as many" : "80 notes, 60 events, 60 sibling leaves"
  } each; 302 shared. Searchable: ${said.size}.`,
);
console.log(
  `Typed: ${
    SEQUENCES.map((s) => `${s.role}: ${s.keys.map((k) => `"${k}"`).join(" ")}`)
      .join("; ")
  }`,
);
console.log(
  `limit=${LIMIT} per locator; ${RUNS} runs typing each sequence after ${WARM} to warm`,
);

// ── the store every strategy reads rows from ─────────────────────────

const main = sqlite();
const client = await storeOn(main.executor);
for (let i = 0; i < corpus.length; i += 500) {
  await client.receive(bytes(corpus.slice(i, i + 500)));
}

if (ONLY.includes("scan")) {
  await measure({
    strategy: "scan (ordered SQLite store)",
    node: searchable(client, { textOf, ordered: true, page: 256 }),
    meter: main.meter,
  });
}

for (
  const [only, table, prefixes] of [
    ["fts5", "omni", []],
    ["fts5-prefixes", "omni_p", [1, 2, 3]],
  ] as const
) {
  if (!ONLY.includes(only)) continue;
  provisionFtsSearch(main.executor, table, {
    prefixes: [...prefixes],
    times: false,
  });
  const node = ftsSearch(client, {
    executor: main.executor,
    textOf,
    timeOf: null,
    scope: [ORG],
    table,
    receive: "index" as const,
    deadlineMs: 60_000,
    batch: 40,
    cost: null,
  });
  // Indexed as `receive` would: the store already holds the records, so
  // the node behind takes them again unchanged.
  for (let i = 0; i < corpus.length; i += 500) {
    await node.receive(bytes(corpus.slice(i, i + 500)));
  }
  await measure({
    strategy: `FTS5, scope tokens, prefixes [${prefixes.join(",")}]`,
    node,
    meter: main.meter,
  });
}

if (ONLY.includes("postings")) {
  const p = sqlite();
  const inner = await storeOn(p.executor);
  const layout: PostingLayout = {
    scope: "mutable://app/orgs/{org}/",
    root: "mutable://app/search/{org}/all",
    heads: [1, 2, 3],
    words: true,
  };
  const writer = indexing(inner, { ...layout, textOf });
  for (let i = 0; i < corpus.length; i += 500) {
    await writer.receive(bytes(corpus.slice(i, i + 500)));
  }
  await measure({
    strategy: "postings, heads 1,2,3 + words",
    node: postingSearch(inner, { ...layout, keys: nodeKeys, page: 256 }),
    meter: p.meter,
  });
}

if (ONLY.includes("elasticsearch")) {
  if (!ES_URL) console.log("\nElasticsearch skipped: B3ND_ES_URL is not set");
  else {
    const es = fetchExecutor(ES_URL);
    let rounds = 0;
    let iterated = 0;
    const executor: ElasticsearchSearchExecutor = {
      createIndex: es.createIndex,
      bulk: es.bulk,
      async msearch(index, bodies, options) {
        const out = await es.msearch(index, bodies, options);
        rounds++;
        for (const r of out) if (r.profile) iterated += iteratedBy(r.profile);
        return out;
      },
    };
    await es.deleteIndex(ES_INDEX);
    await provisionElasticsearchSearch(executor, ES_INDEX);
    const node = elasticsearchSearch({
      executor,
      index: ES_INDEX,
      textOf,
      covers: () => true,
      store: client,
      refresh: false,
      page: 256,
      deadlineMs: 60_000,
    });
    for (let i = 0; i < corpus.length; i += 500) {
      const results = await node.receive(bytes(corpus.slice(i, i + 500)));
      if (!results.every((r) => r.accepted)) throw new Error("not indexed");
    }
    await es.request("POST", `/${ES_INDEX}/_refresh`);
    await es.request("POST", `/${ES_INDEX}/_forcemerge?max_num_segments=1`);
    await es.request("POST", `/${ES_INDEX}/_refresh`);
    try {
      await measure({
        strategy: "Elasticsearch",
        node,
        meter: main.meter,
        engine: {
          reset: () => {
            rounds = 0;
            iterated = 0;
          },
          rounds: () => rounds,
          async profile(read) {
            iterated = 0;
            es.extra = { profile: true };
            try {
              await read();
            } finally {
              es.extra = {};
            }
            return iterated;
          },
        },
      });
    } finally {
      await es.deleteIndex(ES_INDEX);
    }
  }
}

/** Docs the top-level queries iterated, over every shard and segment. */
function iteratedBy(profile: unknown): number {
  let n = 0;
  const shards = (profile as {
    shards: {
      searches: { query: { breakdown: Record<string, number> }[] }[];
    }[];
  }).shards;
  for (const shard of shards) {
    for (const search of shard.searches) {
      for (const q of search.query) {
        n += (q.breakdown.next_doc_count ?? 0) +
          (q.breakdown.advance_count ?? 0);
      }
    }
  }
  return n;
}

if (ONLY.includes("neo4j")) {
  if (!NEO4J_URL) console.log("\nNeo4j skipped: B3ND_NEO4J_URL is not set");
  else {
    const http = neo4jHttp(NEO4J_URL);
    let profiling = false;
    let rounds = 0;
    let dbHits = 0;
    const executor: Neo4jExecutor = {
      async run(cypher, params, options) {
        rounds++;
        if (!profiling) return http.run(cypher, params, options);
        const run = await http.profile(cypher, params);
        dbHits += run.dbHits;
        return run.rows;
      },
    };
    await provisionNeo4jSearch(http);
    // `--reuse`: the graph holds this fixture already (a run before this
    // one wrote it, with this layout); measure without writing it again.
    if (!REUSE) await http.wipe();
    const node = neo4jSearch({
      executor,
      space: "omnibar",
      covers: () => true,
      textOf,
      store: client,
      page: 256,
      deadlineMs: 60_000,
    });
    for (let i = 0; !REUSE && i < corpus.length; i += 500) {
      const results = await node.receive(bytes(corpus.slice(i, i + 500)));
      if (!results.every((r) => r.accepted)) throw new Error("not written");
    }
    await measure({
      strategy: "Neo4j",
      node,
      meter: main.meter,
      engine: {
        reset: () => {
          rounds = 0;
        },
        rounds: () => rounds,
        async profile(read) {
          dbHits = 0;
          profiling = true;
          try {
            await read();
          } finally {
            profiling = false;
          }
          return dbHits;
        },
      },
    });
  }
}

// ── summary: p50 / p95 per strategy × batch × letters typed ─────────

const strategies = [...new Set(cells.map((c) => c.strategy))];
for (const seq of SEQUENCES) {
  console.log(
    `\n#### p50 / p95 ms, ${seq.role} (${
      seq.keys.map((k) => `\`${k}\``).join(", ")
    }); * marks p95 over 50 ms\n`,
  );
  console.log(
    `| strategy | batch | ${seq.keys.map((k) => `\`${k}\``).join(" | ")} |`,
  );
  console.log(`|---|---|${seq.keys.map(() => "---").join("|")}|`);
  for (const strategy of strategies) {
    for (const batch of BATCHES) {
      const row = seq.keys.map((typed) => {
        const c = cells.find((c) =>
          c.strategy === strategy && c.batch === batch &&
          c.role === seq.role && c.typed === typed
        );
        return c === undefined
          ? "–"
          : `${c.p50.toFixed(1)} / ${c.p95.toFixed(1)}${c.p95 > 50 ? "*" : ""}`;
      });
      console.log(`| ${strategy} | ${batch} | ${row.join(" | ")} |`);
    }
  }
}

if (JSON_OUT) {
  await Deno.writeTextFile(
    JSON_OUT,
    JSON.stringify({ records: corpus.length, runs: RUNS, cells }, null, 1),
  );
}
main.db.close();
