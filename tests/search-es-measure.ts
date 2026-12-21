/**
 * What `elasticsearchSearch` costs, measured against a real cluster, on
 * about 10,000 notes across many owners, one owner holding 2,000 of them:
 *
 *   1. wall time per search (p50 and p95 over many runs) for an absent
 *      word, a rare word, a dense word with `limit=20`, and a word rare
 *      for this owner but dense for the others; URIs only, and rows
 *      (`format=records`: the engine, then the store);
 *   2. what the engine examined: documents its top-level query iterated
 *      (profile API) and documents matching it (`hits.total`);
 *   3. the index's size (`_cat/indices`);
 *   4. ms per record written, in bulk and one at a time.
 *
 * Each is measured twice: on an index sorted on `uri` (what
 * `provisionElasticsearchSearch` makes) and on one that is not. On the
 * sorted index, each search is also asked in the ranked orders
 * (`x-order=relevance`, `x-order=recent`) beside URI order, with the same
 * limit, to show what ranking costs. Each note carries an `updatedAt` that
 * is its time and not its text.
 *
 *     podman run -d --name b3nd-search-es -p 127.0.0.1:9200:9200 \
 *       -e discovery.type=single-node -e xpack.security.enabled=false \
 *       -e ES_JAVA_OPTS="-Xms512m -Xmx512m" \
 *       docker.elastic.co/elasticsearch/elasticsearch:8.15.0
 *     B3ND_ES_URL=http://localhost:9200 deno run -A tests/search-es-measure.ts [records] [runs]
 *
 * `B3ND_ES_INDEX_PREFIX` names the indexes on a shared cluster.
 */

import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../src/clients/mod.ts";
import { BYTES_ENTITY } from "../src/entity.ts";
import { MemoryStore } from "../src/memory/mod.ts";
import {
  elasticsearchSearch,
  elasticsearchSearchIndexBody,
} from "../src/search/elasticsearch.ts";
import {
  jsonText as anyJsonText,
  matches,
  type TextOf,
  type TimeOf,
  words,
} from "../src/search/text.ts";
import { fetchExecutor } from "./helpers/elasticsearch-search-executor.ts";

const ES_URL = Deno.env.get("B3ND_ES_URL");
if (!ES_URL) {
  console.error("Set B3ND_ES_URL (e.g. http://localhost:9200)");
  Deno.exit(1);
}
const RECORDS = Number(Deno.args[0] ?? 10_000);
const RUNS = Number(Deno.args[1] ?? 100);
const PREFIX = Deno.env.get("B3ND_ES_INDEX_PREFIX") ?? "b3nd-search-";

/** A note's text: its title and body, not its time. */
const jsonText: TextOf = (uri, payload) => {
  const value = JSON.parse(new TextDecoder().decode(payload as Uint8Array));
  return anyJsonText(uri, { title: value.title, body: value.body });
};
/** A note's time: its `updatedAt`. */
const timeOf: TimeOf = (_uri, payload) =>
  JSON.parse(new TextDecoder().decode(payload as Uint8Array)).updatedAt ??
    null;
const plainText = (p: unknown) => {
  const { title, body } = p as { title: string; body: string };
  return `${title} ${body}`;
};
const OWN = 2_000;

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
vocab.map((_, i) => 1 / Math.pow(i + 1, 1.05)).reduce(
  (sum, w, i) => (cumulative[i] = sum + w),
  0,
);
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
const sentence = (n: number) => Array.from({ length: n }, draw).join(" ");

// A word the other owners say often and this owner says three times.
const ELSEWHERE = "quorvex";
const ME = "mutable://app/orgs/acme/u0/notes/";
const corpus: Output[] = [];
for (let i = 0; i < OWN; i++) {
  corpus.push([`${ME}${String(i).padStart(5, "0")}`, {
    title: sentence(3),
    body: sentence(6 + Math.floor(random() * 20)) +
      (i % 700 === 5 ? ` ${ELSEWHERE}` : ""),
    updatedAt: 1_700_000_000_000 + ((i * 7919) % 100_000) * 1000,
  }]);
}
for (let i = 0; corpus.length < RECORDS; i++) {
  const org = `o${i % 25}`;
  const account = `u${1 + (i % 400)}`;
  corpus.push([`mutable://app/orgs/${org}/${account}/notes/${i}`, {
    title: sentence(3),
    body: sentence(6 + Math.floor(random() * 20)) +
      (random() < 0.4 ? ` ${ELSEWHERE}` : ""),
    updatedAt: 1_700_000_000_000 + ((i * 7919) % 100_000) * 1000,
  }]);
}

// Searches, picked from what this owner says.
const mine = corpus.slice(0, OWN);
const df = new Map<string, number>();
for (const [, p] of mine) {
  for (const w of words(plainText(p))) df.set(w, (df.get(w) ?? 0) + 1);
}
const byDf = [...df.entries()].sort((a, b) => b[1] - a[1]);
const dense = byDf[0][0];
const rare = byDf.find(([w, n]) => n === 3 && w.length >= 5)![0];
const truth = (search: string) =>
  mine.filter(([, p]) => matches(plainText(p), search)).length;
const everywhere = (search: string) =>
  corpus.filter(([, p]) => matches(plainText(p), search)).length;

type Kind = [name: string, search: string, limit: number | undefined];
const KINDS: Kind[] = [
  ["absent word", "zqxjv", undefined],
  ["rare word", rare, undefined],
  ["dense word, limit=20", dense, 20],
  ["rare here, dense elsewhere", ELSEWHERE, undefined],
];

const executor = fetchExecutor(ES_URL);
const encoder = new TextEncoder();
const bytes = (o: Output[]): Output[] =>
  o.map(([u, p]) => [u, encoder.encode(JSON.stringify(p))]);

const store = new MemoryStore();
await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
const client: ProtocolInterfaceNode = new SaveClient(
  mapToBytes,
  BYTES_ENTITY,
  store,
);
await client.receive(bytes(corpus));

const percentile = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
const ms = (x: number) => x.toFixed(2);

interface Profiled {
  iterated: number;
  matching: number;
  took: number;
}

/** Sum the top-level query's iterations over every shard and segment. */
function iterated(profile: unknown): number {
  let n = 0;
  const shards = (profile as {
    shards: {
      searches: {
        query: { breakdown: Record<string, number> }[];
      }[];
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

async function measure(sorted: boolean) {
  const index = `${PREFIX}measure-${sorted ? "sorted" : "unsorted"}`;
  await executor.deleteIndex(index);
  const body = elasticsearchSearchIndexBody() as {
    settings: Record<string, unknown>;
  };
  if (!sorted) body.settings = {};
  await executor.createIndex(index, body);
  const search = elasticsearchSearch({
    executor,
    index,
    store: client,
    textOf: jsonText,
    covers: () => true,
    timeOf,
    refresh: "wait_for",
    page: 256,
    deadlineMs: 60_000,
  });

  // ── writes ──
  const batch = 500;
  const bulkStart = performance.now();
  for (let i = 0; i < corpus.length; i += batch) {
    const results = await search.receive(bytes(corpus.slice(i, i + batch)));
    if (!results.every((r) => r.accepted)) throw new Error("not accepted");
  }
  const bulkMs = (performance.now() - bulkStart) / corpus.length;

  // The same records again, in bulk, not waiting to be searchable: what
  // indexing costs without the refresh wait.
  const quick = elasticsearchSearch({
    executor,
    index,
    textOf: jsonText,
    covers: () => true,
    timeOf,
    refresh: false,
    page: 256,
    deadlineMs: 60_000,
  });
  let t = performance.now();
  for (let i = 0; i < corpus.length; i += batch) {
    await quick.receive(bytes(corpus.slice(i, i + batch)));
  }
  const bulkQuickMs = (performance.now() - t) / corpus.length;

  const singles = corpus.slice(0, 200);
  t = performance.now();
  for (const o of singles) await quick.receive(bytes([o]));
  const singleMs = (performance.now() - t) / singles.length;
  const waited = corpus.slice(200, 220);
  t = performance.now();
  for (const o of waited) await search.receive(bytes([o]));
  const waitedMs = (performance.now() - t) / waited.length;
  await executor.request("POST", `/${index}/_refresh`);
  await executor.request("POST", `/${index}/_flush`);

  const size = async () => {
    const [cat] = await executor.request(
      "GET",
      `/_cat/indices/${index}?format=json&bytes=b`,
    ) as { "store.size": string; "docs.count": string }[];
    return cat;
  };
  const cat = await size();

  // ── searches ──
  const rows: string[] = [];
  for (const [name, words, limit] of KINDS) {
    const base = `${ME}{id}?search=${encodeURIComponent(words)}${
      limit === undefined ? "" : `&limit=${limit}`
    }`;
    const want = truth(words);
    const cells: string[] = [];
    for (const locator of [base, `${base}&format=records`]) {
      const [[, check]] = await search.read<unknown[]>([locator]);
      const got = limit === undefined ? check.length : check.length - 1;
      if (got !== (limit === undefined ? want : Math.min(limit, want))) {
        throw new Error(`${locator}: ${got} found, ${want} true`);
      }
      for (let i = 0; i < 10; i++) await search.read([locator]);
      const times: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        const t0 = performance.now();
        await search.read([locator]);
        times.push(performance.now() - t0);
      }
      cells.push(
        `${ms(percentile(times, 0.5))} / ${ms(percentile(times, 0.95))}`,
      );
    }

    // What the engine did for the URIs-only search, as asked.
    executor.extra = { profile: true };
    await search.read([base]);
    const p: Profiled = {
      iterated: executor.last.reduce((n, r) => n + iterated(r.profile), 0),
      matching: 0,
      took: executor.last.reduce((n, r) => n + (r.took ?? 0), 0),
    };
    executor.extra = { track_total_hits: true };
    await search.read([base]);
    p.matching = executor.last[0].hits?.total?.value ?? -1;
    executor.extra = {};
    rows.push(
      `| ${name} (\`${words}\`) | ${want} | ${everywhere(words)} | ${
        cells.join(" | ")
      } | ${p.iterated} | ${p.matching} | ${p.took} |`,
    );
  }

  // The same searches in each order, URIs only, with the same limits.
  const ordered: string[] = [];
  for (const [name, words, limit] of sorted ? KINDS : []) {
    for (const order of ["uri", "relevance", "recent"] as const) {
      const locator = `${ME}{id}?search=${encodeURIComponent(words)}${
        limit === undefined ? "" : `&limit=${limit}`
      }${order === "uri" ? "" : `&x-order=${order}`}`;
      const [[, check]] = await search.read<unknown[]>([locator]);
      const got = limit === undefined ? check.length : check.length - 1;
      const want = truth(words);
      if (got !== (limit === undefined ? want : Math.min(limit, want))) {
        throw new Error(`${locator}: ${got} found, ${want} true`);
      }
      for (let i = 0; i < 10; i++) await search.read([locator]);
      const times: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        const t0 = performance.now();
        await search.read([locator]);
        times.push(performance.now() - t0);
      }
      executor.extra = { profile: true };
      executor.seen = [];
      await search.read([locator]);
      const it = executor.seen.reduce((n, r) => n + iterated(r.profile), 0);
      const rounds = executor.seen.length;
      executor.extra = {};
      ordered.push(
        `| ${name} | ${order} | ${want} | ${it} | ${rounds} | ${
          ms(percentile(times, 0.5))
        } | ${ms(percentile(times, 0.95))} |`,
      );
    }
  }

  // A batch of the four, one read.
  const batchLocators = KINDS.map(([, w, l]) =>
    `${ME}{id}?search=${encodeURIComponent(w)}${l ? `&limit=${l}` : ""}`
  );
  const batchTimes: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    await search.read(batchLocators);
    batchTimes.push(performance.now() - t0);
  }

  console.log(
    `\n### Index ${sorted ? "sorted on uri" : "not sorted"}: ${
      cat["docs.count"]
    } docs, ${
      (Number(cat["store.size"]) / 1e6).toFixed(2)
    } MB as written, every record rewritten once\n`,
  );
  console.log(
    `Writes: ${ms(bulkMs)} ms/record in bulks of ${batch} (refresh=wait_for); ${
      ms(bulkQuickMs)
    } ms/record rewritten in bulks of ${batch} (refresh=false); ${
      ms(singleMs)
    } ms/record one at a time (refresh=false); ${
      ms(waitedMs)
    } ms/record one at a time (refresh=wait_for)\n`,
  );
  console.log(
    `| search | matches here | matches anywhere | URIs ms p50 / p95 | rows ms p50 / p95 | docs iterated | docs matching the query | took ms (profiled) |`,
  );
  console.log("|---|---|---|---|---|---|---|---|");
  for (const row of rows) console.log(row);
  if (ordered.length > 0) {
    console.log(
      `\nBy order, URIs only:\n\n| search | order | matches here | docs iterated | engine searches | p50 ms | p95 ms |`,
    );
    console.log("|---|---|---|---|---|---|---|");
    for (const row of ordered) console.log(row);
  }
  console.log(
    `\nAll four in one read (one _msearch): ${
      ms(percentile(batchTimes, 0.5))
    } / ${ms(percentile(batchTimes, 0.95))} ms p50 / p95`,
  );
  // The size above may still hold what the rewrite left behind; merged to
  // one segment, it does not.
  await executor.request(
    "POST",
    `/${index}/_forcemerge?max_num_segments=1`,
  );
  await executor.request("POST", `/${index}/_refresh`);
  await executor.request("POST", `/${index}/_flush`);
  const merged = await size();
  console.log(
    `Merged to one segment: ${
      (Number(merged["store.size"]) / 1e6).toFixed(2)
    } MB (${
      (Number(merged["store.size"]) / Number(merged["docs.count"])).toFixed(0)
    } bytes per record)`,
  );
  await executor.deleteIndex(index);
}

console.log(
  `${corpus.length} records, ${OWN} of them one owner's; ${RUNS} runs per search after 10 to warm up`,
);
await measure(true);
await measure(false);
