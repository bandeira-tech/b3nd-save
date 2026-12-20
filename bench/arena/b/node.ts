/**
 * Architecture B: one b3nd node over HTTP (b3nd-move's `httpApi`), one
 * SQLite store, and a search engine beside it:
 *
 *   - `none`  (B0): no search at all; the store answers what it holds.
 *   - `fts5`  (B-FTS5): an FTS5 index per declaration, in the store's
 *     database.
 *   - `es`    (B-ES): an Elasticsearch index per declaration.
 *   - `neo4j` (B-Neo4j): one Neo4j graph for every declaration (Neo4j
 *     Community has one database, and `neo4jSearch` has no namespace).
 *
 * Declarations are data: the node lists `mutable://arena/apps/**` and
 * serves what it finds through `declaredSearch`. A declaration written
 * while it runs is mounted then: its index is provisioned and a follower
 * sweeps the store into it; until that sweep ends a search naming it is
 * refused ("filling"). `followStore` keeps every index in step: writers
 * write to the store and return.
 *
 * A door in front (`./door.ts`) checks every locator against the key's
 * roots and granted indexes.
 */

import { httpApi, httpOutputsFrame } from "../move.ts";
import { Database } from "@db/sqlite";
import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../../../src/clients/mod.ts";
import { BYTES_ENTITY } from "../../../src/entity.ts";
import { SqliteStore } from "../../../src/sqlite/store.ts";
import type { SqliteExecutor } from "../../../src/sqlite/mod.ts";
import {
  alreadyKept,
  backfillElasticsearchSearch,
  backfillFts,
  backfillNeo4j,
  type DeclarationLedger,
  type DeclaredSearch,
  declaredSearch,
  type ElasticsearchRefresh,
  elasticsearchSearch,
  type ElasticsearchSearchOptions,
  type FollowBackfillResult,
  type Follower,
  type FollowRun,
  followStore,
  ftsSearch,
  type FtsSearchOptions,
  type IndexDeclaration,
  interpret,
  type Interpreted,
  isSearch,
  literalScope,
  neo4jSearch,
  parseDeclaration,
  provisionElasticsearchSearch,
  provisionFtsSearch,
  provisionNeo4jSearch,
  SearchError,
  warmNeo4jSearch,
} from "../../../src/search/mod.ts";
import { fetchExecutor } from "../../../tests/helpers/elasticsearch-search-executor.ts";
import { neo4jHttp } from "../../../tests/helpers/neo4j-http.ts";
import { APPS_ROOT, ORGS_ROOT } from "../world.ts";
import { door, type Grants } from "./door.ts";
import { DECODERS } from "./decoders.ts";
import { seedOutputs } from "./seed.ts";

type Engine = "none" | "fts5" | "es" | "neo4j";

const flag = (name: string, required = true) => {
  const hit = Deno.args.find((a) => a.startsWith(`--${name}=`));
  if (!hit && required) throw new Error(`--${name}= is required`);
  return hit?.slice(name.length + 3);
};
const ENGINE = flag("engine") as Engine;
if (!["none", "fts5", "es", "neo4j"].includes(ENGINE)) {
  throw new Error("--engine= is none, fts5, es or neo4j");
}
const PORT = Number(flag("port"));
const DB = flag("db")!;
const SEED_DIR = flag("seed")!;
const GRANTS = flag("grants")!;
/** Only these apps' records and declarations (B-routed: one node per app). */
const ONLY_APPS = flag("apps", false)?.split(",") ?? null;
/** Only these places' records (a shard): a JSON file holding a list. */
const PLACES_FILE = flag("places", false);
const ONLY_PLACES = PLACES_FILE
  ? new Set<string>(JSON.parse(await Deno.readTextFile(PLACES_FILE)))
  : null;
/** Records per follower round and per backfill run. */
const BATCH = Number(flag("batch"));
/** ms a follower waits after a failed round. */
const RETRY = Number(flag("retry"));
/** ms a read may wait on Elasticsearch or Neo4j before a search is refused. */
const DEADLINE_MS = Number(flag("deadline-ms"));

// ── the store ──────────────────────────────────────────────────────

const fresh = !(await Deno.stat(DB).then(() => true, () => false));
const db = new Database(DB);
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA synchronous = NORMAL");
const executor: SqliteExecutor = {
  query(sql, params) {
    const stmt = db.prepare(sql);
    if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql)) {
      // deno-lint-ignore no-explicit-any
      const rows = stmt.all(...((params ?? []) as any[])) as Record<
        string,
        unknown
      >[];
      return { rows, rowCount: rows.length };
    }
    // deno-lint-ignore no-explicit-any
    stmt.run(...((params ?? []) as any[]));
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
const store = new SqliteStore("t", executor);
await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
/** The one client every write goes through: the followers observe it. */
const records: ProtocolInterfaceNode = new SaveClient(
  mapToBytes,
  BYTES_ENTITY,
  store,
);

const t0 = performance.now();
let seeded = 0;
if (fresh) {
  for await (
    const batch of seedOutputs(SEED_DIR, 500, ONLY_APPS, ONLY_PLACES)
  ) {
    const results = await records.receive(batch);
    if (!results.every((r) => r.accepted)) throw new Error("seed refused");
    seeded += batch.length;
  }
}
const seedMs = performance.now() - t0;

// ── the engine ─────────────────────────────────────────────────────

/** Each declaration as interpreted here, by key: the engines read it. */
const declared = new Map<string, Interpreted>();

/** Searches go to `search`; every other locator to the node below. */
function front(
  below: ProtocolInterfaceNode,
  d: Interpreted,
  search: ProtocolInterfaceNode,
  checkScope: boolean,
): ProtocolInterfaceNode {
  return {
    receive: (outputs) => below.receive(outputs),
    async read<T = unknown>(locators: string[]): Promise<Output<T>[]> {
      const asks = locators.filter(isSearch);
      for (const l of asks) {
        // One graph answers every declaration: hold each to what it covers.
        if (checkScope && !d.covers(`${literalScope(l)}x`)) {
          throw new SearchError(`${d.key} does not cover ${l}`);
        }
      }
      const plain = locators.filter((l) => !isSearch(l));
      const found = asks.length ? await search.read<T>(asks) : [];
      const kept = plain.length ? await below.read<T>(plain) : [];
      let s = 0;
      let p = 0;
      return locators.map((l) => isSearch(l) ? found[s++] : kept[p++]);
    },
    observe: (locators, signal) => below.observe(locators, signal),
    status: () => below.status(),
  };
}

const noMark = async () => {};
const follow = (
  target: Pick<ProtocolInterfaceNode, "receive">,
  backfill: (run: FollowRun) => Promise<FollowBackfillResult>,
) =>
  followStore({
    store: records,
    prefix: ORGS_ROOT,
    target,
    backfill,
    mark: null,
    saveMark: noMark,
    batch: BATCH,
    retry: RETRY,
  });

/** `mutable://arena/orgs/{org}/{space}/notes/{id}` → `…/notes/`. */
const scopeOf = (d: IndexDeclaration) =>
  d.covers.map((c) => c.slice(0, c.lastIndexOf("/") + 1));
const indexName = (key: string) => key.replace(/[^a-z0-9]+/g, "_");

/** Where the content hash of each version served is kept: in the store. */
const LEDGER = "mutable://arena/ledger/";
const ledger: DeclarationLedger = {
  async recorded(key) {
    const [[, payload]] = await records.read([`${LEDGER}${key}`]);
    return payload instanceof Uint8Array
      ? new TextDecoder().decode(payload)
      : null;
  },
  async record(key, hash) {
    const [r] = await records.receive([[
      `${LEDGER}${key}`,
      new TextEncoder().encode(hash),
    ]]);
    if (!r.accepted) throw new Error(`ledger: ${r.error}`);
  },
};

let node: DeclaredSearch | null = null;

/**
 * A follower's backfill: while the declaration fills, each run is a
 * `fill` step of the declared node, which serves the index when a run
 * answers `mark: null`; once served, a run is the backfill alone.
 */
const filled = (
  key: string,
  backfill: (from: string | undefined, budget: number) => Promise<
    FollowBackfillResult
  >,
) =>
async (run: FollowRun): Promise<FollowBackfillResult> => {
  const state = node!.indexes().find((i) => i.key === key)?.state;
  if (state !== "filling") return backfill(run.from, run.budget);
  let result!: FollowBackfillResult;
  await node!.fill(
    key,
    async (from) => (result = await backfill(from, run.budget)),
  );
  return result;
};

let layer: (
  below: ProtocolInterfaceNode,
  d: Interpreted,
) => ProtocolInterfaceNode = (below) => below;
/** Make the declaration's index; run before `declare` builds its layer. */
let prepare: (d: Interpreted) => Promise<void> = async () => {};
/** Keep the index in step once declared: start its follower. */
let keep: (d: Interpreted) => Promise<void> = async () => {};
const followers = new Map<string, Follower>();
let engineStatus: () => Promise<unknown> = async () => null;
/**
 * Neo4j only: have it compile each index's search statements before
 * readers come (`warmNeo4jSearch`). Asked after each fill, and by the
 * driver after Neo4j comes back. Until a filled index is warmed the node
 * is not ready.
 */
let warm: (keys?: string[]) => Promise<Record<string, number>> =
  async () => ({});
const unwarmed = new Set<string>();
/** ms each warm-up took, by index, in order. */
const warmed: Record<string, number[]> = {};

if (ENGINE === "fts5") {
  const opts = (d: Interpreted): FtsSearchOptions => ({
    executor,
    textOf: d.textOf,
    scope: scopeOf(d.declaration),
    table: `ix_${indexName(d.key)}`,
    deadlineMs: DEADLINE_MS,
  });
  layer = (below, d) => front(below, d, ftsSearch(below, opts(d)), false);
  prepare = async (d) => {
    provisionFtsSearch(executor, opts(d).table, { prefixes: [1, 2, 3] });
  };
  keep = async (d) => {
    followers.set(
      d.key,
      follow(
        ftsSearch(alreadyKept(records, ORGS_ROOT), opts(d)),
        filled(
          d.key,
          (from, budget) => backfillFts(records, opts(d), { from, budget }),
        ),
      ),
    );
  };
} else if (ENGINE === "es") {
  const es = fetchExecutor(flag("es-url")!);
  const prefix = flag("es-prefix")!;
  const given = flag("es-refresh")!;
  const refresh: ElasticsearchRefresh = given === "wait_for"
    ? "wait_for"
    : given === "true"
    ? true
    : given === "false"
    ? false
    : (() => {
      throw new Error("--es-refresh= is false, true or wait_for");
    })();
  const nodes = new Map<string, ProtocolInterfaceNode>();
  const opts = (d: Interpreted): ElasticsearchSearchOptions => ({
    executor: es,
    index: `${prefix}-${indexName(d.key)}`,
    textOf: d.textOf,
    covers: d.covers,
    store: records,
    page: 256,
    deadlineMs: DEADLINE_MS,
    refresh,
  });
  layer = (below, d) => front(below, d, nodes.get(d.key)!, false);
  prepare = async (d) => {
    if (fresh) await es.deleteIndex(opts(d).index);
    await provisionElasticsearchSearch(es, opts(d).index);
    nodes.set(d.key, elasticsearchSearch(opts(d)));
  };
  keep = async (d) => {
    followers.set(
      d.key,
      follow(
        nodes.get(d.key)!,
        filled(
          d.key,
          (from, budget) =>
            backfillElasticsearchSearch(records, opts(d), {
              prefix: ORGS_ROOT,
              from,
              budget,
            }),
        ),
      ),
    );
  };
  engineStatus = async () => {
    try {
      return await es.request("GET", "/_cluster/health");
    } catch (e) {
      return String(e);
    }
  };
} else if (ENGINE === "neo4j") {
  const http = neo4jHttp(flag("neo4j-url")!);
  await provisionNeo4jSearch(http);
  if (fresh) await http.wipe();
  // One graph, one space per declaration: each index keeps its own docs
  // and words, and its fill reads only what its declaration covers.
  const nodes = new Map<string, ProtocolInterfaceNode>();
  layer = (below, d) => front(below, d, nodes.get(d.key)!, false);
  prepare = async (d) => {
    nodes.set(
      d.key,
      neo4jSearch({
        executor: http,
        space: indexName(d.key),
        covers: d.covers,
        textOf: d.textOf,
        store: records,
        page: 256,
        deadlineMs: DEADLINE_MS,
      }),
    );
  };
  warm = async (keys = [...nodes.keys()]) => {
    const took: Record<string, number> = {};
    for (const key of keys) {
      const t = performance.now();
      await warmNeo4jSearch(http, indexName(key));
      took[key] = Math.round(performance.now() - t);
      (warmed[key] ??= []).push(took[key]);
    }
    return took;
  };
  keep = async (d) => {
    const graph = nodes.get(d.key)!;
    const fill = filled(
      d.key,
      (from, budget) =>
        backfillNeo4j(records, graph, { prefix: ORGS_ROOT, from, budget }),
    );
    unwarmed.add(d.key);
    followers.set(
      d.key,
      follow(graph, async (run) => {
        const result = await fill(run);
        // The fill is over once the index serves: warm it, once.
        const state = node!.indexes().find((i) => i.key === d.key)?.state;
        if (state === "serving" && unwarmed.has(d.key)) {
          try {
            await warm([d.key]);
          } finally {
            unwarmed.delete(d.key);
          }
        }
        return result;
      }),
    );
  };
}

// ── declarations, read from the store ─────────────────────────────

let reads: ProtocolInterfaceNode = records;
if (ENGINE !== "none") {
  node = await declaredSearch(records, {
    declarations: [],
    decoders: DECODERS,
    unnamed: "refuse",
    ledger,
    layer,
  });
  reads = node;
}
const declaredAt = new Map<string, number>();

/** Declare what the store holds and this node does not serve yet. */
async function loadDeclarations(): Promise<string[]> {
  const [[, page]] = await records.read([`${APPS_ROOT}**?fn=find`]);
  const added: string[] = [];
  // An unpaged listing ends in no cursor slot: keep the rows with bytes.
  for (const [uri, bytes] of page as unknown as Output[]) {
    if (!(bytes instanceof Uint8Array) || !/\/indexes\//.test(uri)) continue;
    const declaration = parseDeclaration(
      JSON.parse(new TextDecoder().decode(bytes)),
    );
    const d = interpret(declaration, { decoders: DECODERS });
    if (declared.has(d.key)) continue;
    declared.set(d.key, d);
    declaredAt.set(d.key, Date.now());
    added.push(d.key);
    if (node === null) continue;
    await prepare(d);
    await node.declare(declaration);
    await keep(d);
  }
  return added;
}
await loadDeclarations();

// ── the pin, the door, HTTP ────────────────────────────────────────

const pin: ProtocolInterfaceNode = {
  async receive(outputs) {
    const results = await records.receive(outputs);
    if (outputs.some(([uri]) => uri.startsWith(APPS_ROOT))) {
      // An app installed while running: declare, then fill, no restart.
      for (const key of await loadDeclarations()) {
        console.log(`declared ${key}`);
      }
    }
    return results;
  },
  read: (locators) => reads.read(locators),
  observe: (locators, signal) => records.observe(locators, signal),
  status: () => records.status(),
};

/**
 * The app's server-side worker, co-located with the store. b3nd-move's HTTP
 * binding carries no delete, on purpose: a sender cannot make a node forget.
 * Removal is done here, in the node's process, on the same client every
 * write goes through, so the followers see it. Its jobs come on stdin, one
 * JSON line each (`{ "id": n, "remove": [uri, …] }`), and each is answered
 * on stdout as `ARENA-ACK {"id": n, "ok": …}`. stdin is the arena's stand-in
 * for the app's own job queue; it is not a b3nd binding.
 */
async function removals(): Promise<void> {
  let buffered = "";
  for await (
    const chunk of Deno.stdin.readable.pipeThrough(
      new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>,
    )
  ) {
    buffered += chunk;
    let nl: number;
    while ((nl = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, nl);
      buffered = buffered.slice(nl + 1);
      if (!line.trim()) continue;
      const job = JSON.parse(line) as { id: number; remove: string[] };
      let ack: { id: number; ok: boolean; error?: string };
      try {
        const results = await records.receive(
          job.remove.map((uri): Output => [uri, null]),
        );
        const refused = results.find((r) => !r.accepted);
        ack = refused
          ? { id: job.id, ok: false, error: refused.error }
          : { id: job.id, ok: true };
      } catch (e) {
        ack = { id: job.id, ok: false, error: String(e) };
      }
      console.log(`ARENA-ACK ${JSON.stringify(ack)}`);
    }
  }
}
removals();

let grants: Grants = JSON.parse(await Deno.readTextFile(GRANTS));
const codec = httpOutputsFrame();
const handlers = new Map<string, (req: Request) => Promise<Response>>();
const handlerFor = (token: string) => {
  let h = handlers.get(token);
  if (!h) {
    h = httpApi(door(grants[token], pin), { codec });
    handlers.set(token, h);
  }
  return h;
};

function lag() {
  const out: Record<string, unknown> = {};
  for (const [key, f] of followers) out[key] = f.lag();
  return out;
}
const ready = () =>
  node === null ||
  (node.indexes().every((i) => i.state === "serving") && unwarmed.size === 0);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

Deno.serve(
  { hostname: "127.0.0.1", port: PORT, onListen: () => {} },
  async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/arena/lag") {
      return json({
        engine: ENGINE,
        ready: ready(),
        seeded,
        seedMs,
        declared: Object.fromEntries(declaredAt),
        indexes: node?.indexes() ?? [],
        lag: lag(),
        warmed,
        engineStatus: url.searchParams.has("engine")
          ? await engineStatus()
          : undefined,
      });
    }
    if (url.pathname === "/arena/warm" && req.method === "POST") {
      return json(await warm());
    }
    if (url.pathname === "/arena/grants" && req.method === "POST") {
      grants = JSON.parse(await Deno.readTextFile(GRANTS));
      handlers.clear();
      return json({ ok: true });
    }
    const token = req.headers.get("authorization")?.replace(/^Bearer /, "");
    if (!token || !grants[token]) {
      return new Response("no key", { status: 401 });
    }
    const t = performance.now();
    const res = await handlerFor(token)(req);
    const body = new Uint8Array(await res.arrayBuffer());
    const headers = new Headers(res.headers);
    headers.set(
      "server-timing",
      `node;dur=${(performance.now() - t).toFixed(2)}`,
    );
    return new Response(body, { status: res.status, headers });
  },
);
console.log(
  `b3nd node (${ENGINE}) on ${PORT}: ${seeded} outputs seeded in ${
    seedMs.toFixed(0)
  } ms; declared ${[...declared.keys()].join(", ")}`,
);
