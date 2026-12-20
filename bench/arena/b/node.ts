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

import { Database } from "@db/sqlite";
import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { httpApi } from "@bandeira-tech/b3nd-move/http/service";
import { httpOutputsFrame } from "@bandeira-tech/b3nd-move/codecs/http";
import { mapToBytes, SaveClient } from "../../../src/clients/mod.ts";
import { BYTES_ENTITY } from "../../../src/entity.ts";
import { SqliteStore } from "../../../src/sqlite/store.ts";
import type { SqliteExecutor } from "../../../src/sqlite/mod.ts";
import {
  alreadyKept,
  backfillElasticsearchSearch,
  backfillFts,
  backfillNeo4j,
  declaredSearch,
  elasticsearchSearch,
  type ElasticsearchSearchOptions,
  type Follower,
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
  type TextOf,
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
/** Records per follower round and per backfill run. */
const BATCH = Number(flag("batch"));
/** ms a follower waits after a failed round. */
const RETRY = Number(flag("retry"));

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
  for await (const batch of seedOutputs(SEED_DIR, 500)) {
    const results = await records.receive(batch);
    if (!results.every((r) => r.accepted)) throw new Error("seed refused");
    seeded += batch.length;
  }
}
const seedMs = performance.now() - t0;

// ── the engine ─────────────────────────────────────────────────────

interface Mounted {
  declared: Interpreted;
  follower: Follower | null;
}
const mounted = new Map<string, Mounted>();
const filling = (key: string) => {
  const m = mounted.get(key);
  if (!m) return true;
  if (ENGINE === "none") return false;
  if (ENGINE === "neo4j") {
    // The one graph is swept again whenever a declaration is added; the
    // ones it already held stay answerable, the new one fills.
    if (!(neo4jFollower?.lag().sweeping ?? true)) neo4jFilling.clear();
    return neo4jFollower === null || neo4jFilling.has(key);
  }
  return m.follower?.lag().sweeping ?? true;
};

/** Searches go to `search`, after the declaration's own checks. */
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
        if (filling(d.key)) {
          throw new SearchError(`${d.key} is filling; asked ${l}`);
        }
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
  backfill: Parameters<typeof followStore>[0]["backfill"],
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

let layer: (
  below: ProtocolInterfaceNode,
  d: Interpreted,
) => ProtocolInterfaceNode;
let mountEngine: (d: Interpreted) => Promise<Follower | null>;
let neo4jFollower: Follower | null = null;
const neo4jFilling = new Set<string>();
let engineStatus: () => Promise<unknown> = async () => null;

if (ENGINE === "fts5") {
  const opts = (d: Interpreted): FtsSearchOptions => ({
    executor,
    textOf: d.textOf,
    scope: scopeOf(d.declaration),
    table: `ix_${indexName(d.key)}`,
  });
  layer = (below, d) => front(below, d, ftsSearch(below, opts(d)), false);
  mountEngine = async (d) => {
    provisionFtsSearch(executor, opts(d).table, { prefixes: [1, 2, 3] });
    return follow(
      ftsSearch(alreadyKept(records, ORGS_ROOT), opts(d)),
      ({ from, budget }) => backfillFts(records, opts(d), { from, budget }),
    );
  };
} else if (ENGINE === "es") {
  const es = fetchExecutor(flag("es-url")!);
  const prefix = flag("es-prefix")!;
  const nodes = new Map<string, ProtocolInterfaceNode>();
  const opts = (d: Interpreted): ElasticsearchSearchOptions => ({
    executor: es,
    index: `${prefix}-${indexName(d.key)}`,
    textOf: d.textOf,
    store: records,
    page: 256,
    refresh: false,
  });
  layer = (below, d) => front(below, d, nodes.get(d.key)!, false);
  mountEngine = async (d) => {
    if (fresh) await es.deleteIndex(opts(d).index);
    await provisionElasticsearchSearch(es, opts(d).index);
    const node = elasticsearchSearch(opts(d));
    nodes.set(d.key, node);
    return follow(
      node,
      (run) => backfillElasticsearchSearch(records, opts(d), run),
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
  // One graph for every declaration: a record's text is that of the
  // declaration that covers it. Declarations here cover disjoint URIs.
  const textOf: TextOf = (uri, payload) => {
    for (const m of mounted.values()) {
      if (m.declared.covers(uri)) return m.declared.textOf(uri, payload);
    }
    return null;
  };
  const graph = neo4jSearch({
    executor: http,
    textOf,
    store: records,
    page: 256,
  });
  layer = (below, d) => front(below, d, graph, true);
  mountEngine = async (d) => {
    neo4jFilling.add(d.key);
    // A new declaration changes what the one graph holds: sweep it all.
    await neo4jFollower?.stop();
    neo4jFollower = follow(
      graph,
      (run) => backfillNeo4j(records, graph, run),
    );
    return null;
  };
} else {
  layer = (below) => below;
  mountEngine = async () => null;
}

// ── declarations, read from the store ─────────────────────────────

let reads: ProtocolInterfaceNode = records;

async function loadDeclarations(): Promise<string[]> {
  const [[, page]] = await records.read([`${APPS_ROOT}**?fn=find`]);
  const found: IndexDeclaration[] = [];
  // An unpaged listing ends in no cursor slot: keep the rows with bytes.
  for (const row of page as unknown as Output[]) {
    const [uri, bytes] = row;
    if (!(bytes instanceof Uint8Array) || !/\/indexes\//.test(uri)) continue;
    found.push(
      parseDeclaration(
        JSON.parse(new TextDecoder().decode(bytes as Uint8Array)),
      ),
    );
  }
  const added: string[] = [];
  for (const declaration of found) {
    const declared = interpret(declaration, { decoders: DECODERS });
    if (mounted.has(declared.key)) continue;
    const entry: Mounted = { declared, follower: null };
    mounted.set(declared.key, entry);
    entry.follower = await mountEngine(declared);
    added.push(declared.key);
  }
  if (ENGINE !== "none" && mounted.size > 0) {
    reads = declaredSearch(records, {
      declarations: [...mounted.values()].map((m) => m.declared.declaration),
      decoders: DECODERS,
      unnamed: "refuse",
      layer,
    });
  }
  return added;
}

const mountedAt = new Map<string, number>();
for (const key of await loadDeclarations()) mountedAt.set(key, Date.now());

// ── the pin, the door, HTTP ────────────────────────────────────────

/**
 * b3nd-move's HTTP binding carries no delete: a payload is always bytes,
 * and removal is an agreement between the parties. Here the agreement is
 * a payload that is the JSON `null`, which the store takes as a delete.
 */
const NULL_BYTES = new TextEncoder().encode("null");
const removal = (payload: unknown) =>
  payload instanceof Uint8Array && payload.length === 4 &&
  payload.every((b, i) => b === NULL_BYTES[i]);

const pin: ProtocolInterfaceNode = {
  async receive(given) {
    const outputs = given.map(([uri, payload]): Output =>
      removal(payload) ? [uri, null] : [uri, payload]
    );
    const results = await records.receive(outputs);
    if (outputs.some(([uri]) => uri.startsWith(APPS_ROOT))) {
      for (const key of await loadDeclarations()) {
        mountedAt.set(key, Date.now());
        console.log(`mounted ${key}`);
      }
    }
    return results;
  },
  read: (locators) => reads.read(locators),
  observe: (locators, signal) => records.observe(locators, signal),
  status: () => records.status(),
};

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
  for (const [key, m] of mounted) {
    const f = ENGINE === "neo4j" ? neo4jFollower : m.follower;
    out[key] = f ? f.lag() : null;
  }
  return out;
}
const ready = () => [...mounted.keys()].every((k) => !filling(k));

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
        mounted: Object.fromEntries(mountedAt),
        lag: lag(),
        engineStatus: url.searchParams.has("engine")
          ? await engineStatus()
          : undefined,
      });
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
  } ms; serving ${[...mounted.keys()].join(", ")}`,
);
