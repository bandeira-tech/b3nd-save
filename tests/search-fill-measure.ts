/**
 * What filling a new declaration's index costs when it covers a fifth of
 * the store: the arena's fifth app, measured alone.
 *
 *   - The store holds five apps' records, as many of each, laid out org
 *     first (`mutable://app/orgs/{org}/{space}/{app}/{id}`), so the five
 *     declarations share their literal prefix, `mutable://app/orgs/`. With
 *     `--layout=app` they are laid out app first
 *     (`mutable://app/{app}/{org}/{space}/{id}`), each under a prefix of
 *     its own.
 *   - Four apps are declared and filled first. Then the fifth is
 *     declared, and its fill is timed: from the first run to the run that
 *     answers `mark: null`, `--budget` records per run.
 *   - Per engine: wall time, records listed from the store, and what was
 *     sent to the engine (FTS5: rows written to its tables; Elasticsearch:
 *     `_bulk` index and delete operations, and the index's deleted docs
 *     after; Neo4j: rows sent to the graph).
 *
 * `--mode=before` measures the code before scoped fills (`feat/search` at
 * c7323b5): a fill lists every record under the prefix, Elasticsearch
 * takes a delete for each it does not cover, and Neo4j keeps one graph for
 * every declaration, so the new one is a sweep of the whole graph with
 * each record's text read through the declaration that covers it. Run it
 * from a checkout of that commit, with `--no-check` (its options lack
 * `covers` and `space`). `--mode=after` measures this code: each fill
 * reads its declaration's reach (`coversReach`), and Neo4j keeps a space
 * per declaration.
 *
 *     B3ND_ES_URL=http://127.0.0.1:9200 B3ND_NEO4J_URL=http://127.0.0.1:7474 \
 *       deno run -A tests/search-fill-measure.ts --mode=after [--records=50000] \
 *       [--layout=org|app] [--only=fts5,elasticsearch,neo4j] [--budget=500] \
 *       [--es-prefix=fill]
 *
 * An engine whose URL is not set is skipped. Elasticsearch indexes are
 * `<es-prefix>-*`, made and deleted here; the Neo4j database is wiped.
 */

import { type BindValue, Database } from "@db/sqlite";
import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../src/clients/mod.ts";
import { BYTES_ENTITY } from "../src/entity.ts";
import { SqliteStore } from "../src/sqlite/store.ts";
import type { SqliteExecutor } from "../src/sqlite/mod.ts";
import {
  backfillFts,
  ftsSearch,
  provisionFtsSearch,
} from "../src/search/fts5.ts";
import {
  backfillElasticsearchSearch,
  type ElasticsearchSearchExecutor,
  provisionElasticsearchSearch,
} from "../src/search/elasticsearch.ts";
import {
  backfillNeo4j,
  type Neo4jExecutor,
  neo4jSearch,
  provisionNeo4jSearch,
} from "../src/search/neo4j.ts";
import { interpret, type Interpreted } from "../src/search/declaration.ts";
import type { FollowBackfillResult } from "../src/search/follow.ts";
import type { TextOf } from "../src/search/text.ts";
import { fetchExecutor } from "./helpers/elasticsearch-search-executor.ts";
import { neo4jHttp } from "./helpers/neo4j-http.ts";

const flag = (name: string) =>
  Deno.args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const MODE = flag("mode");
if (MODE !== "before" && MODE !== "after") {
  throw new Error("--mode= is before or after");
}
const RECORDS = Number(flag("records") ?? 50_000);
const LAYOUT = flag("layout") ?? "org";
const ONLY = (flag("only") ?? "fts5,elasticsearch,neo4j").split(",");
const BUDGET = Number(flag("budget") ?? 500);
const ES_URL = Deno.env.get("B3ND_ES_URL");
const NEO4J_URL = Deno.env.get("B3ND_NEO4J_URL");
const ES_PREFIX = flag("es-prefix") ?? "fill";

// The reach of a declaration, in `--mode=after` only: the code before has
// no such module, so it is loaded when asked for.
type ReachModule = typeof import("../src/search/reach.ts");
const reach: ReachModule | null = MODE === "after"
  ? await import("../src/search/reach.ts")
  : null;

// ── fixture ─────────────────────────────────────────────────────────

let seed = 7;
const random = () => {
  seed = (seed * 1103515245 + 12345) >>> 0;
  return seed / 4294967296;
};
const WORDS = Array.from({ length: 4000 }, (_, i) => `w${i.toString(36)}x`);
const say = (n: number) =>
  Array.from({ length: n }, () => WORDS[Math.floor(random() ** 2 * 4000)])
    .join(" ");
const APPS = ["notes", "events", "contacts", "tasks", "bookmarks"];
const ORGS = 10;
const SPACES = 20;
const pad = (n: number, w: number) => String(n).padStart(w, "0");
const uriOf = (app: string, org: number, space: number, id: number) =>
  LAYOUT === "app"
    ? `mutable://app/${app}/o${pad(org, 2)}/s${pad(space, 2)}/${pad(id, 6)}`
    : `mutable://app/orgs/o${pad(org, 2)}/s${pad(space, 2)}/${app}/${
      pad(id, 6)
    }`;
const coversOf = (app: string) =>
  LAYOUT === "app"
    ? `mutable://app/${app}/{org}/{space}/{id}`
    : `mutable://app/orgs/{org}/{space}/${app}/{id}`;
const ROOT = "mutable://app/";

const corpus: Output[] = [];
for (let i = 0; i < RECORDS; i++) {
  const app = APPS[i % APPS.length];
  corpus.push([
    uriOf(
      app,
      Math.floor(i / APPS.length) % ORGS,
      Math.floor(i / (APPS.length * ORGS)) % SPACES,
      i,
    ),
    { title: say(3), body: say(8 + Math.floor(random() * 12)) },
  ]);
}
const declared: Interpreted[] = APPS.map((app) =>
  interpret({
    name: `fill.${app}`,
    version: 1,
    covers: [coversOf(app)],
    text: ["/title", "/body"],
  }, { decoders: {} })
);
const [newest] = declared.slice(-1);
const earlier = declared.slice(0, -1);

// ── the store ────────────────────────────────────────────────────────

const db = new Database(":memory:");
let rowsRead = 0;
let writes = 0;
const executor: SqliteExecutor = {
  query(sql, params) {
    const stmt = db.prepare(sql);
    if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql)) {
      const rows = stmt.all(...((params ?? []) as BindValue[])) as Record<
        string,
        unknown
      >[];
      rowsRead += rows.length;
      return { rows, rowCount: rows.length };
    }
    stmt.run(...((params ?? []) as BindValue[]));
    writes += db.changes;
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
const sqlite = new SqliteStore("t", executor);
await sqlite.provisionEntity(sqlite.entitySupport(BYTES_ENTITY));
const store: ProtocolInterfaceNode = new SaveClient(
  mapToBytes,
  BYTES_ENTITY,
  sqlite,
);
const encoder = new TextEncoder();
for (let i = 0; i < corpus.length; i += 1000) {
  await store.receive(
    corpus.slice(i, i + 1000).map(([u, p]) => [
      u,
      encoder.encode(JSON.stringify(p)),
    ]),
  );
}

/** Records the store listed, counted from the listings a fill reads. */
let listed = 0;
const counted: ProtocolInterfaceNode = {
  ...store,
  receive: (o) => store.receive(o),
  observe: (l, s) => store.observe(l, s),
  status: () => store.status(),
  async read<T = unknown>(locators: string[]) {
    const out = await store.read<T>(locators);
    for (const [, answer] of out) {
      if (Array.isArray(answer)) listed += Math.max(0, answer.length - 1);
    }
    return out;
  },
};

/** Fill one index to its end, a budget at a time. */
async function fill(
  run: (from: string | undefined) => Promise<FollowBackfillResult>,
): Promise<{ ms: number; runs: number; records: number; listed: number }> {
  listed = 0;
  const t = performance.now();
  let mark: string | null = null;
  let runs = 0;
  let records = 0;
  do {
    const result: FollowBackfillResult = await run(mark ?? undefined);
    mark = result.mark;
    records += result.records;
    runs++;
  } while (mark !== null);
  return { ms: performance.now() - t, runs, records, listed };
}

/** A fill over a declaration's reach, or over the whole root before. */
function over(
  d: Interpreted,
  one: (
    prefix: string,
    glob: string | undefined,
    from: string | undefined,
    budget: number,
  ) => Promise<FollowBackfillResult>,
) {
  return (from: string | undefined) =>
    reach === null ? one(ROOT, undefined, from, BUDGET) : reach.backfillReach(
      reach.coversReach(d.declaration.covers),
      { from, budget: BUDGET },
      (r, run) => one(r.prefix, r.glob, run.from, run.budget ?? BUDGET),
    );
}

interface Line {
  engine: string;
  ms: number;
  runs: number;
  listed: number;
  sent: string;
}
const lines: Line[] = [];

console.log(
  `${RECORDS} records, ${APPS.length} apps (a fifth each), layout ${LAYOUT}; mode ${MODE}; budget ${BUDGET} per run`,
);

// ── FTS5 ─────────────────────────────────────────────────────────────

if (ONLY.includes("fts5")) {
  const scopeOf = (d: Interpreted) =>
    d.declaration.covers.map((c) => c.slice(0, c.lastIndexOf("/") + 1));
  const opts = (d: Interpreted) => ({
    executor,
    textOf: d.textOf,
    // No time is kept here: the fill measured is the words'.
    timeOf: null,
    scope: scopeOf(d),
    table: `fill_${d.declaration.name.replace(/\W/g, "_")}`,
    receive: "index" as const,
    deadlineMs: 60_000,
    batch: 40,
    cost: null,
  });
  for (const d of declared) {
    provisionFtsSearch(executor, opts(d).table, {
      prefixes: [1, 2, 3],
      times: false,
    });
  }
  for (const d of earlier) {
    await fill((from) => backfillFts(store, opts(d), { from, budget: BUDGET }));
  }
  const before = writes;
  const read = rowsRead;
  const got = await fill((from) =>
    backfillFts(counted, opts(newest), { from, budget: BUDGET })
  );
  lines.push({
    engine: "FTS5",
    ms: got.ms,
    runs: got.runs,
    listed: got.listed,
    sent: `${writes - before} rows written, ${
      rowsRead - read
    } SQLite rows read`,
  });
  // A search answers from it.
  const node = ftsSearch(store, opts(newest));
  const under = coversOf("bookmarks").replace("{org}", "o00").replace(
    "{space}",
    "s00",
  );
  const [[, found]] = await node.read([`${under}?search=w`]);
  if ((found as string[]).length === 0) throw new Error("the fill found none");
}

// ── Elasticsearch ────────────────────────────────────────────────────

if (ONLY.includes("elasticsearch")) {
  if (!ES_URL) console.log("Elasticsearch skipped: B3ND_ES_URL is not set");
  else {
    const es = fetchExecutor(ES_URL);
    const ops = { index: 0, delete: 0 };
    const counting: ElasticsearchSearchExecutor = {
      createIndex: es.createIndex,
      msearch: es.msearch,
      bulk(index, list, options) {
        for (const op of list) "delete" in op ? ops.delete++ : ops.index++;
        return es.bulk(index, list, options);
      },
    };
    const indexOf = (d: Interpreted) =>
      `${ES_PREFIX}-${d.declaration.name.replace(/[^a-z0-9]/g, "-")}`;
    const opts = (d: Interpreted) => ({
      executor: counting,
      index: indexOf(d),
      textOf: d.textOf,
      covers: d.covers,
      store,
      page: 256,
      deadlineMs: 60_000,
      refresh: false as const,
    });
    try {
      for (const d of declared) {
        await es.deleteIndex(indexOf(d));
        await provisionElasticsearchSearch(es, indexOf(d));
      }
      for (const d of earlier) {
        await fill(
          over(
            d,
            (prefix, glob, from, budget) =>
              backfillElasticsearchSearch(store, opts(d), {
                prefix,
                glob,
                from,
                budget,
              }),
          ),
        );
      }
      ops.index = 0;
      ops.delete = 0;
      const got = await fill(
        over(
          newest,
          (prefix, glob, from, budget) =>
            backfillElasticsearchSearch(counted, opts(newest), {
              prefix,
              glob,
              from,
              budget,
            }),
        ),
      );
      await es.request("POST", `/${indexOf(newest)}/_refresh`);
      const stats = await es.request(
        "GET",
        `/${indexOf(newest)}/_stats/docs`,
      ) as {
        _all: { primaries: { docs: { count: number; deleted: number } } };
      };
      const docs = stats._all.primaries.docs;
      lines.push({
        engine: "Elasticsearch",
        ms: got.ms,
        runs: got.runs,
        listed: got.listed,
        sent:
          `${ops.index} index + ${ops.delete} delete ops; ${docs.count} docs, ${docs.deleted} deleted`,
      });
    } finally {
      for (const d of declared) await es.deleteIndex(indexOf(d));
    }
  }
}

// ── Neo4j ────────────────────────────────────────────────────────────

if (ONLY.includes("neo4j")) {
  if (!NEO4J_URL) console.log("Neo4j skipped: B3ND_NEO4J_URL is not set");
  else {
    const http = neo4jHttp(NEO4J_URL);
    let sent = 0;
    const counting: Neo4jExecutor = {
      run(cypher, params) {
        const rows = params?.rows;
        if (Array.isArray(rows)) sent += rows.length;
        return http.run(cypher, params);
      },
    };
    await provisionNeo4jSearch(http);
    await http.wipe();
    let got: Awaited<ReturnType<typeof fill>>;
    if (MODE === "before") {
      // One graph for every declaration: a record's text is the text of
      // the declaration that covers it, and a new declaration sweeps it
      // all again (as the arena did).
      const served: Interpreted[] = [...earlier];
      const textOf: TextOf = (uri, payload) => {
        for (const d of served) {
          if (d.covers(uri)) return d.textOf(uri, payload);
        }
        return null;
      };
      const graph = neo4jSearch(
        {
          executor: counting,
          textOf,
          store,
          page: 256,
          deadlineMs: 60_000,
        } as never,
      );
      await fill((from) =>
        backfillNeo4j(store, graph, { prefix: ROOT, from, budget: BUDGET })
      );
      served.push(newest);
      sent = 0;
      got = await fill((from) =>
        backfillNeo4j(counted, graph, { prefix: ROOT, from, budget: BUDGET })
      );
    } else {
      const graphOf = (d: Interpreted) =>
        neo4jSearch({
          executor: counting,
          space: d.key,
          covers: d.covers,
          textOf: d.textOf,
          store,
          page: 256,
          deadlineMs: 60_000,
        });
      for (const d of earlier) {
        const graph = graphOf(d);
        await fill(
          over(
            d,
            (prefix, glob, from, budget) =>
              backfillNeo4j(store, graph, { prefix, glob, from, budget }),
          ),
        );
      }
      sent = 0;
      const graph = graphOf(newest);
      got = await fill(
        over(
          newest,
          (prefix, glob, from, budget) =>
            backfillNeo4j(counted, graph, { prefix, glob, from, budget }),
        ),
      );
    }
    lines.push({
      engine: "Neo4j",
      ms: got.ms,
      runs: got.runs,
      listed: got.listed,
      sent: `${sent} rows sent to the graph`,
    });
  }
}

console.log(
  "\n| engine | fill ms | runs | records listed | sent to the engine |",
);
console.log("|---|---|---|---|---|");
for (const l of lines) {
  console.log(
    `| ${l.engine} | ${
      l.ms.toFixed(0)
    } | ${l.runs} | ${l.listed} | ${l.sent} |`,
  );
}
db.close();
