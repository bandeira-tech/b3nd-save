/**
 * A host: one Deno process holding many search nodes, the way one runtime
 * holds many Durable Objects. Each node is its own SQLite file with:
 *
 *   - a `SqliteStore` carrying a journal (`journalled`), every write and
 *     delete under `mutable://orgs/` journalled in the same transaction;
 *   - an FTS5 index in the same file (`ftsSearch`, prefixes 1 to 3);
 *   - a follower (`followStore`) observing the journal (`observeJournal`),
 *     woken by an in-process nudge from the writers' `SaveClient`
 *     (`observeNudge`), with a poll as a safety; its position kept in the
 *     node's own file, so a node that wakes resumes from the journal.
 *
 * A node is opened on the first request that names it (`x-node` header),
 * like a Durable Object on the first fetch to its id, and closed when it is
 * evicted (`evict` job, or `--max-open` least recently used), like one
 * that hibernates. Over HTTP each node answers b3nd-move's `httpApi`.
 *
 * Jobs come on stdin, one JSON line each, answered on stdout as
 * `HOST-ACK {"id": n, …}`: `seed` (write an org's fixture records through
 * the node's own client), `settle` (wait until every open follower is in
 * step), `remove` (removal in the node's own process: b3nd-move's HTTP
 * binding has no delete, on purpose), `evict`, `lag`, `exit` (close every
 * node, remove this host's scratch directory, exit).
 *
 *     deno run -A host.ts --port= --dir= --poll= --deadline-ms= [--max-open=]
 */

import { Database, type Statement } from "@db/sqlite";
import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { httpApi } from "b3nd-move/http/service.ts";
import { httpOutputsFrame } from "b3nd-move/codecs/http/mod.ts";
import { mapToBytes, SaveClient } from "../../src/clients/mod.ts";
import { BYTES_ENTITY } from "../../src/entity.ts";
import { journalled, observeJournal } from "../../src/journal.ts";
import { observeNudge, withObserve } from "../../src/observe/mod.ts";
import { SqliteStore } from "../../src/sqlite/store.ts";
import type { SqliteExecutor } from "../../src/sqlite/mod.ts";
import {
  alreadyKept,
  backfillFts,
  type Follower,
  followStore,
  ftsSearch,
  type FtsSearchOptions,
  isSearch,
  jsonText,
  provisionFtsSearch,
} from "../../src/search/mod.ts";
import type { FollowPosition } from "../../src/search/follow.ts";
import { changeOf, journalEntry } from "../../tests/helpers/journal.ts";
import { bytesOf, ORGS, recordOf, uriOf } from "./world.ts";

const flag = (name: string, fallback?: string) => {
  const hit = Deno.args.find((a) => a.startsWith(`--${name}=`));
  if (!hit && fallback === undefined) throw new Error(`--${name}= is required`);
  return hit ? hit.slice(name.length + 3) : fallback!;
};
const PORT = Number(flag("port"));
const DIR = flag("dir");
/** ms between journal looks once in step, when no nudge came. */
const POLL = Number(flag("poll"));
/** ftsSearch's own deadline per read. */
const DEADLINE_MS = Number(flag("deadline-ms"));
/** Most nodes open at once; 0: no cap. */
const MAX_OPEN = Number(flag("max-open", "0"));
const BATCH = 500;
const RETAIN = 10_000;
const LAYOUT = { scope: ORGS, prefix: "mutable://journal/" };
const STATEMENTS = 64;

await Deno.mkdir(DIR, { recursive: true });

/** Journal tails asked by every follower, since start: the idle cost. */
let tails = 0;
let opened = 0;
let evicted = 0;

/** An executor over one connection, its prepared statements kept (LRU). */
function executorOver(db: Database) {
  const cache = new Map<string, Statement>();
  const prepared = (sql: string) => {
    let st = cache.get(sql);
    if (st) {
      cache.delete(sql);
      cache.set(sql, st);
      return st;
    }
    st = db.prepare(sql);
    cache.set(sql, st);
    if (cache.size > STATEMENTS) {
      const [oldest, old] = cache.entries().next().value!;
      cache.delete(oldest);
      old.finalize();
    }
    return st;
  };
  let depth = 0;
  const executor: SqliteExecutor = {
    query(sql, params) {
      // deno-lint-ignore no-explicit-any
      const rows = prepared(sql).all(...((params ?? []) as any[])) as Record<
        string,
        unknown
      >[];
      return { rows, rowCount: db.changes };
    },
    transaction(fn) {
      if (depth > 0) return fn(executor);
      depth++;
      db.exec("BEGIN");
      try {
        const out = fn(executor);
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      } finally {
        depth--;
      }
    },
  };
  const close = () => {
    for (const st of cache.values()) st.finalize();
    cache.clear();
  };
  return { executor, close };
}

interface Node {
  id: string;
  db: Database;
  client: SaveClient;
  follower: Follower;
  handler: (req: Request) => Promise<Response>;
  pin: ProtocolInterfaceNode;
  inflight: number;
  used: number;
  openMs: number;
  closeStatements: () => void;
}

const nodes = new Map<string, Node>();
const opening = new Map<string, Promise<Node>>();
const codec = httpOutputsFrame();

async function open(id: string): Promise<Node> {
  const t = performance.now();
  const db = new Database(`${DIR}/${id}.db`);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA journal_size_limit = 1048576");
  db.exec(
    "CREATE TABLE IF NOT EXISTS follow_position (k INTEGER PRIMARY KEY, v TEXT NOT NULL)",
  );
  const { executor, close } = executorOver(db);
  const sqlite = new SqliteStore("t", executor);
  await sqlite.provisionEntity(sqlite.entitySupport(BYTES_ENTITY));
  provisionFtsSearch(executor, "ix", { prefixes: [1, 2, 3] });
  const store = journalled(sqlite, {
    journals: [LAYOUT],
    entry: journalEntry,
    retain: RETAIN,
  });
  const client = new SaveClient(mapToBytes, BYTES_ENTITY, store);
  const opts: FtsSearchOptions = {
    executor,
    textOf: jsonText,
    scope: [ORGS],
    table: "ix",
    deadlineMs: DEADLINE_MS,
  };
  const tailReader: Pick<ProtocolInterfaceNode, "read"> = {
    read: (locators) => {
      tails++;
      return client.read(locators);
    },
  };
  const observed = withObserve(
    client,
    observeJournal({
      node: tailReader,
      journals: [LAYOUT],
      changeOf,
      limit: BATCH,
      poll: POLL,
      nudge: observeNudge(client, `${ORGS}**`),
    }),
  );
  const row = executor.query("SELECT v FROM follow_position WHERE k = 1")
    .rows[0] as { v: string } | undefined;
  const position: FollowPosition | null = row ? JSON.parse(row.v) : null;
  const follower = followStore({
    store: observed,
    prefix: ORGS,
    target: ftsSearch(alreadyKept(client, ORGS), opts),
    backfill: (run) =>
      backfillFts(client, opts, { from: run.from, budget: run.budget }),
    position,
    savePosition: (p) => {
      executor.query(
        "INSERT OR REPLACE INTO follow_position (k, v) VALUES (1, ?)",
        [JSON.stringify(p)],
      );
      return Promise.resolve();
    },
    batch: BATCH,
    retry: 200,
  });
  const search = ftsSearch(client, opts);
  const pin: ProtocolInterfaceNode = {
    receive: (outputs) => client.receive(outputs as Output<Uint8Array>[]),
    async read<T = unknown>(locators: string[]): Promise<Output<T>[]> {
      const asks = locators.filter(isSearch);
      const plain = locators.filter((l) => !isSearch(l));
      const [found, kept] = await Promise.all([
        asks.length ? search.read<T>(asks) : [],
        plain.length ? client.read<T>(plain) : [],
      ]);
      let s = 0;
      let p = 0;
      return locators.map((l) => isSearch(l) ? found[s++] : kept[p++]);
    },
    observe: (locators, signal) => observed.observe(locators, signal),
    status: () => client.status(),
  };
  opened++;
  return {
    id,
    db,
    client,
    follower,
    pin,
    handler: httpApi(pin, { codec }),
    inflight: 0,
    used: performance.now(),
    openMs: performance.now() - t,
    closeStatements: close,
  };
}

async function close(node: Node): Promise<void> {
  nodes.delete(node.id);
  await node.follower.stop();
  node.closeStatements();
  try {
    node.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch { /* closing anyway */ }
  node.db.close();
  evicted++;
}

async function nodeFor(id: string): Promise<Node> {
  const had = nodes.get(id);
  if (had) return had;
  let p = opening.get(id);
  if (!p) {
    p = (async () => {
      if (MAX_OPEN > 0 && nodes.size >= MAX_OPEN) {
        const idle = [...nodes.values()].filter((n) => n.inflight === 0)
          .sort((a, b) => a.used - b.used)[0];
        if (idle) await close(idle);
      }
      const n = await open(id);
      nodes.set(id, n);
      return n;
    })().finally(() => opening.delete(id));
    opening.set(id, p);
  }
  return p;
}

// ── jobs on stdin ────────────────────────────────────────────────────

type Job =
  | {
    id: number;
    op: "seed";
    node: string;
    org: { id: string; seed: number };
    from: number;
    to: number;
  }
  | { id: number; op: "settle"; nodes?: string[]; timeoutMs: number }
  | { id: number; op: "remove"; node: string; uris: string[] }
  | { id: number; op: "evict"; nodes: string[] | "all" }
  | { id: number; op: "lag"; nodes: string[] }
  | { id: number; op: "exit" };

async function seed(
  node: Node,
  org: { id: string; seed: number },
  from: number,
  to: number,
) {
  const t = performance.now();
  for (let k = from; k < to; k += BATCH) {
    const batch: Output[] = [];
    for (let j = k; j < Math.min(to, k + BATCH); j++) {
      batch.push([uriOf(org.id, j), bytesOf(recordOf(org, j))]);
    }
    const results = await node.client.receive(batch);
    const refused = results.find((r) => !r.accepted);
    if (refused) throw new Error(`seed refused: ${refused.error}`);
  }
  return { written: to - from, ms: performance.now() - t };
}

const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`not in step in ${ms} ms`)), ms)
    ),
  ]);

async function run(job: Job): Promise<Record<string, unknown>> {
  switch (job.op) {
    case "seed": {
      const node = await nodeFor(job.node);
      node.inflight++;
      try {
        return await seed(node, job.org, job.from, job.to);
      } finally {
        node.inflight--;
        node.used = performance.now();
      }
    }
    case "settle": {
      const t = performance.now();
      const which = job.nodes
        ? job.nodes.map((id) => nodes.get(id)).filter((n) => n !== undefined)
        : [...nodes.values()];
      await within(
        Promise.all(which.map((n) => n!.follower.caughtUp())),
        job.timeoutMs,
      );
      return { ms: performance.now() - t, nodes: which.length };
    }
    case "remove": {
      const node = await nodeFor(job.node);
      const results = await node.client.receive(
        job.uris.map((uri): Output => [uri, null]),
      );
      const refused = results.find((r) => !r.accepted);
      if (refused) throw new Error(`remove refused: ${refused.error}`);
      return { removed: job.uris.length };
    }
    case "evict": {
      const t = performance.now();
      const which = job.nodes === "all"
        ? [...nodes.values()]
        : job.nodes.map((id) => nodes.get(id)).filter((n) => n !== undefined);
      for (const n of which) await close(n!);
      return { evicted: which.length, ms: performance.now() - t };
    }
    case "lag": {
      const out: Record<string, unknown> = {};
      for (const id of job.nodes) {
        const n = nodes.get(id);
        out[id] = n ? n.follower.lag() : null;
      }
      return { lag: out };
    }
    case "exit": {
      for (const n of [...nodes.values()]) await close(n);
      // This host's own scratch: its SQLite files and nothing else.
      await Deno.remove(DIR, { recursive: true });
      return { removed: DIR };
    }
  }
}

async function jobs(): Promise<void> {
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
      const job = JSON.parse(line) as Job;
      run(job).then(
        (out) => {
          console.log(
            `HOST-ACK ${JSON.stringify({ id: job.id, ok: true, ...out })}`,
          );
          if (job.op === "exit") Deno.exit(0);
        },
        (e) =>
          console.log(
            `HOST-ACK ${
              JSON.stringify({ id: job.id, ok: false, error: String(e) })
            }`,
          ),
      );
    }
  }
}
jobs();

// ── HTTP ─────────────────────────────────────────────────────────────

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });

function stats() {
  let pending = 0;
  let sweeping = 0;
  let inStep = 0;
  let errors = 0;
  for (const n of nodes.values()) {
    const l = n.follower.lag();
    pending += l.pending;
    if (l.sweeping) sweeping++;
    if (l.inStep) inStep++;
    if (l.lastError) errors++;
  }
  return {
    pid: Deno.pid,
    open: nodes.size,
    opened,
    evicted,
    tails,
    pending,
    sweeping,
    inStep,
    errors,
    memory: Deno.memoryUsage(),
  };
}

/**
 * The host as one node in front of its per-org nodes (node id = org id):
 * a read's locators are split by the org in their URI, each group read
 * from its node in this process, and a node that fails fills its own
 * slots with a refusal. A rig can then send one request per host instead
 * of one per org.
 */
const orgOf = (uri: string) => {
  if (!uri.startsWith(ORGS)) throw new Error(`not under ${ORGS}: ${uri}`);
  return uri.slice(ORGS.length).split("/")[0];
};
const hostPin: ProtocolInterfaceNode = {
  async receive(outputs) {
    const results = new Array(outputs.length);
    const groups = new Map<string, number[]>();
    outputs.forEach(([uri], i) =>
      groups.set(orgOf(uri), [...(groups.get(orgOf(uri)) ?? []), i])
    );
    for (const [org, idx] of groups) {
      const n = await nodeFor(org);
      const got = await n.pin.receive(idx.map((i) => outputs[i]));
      idx.forEach((i, k) => (results[i] = got[k]));
    }
    return results;
  },
  async read<T = unknown>(locators: string[]): Promise<Output<T>[]> {
    const out: Output<T>[] = new Array(locators.length);
    const groups = new Map<string, number[]>();
    locators.forEach((l, i) =>
      groups.set(orgOf(l), [...(groups.get(orgOf(l)) ?? []), i])
    );
    await Promise.all([...groups].map(async ([org, idx]) => {
      const asked = idx.map((i) => locators[i]);
      let n: Node | null = null;
      try {
        n = await nodeFor(org);
        n.inflight++;
        const got = await n.pin.read<T>(asked);
        idx.forEach((i, k) => (out[i] = got[k]));
      } catch (e) {
        idx.forEach((i) =>
          out[i] = [locators[i], {
            refused: { code: "store", message: String(e), waitingOn: org },
          } as T]
        );
      } finally {
        if (n) {
          n.inflight--;
          n.used = performance.now();
        }
      }
    }));
    return out;
  },
  observe: () => {
    throw new Error("observe a node, not the host");
  },
  status: () => Promise.resolve({ status: "healthy" }),
};
const byOrg = httpApi(hostPin, { codec });

Deno.serve(
  { hostname: "127.0.0.1", port: PORT, onListen: () => {} },
  async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/host/stats") return json(stats());
    if (req.headers.get("x-route") === "org") {
      const t = performance.now();
      const res = await byOrg(req);
      const body = new Uint8Array(await res.arrayBuffer());
      const headers = new Headers(res.headers);
      headers.set(
        "server-timing",
        `host;dur=${(performance.now() - t).toFixed(2)}`,
      );
      return new Response(body, { status: res.status, headers });
    }
    const id = req.headers.get("x-node");
    if (!id || !/^[a-z0-9-]+$/.test(id)) {
      return new Response("x-node names a node", { status: 400 });
    }
    const t = performance.now();
    const wasOpen = nodes.has(id);
    const node = await nodeFor(id);
    node.inflight++;
    try {
      const res = await node.handler(req);
      const body = new Uint8Array(await res.arrayBuffer());
      const headers = new Headers(res.headers);
      headers.set(
        "server-timing",
        `node;dur=${(performance.now() - t).toFixed(2)}${
          wasOpen ? "" : `, open;dur=${node.openMs.toFixed(2)}`
        }`,
      );
      return new Response(body, { status: res.status, headers });
    } finally {
      node.inflight--;
      node.used = performance.now();
    }
  },
);
console.log(`HOST-READY ${JSON.stringify({ port: PORT, pid: Deno.pid })}`);
