/**
 * Orgs bench: one search node per org against shared nodes holding many
 * orgs, at 100, 1,000 and 5,000 orgs. See RESULTS.md.
 *
 *     deno run -A driver.ts --orgs=1000 --layout=a|b4|b16|b64|c --run=r1
 *     deno run -A driver.ts --orgs=1000 --layout=b16 --run=m1 --move
 *
 * Layouts: `a` one node per org; `bK` orgs hashed onto K shared nodes;
 * `c` the large orgs on their own node, the rest hashed onto 16 shared.
 * Nodes live in up to `--hosts` (8) host processes (`host.ts`), placed by
 * hash; a b3nd-core `Rig` in this process routes by the org in the URI,
 * one connection per node, one pattern per org.
 *
 * Writes `results/<orgs>-<layout>-<run>.json`. Every host removes its own
 * scratch directory when it exits; the driver checks it is gone.
 */

import { connection, Rig } from "@bandeira-tech/b3nd-core";
import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { prng, type Rand } from "../arena/fixture.ts";
import {
  bytesOf as rowBytes,
  copyPrefix,
  reconcile,
  retire,
  rowsUnder,
  sender,
} from "../arena/b/reshard.ts";
import {
  clientOf,
  type Conn,
  connectionsOf,
  cpuOf,
  failed,
  fdsOf,
  type Host,
  hostClientOf,
  load1,
  percentile,
  type Placement,
  put,
  rigOf,
  rssOf,
  startHost,
  summary,
  uptime,
} from "./hosts.ts";
import { jsonText } from "../../src/search/mod.ts";
import {
  bytesOf,
  hash,
  type Org,
  orgsOf,
  queryWord,
  recordOf,
  scopeOf,
  searchOf,
  type Tier,
  uriOf,
} from "./world.ts";

const flag = (name: string, fallback?: string) => {
  const hit = Deno.args.find((a) => a.startsWith(`--${name}=`));
  if (!hit && fallback === undefined) throw new Error(`--${name}= is required`);
  return hit ? hit.slice(name.length + 3) : fallback!;
};
const N = Number(flag("orgs"));
const LAYOUT = flag("layout");
const RUN = flag("run");
const MOVE = Deno.args.includes("--move");
const HOSTS_MAX = Number(flag("hosts", "8"));
const POLL = Number(flag("poll", "1000"));
const NODE_DEADLINE = Number(flag("node-deadline-ms", "1000"));
const BASE_PORT = Number(flag("port", "8800"));
const SKIP = new Set(flag("skip", "").split(",").filter((s) => s));
const SCRATCH = `/tmp/orgs-bench/${N}-${LAYOUT}-${RUN}`;
const HERE = new URL(".", import.meta.url).pathname;
const OUT = `${HERE}results/${N}-${LAYOUT}-${RUN}${MOVE ? "-move" : ""}.json`;
const rand = prng(hash(`${N}-${LAYOUT}-${RUN}`));
const now = () => performance.now();
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (...xs: unknown[]) =>
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...xs);

const result: Record<string, unknown> = {
  orgs: N,
  layout: LAYOUT,
  run: RUN,
  move: MOVE,
  poll: POLL,
  nodeDeadlineMs: NODE_DEADLINE,
  started: new Date().toISOString(),
  marks: [] as unknown[],
};

// ── the machine's rules ─────────────────────────────────────────────

async function arenaRunning(): Promise<boolean> {
  const out = await new Deno.Command("pgrep", {
    args: ["-fl", "driver/arena[.]ts"],
    stdout: "piped",
  }).output();
  // A deno process running the arena; not a shell whose command names it.
  return new TextDecoder().decode(out.stdout).split("\n")
    .some((l) => /\bdeno\b/.test(l) && l.includes("driver/arena.ts"));
}

async function freeGb(): Promise<number> {
  const out = await new Deno.Command("df", {
    args: ["-k", "/System/Volumes/Data"],
    stdout: "piped",
  }).output();
  const line = new TextDecoder().decode(out.stdout).trim().split("\n")[1];
  return Number(line.split(/\s+/)[3]) / 1024 / 1024;
}

/** Before a timed measurement: record load, and whether the arena runs. */
async function mark(phase: string) {
  const m = {
    phase,
    at: new Date().toISOString(),
    uptime: await uptime(),
    arena: await arenaRunning(),
    freeGb: Number((await freeGb()).toFixed(1)),
  };
  (result.marks as unknown[]).push(m);
  log(phase, m.uptime.replace(/^.*load/, "load"), m.arena ? "ARENA" : "");
  if (m.freeGb < 8) throw new Error(`disk: ${m.freeGb} GB free, below 8`);
}

/**
 * Wait while the arena measures, in 60 s polls, for up to 90 minutes per
 * arena session (shared by every run: the time the wait began is kept in
 * the scratch directory, and cleared once the arena is gone); then
 * measure anyway, and say so.
 */
const WAIT_SINCE = "/tmp/orgs-bench/arena-wait-since";
async function guard() {
  let waited = 0;
  while (await arenaRunning()) {
    let since = Date.now();
    try {
      since = Number(await Deno.readTextFile(WAIT_SINCE));
    } catch {
      await Deno.writeTextFile(WAIT_SINCE, String(since));
    }
    if (Date.now() - since > 90 * 60_000) {
      log("arena still running after 90 min: measuring anyway");
      result.arenaWaitTimedOut = true;
      break;
    }
    log("arena running: waiting 60 s");
    await pause(60_000);
    waited++;
  }
  if (!(await arenaRunning())) await Deno.remove(WAIT_SINCE).catch(() => {});
  result.arenaWaitedMin = waited;
  const gb = await freeGb();
  if (gb < 8) throw new Error(`disk: ${gb.toFixed(1)} GB free, below 8`);
}

// ── layout ──────────────────────────────────────────────────────────

const orgs = orgsOf(N);
const orgById = new Map(orgs.map((o) => [o.id, o]));

function shardOf(org: string, k: number) {
  return `s${hash(org) % k}`;
}

function nodeOf(org: Org): string {
  if (LAYOUT === "a") return org.id;
  if (LAYOUT === "c") {
    return org.tier === "large" ? org.id : shardOf(org.id, 16);
  }
  const k = Number(LAYOUT.slice(1));
  if (!(LAYOUT.startsWith("b") && k > 0)) throw new Error(`layout ${LAYOUT}`);
  return shardOf(org.id, k);
}

const byNode = new Map<string, string[]>();
for (const o of orgs) {
  const n = nodeOf(o);
  byNode.set(n, [...(byNode.get(n) ?? []), o.id]);
}
const H = Math.min(HOSTS_MAX, byNode.size);
const hostOfNode = (node: string) =>
  /^s\d+$/.test(node) ? Number(node.slice(1)) % H : hash(node) % H;
const placements: Placement[] = [...byNode].sort(([a], [b]) => a < b ? -1 : 1)
  .map(([node, os]) => ({ node, host: hostOfNode(node), orgs: os }));
const placementOf = new Map(placements.map((p) => [p.node, p]));
const nodeOfOrg = new Map<string, string>();
for (const p of placements) for (const o of p.orgs) nodeOfOrg.set(o, p.node);

result.nodes = placements.length;
result.hosts = H;
result.records = orgs.reduce((s, o) => s + o.records, 0);
result.tiers = Object.fromEntries(
  (["large", "medium", "small", "tiny"] as Tier[]).map((t) => {
    const of = orgs.filter((o) => o.tier === t);
    return [t, {
      orgs: of.length,
      records: of.reduce((s, o) => s + o.records, 0),
    }];
  }),
);
result.orgsPerNode = summary(placements.map((p) => p.orgs.length));
result.recordsPerNode = summary(
  placements.map((p) =>
    p.orgs.reduce((s, o) => s + orgById.get(o)!.records, 0)
  ),
);

// ── hosts and the rig ───────────────────────────────────────────────

let hosts: Host[] = [];
let hostBase = { rssMb: 0, fds: 0 };
const clients = new Map<string, ProtocolInterfaceNode>();
const clientFor = (node: string) => {
  let c = clients.get(node);
  if (!c) {
    c = clientOf(hosts[placementOf.get(node)!.host], node);
    clients.set(node, c);
  }
  return c;
};
let conns: Conn[] = [];
let rig: Rig;
function reroute() {
  for (const p of placements) clientFor(p.node);
  conns = connectionsOf(placements, clients);
  rig = rigOf(conns, conns);
}

async function exitHosts() {
  await Promise.all(hosts.map(async (h) => {
    try {
      await h.job({ op: "exit" });
    } catch (e) {
      log(`host ${h.index} exit: ${e}`);
    }
    await h.done;
  }));
  const left = await Deno.stat(SCRATCH).then(() => true, () => false);
  if (left) {
    // The hosts' parent scratch directory: empty once every host left.
    await Deno.remove(SCRATCH).catch((e) => log(`scratch left: ${e}`));
  }
  result.scratchRemoved =
    !(await Deno.stat(SCRATCH).then(() => true, () => false));
}

// ── measurements ────────────────────────────────────────────────────

function pick<T>(xs: T[], r: Rand = rand): T {
  return xs[Math.floor(r() * xs.length)];
}
function sample<T>(xs: T[], k: number, r: Rand = rand): T[] {
  const copy = [...xs];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, k);
}

async function seedAll() {
  await mark("seed");
  const t = now();
  const perHost = hosts.map(() => [] as Placement[]);
  for (const p of placements) perHost[p.host].push(p);
  await Promise.all(perHost.map(async (ps, i) => {
    for (const p of ps) {
      for (const id of p.orgs) {
        const o = orgById.get(id)!;
        for (let k = 0; k < o.records; k += 5_000) {
          await hosts[i].job({
            op: "seed",
            node: p.node,
            org: o,
            from: k,
            to: Math.min(o.records, k + 5_000),
          });
        }
      }
    }
  }));
  const writtenMs = now() - t;
  await Promise.all(
    hosts.map((h) => h.job({ op: "settle", timeoutMs: 1_800_000 })),
  );
  const settledMs = now() - t;
  result.seed = {
    records: result.records,
    writtenMs,
    settledMs,
    writtenPerS: (result.records as number) / (writtenMs / 1000),
    indexedPerS: (result.records as number) / (settledMs / 1000),
  };
  log("seed", result.seed);
}

async function idleCost() {
  await pause(5_000);
  await mark("idle");
  const before = await Promise.all(hosts.map(async (h) => ({
    cpu: await cpuOf(h.pid),
    stats: await h.stats(),
  })));
  const t = now();
  await pause(10_000);
  const s = (now() - t) / 1000;
  const after = await Promise.all(hosts.map(async (h) => ({
    cpu: await cpuOf(h.pid),
    stats: await h.stats(),
    rss: await rssOf(h.pid),
    fds: await fdsOf(h.pid),
  })));
  const open = after.reduce((x, a) => x + a.stats.open, 0);
  const cpuS = after.reduce((x, a, i) => x + a.cpu - before[i].cpu, 0) / s;
  const tails = after.reduce(
    (x, a, i) => x + a.stats.tails - before[i].stats.tails,
    0,
  ) / s;
  const rss = after.reduce((x, a) => x + a.rss, 0);
  const fds = after.reduce((x, a) => x + a.fds, 0);
  result.idle = {
    open,
    cpuCoresBusy: cpuS,
    cpuMsPerNodePerS: (cpuS * 1000) / open,
    tailsPerS: tails,
    rssMb: rss / 1e6,
    rssMbPerNode: rss / 1e6 / open,
    rssMbPerNodeLessHosts: (rss / 1e6 - hostBase.rssMb) / open,
    rssMbPerHost: after.map((a) => Math.round(a.rss / 1e6)),
    heapMb: after.reduce((x, a) => x + a.stats.memory.heapUsed, 0) / 1e6,
    fds,
    fdsPerNode: fds / open,
    fdsPerNodeLessHosts: (fds - hostBase.fds) / open,
    fdsPerHost: after.map((a) => a.fds),
  };
  log("idle", result.idle);
}

async function disk(label: string) {
  const per = new Map<string, { db: number; wal: number; shm: number }>();
  for await (const hostDir of Deno.readDir(SCRATCH)) {
    for await (const f of Deno.readDir(`${SCRATCH}/${hostDir.name}`)) {
      const m = /^(.*)\.db(-wal|-shm)?$/.exec(f.name);
      if (!m) continue;
      const size =
        (await Deno.stat(`${SCRATCH}/${hostDir.name}/${f.name}`)).size;
      const e = per.get(m[1]) ?? { db: 0, wal: 0, shm: 0 };
      if (m[2] === "-wal") e.wal += size;
      else if (m[2] === "-shm") e.shm += size;
      else e.db += size;
      per.set(m[1], e);
    }
  }
  const totals = [...per.values()].map((e) => e.db + e.wal + e.shm);
  const sum = (f: (e: { db: number; wal: number; shm: number }) => number) =>
    [...per.values()].reduce((s, e) => s + f(e), 0) / 1e6;
  const tiny = orgs.filter((o) =>
    o.tier === "tiny" && nodeOfOrg.get(o.id) === o.id
  )
    .map((o) => per.get(o.id)).filter((e) => e)
    .map((e) => (e!.db + e!.wal + e!.shm) / 1e3);
  const out = {
    nodes: per.size,
    totalMb: sum((e) => e.db + e.wal + e.shm),
    dbMb: sum((e) => e.db),
    walMb: sum((e) => e.wal),
    shmMb: sum((e) => e.shm),
    perNodeKb: summary(totals.map((x) => x / 1e3)),
    tinyNodeKb: tiny.length ? summary(tiny) : null,
    bytesPerRecord: (sum((e) => e.db + e.wal + e.shm) * 1e6) /
      (result.records as number),
  };
  result.disk ??= {} as Record<string, unknown>;
  (result.disk as Record<string, unknown>)[label] = out;
  log("disk", label, out.totalMb.toFixed(0), "MB");
}

const tierSample = (k: number) =>
  (["large", "medium", "small", "tiny"] as Tier[]).flatMap((t) =>
    sample(orgs.filter((o) => o.tier === t), k)
  );

async function searchOnce(r: Rig, org: string, word: string) {
  const t = now();
  const [[, payload]] = await r.read([searchOf(org, word)]);
  return { ms: now() - t, refused: failed(payload) };
}

/** Open every node again, untimed: one read touching every org. */
async function wakeAll() {
  await mark("wake-all");
  const t = now();
  const got = await rig.read(orgs.map((o) => searchOf(o.id, "ba")));
  result.wakeAll = {
    ms: now() - t,
    refused: got.filter(([, p]) => failed(p)).length,
  };
  log("wake all", result.wakeAll);
}

async function warmSearch() {
  await mark("warm");
  const chosen = tierSample(8);
  for (const o of chosen) await searchOnce(rig, o.id, queryWord(rand));
  const per: Record<string, number[]> = {};
  const all: number[] = [];
  let refused = 0;
  for (let round = 0; round < 25; round++) {
    for (const o of chosen) {
      const s = await searchOnce(rig, o.id, queryWord(rand));
      if (s.refused) refused++;
      (per[o.tier] ??= []).push(s.ms);
      all.push(s.ms);
    }
  }
  result.warm = {
    all: summary(all),
    refused,
    byTier: Object.fromEntries(
      Object.entries(per).map(([t, xs]) => [t, summary(xs)]),
    ),
  };
  log("warm", result.warm);
}

let written = 0;
const writtenUris: string[] = [];
/**
 * 16 writers, each sending 10 records to an org picked by its size, for
 * 10 s: through the rig (`via: "rig"`), or to the org's node client
 * directly (`via: "direct"`), which leaves out the rig's routing.
 */
async function writeThroughput(via: "rig" | "direct") {
  await mark(`writes-${via}`);
  const cumulative: number[] = [];
  orgs.reduce((s, o, i) => (cumulative[i] = s + o.records), 0);
  const total = cumulative[cumulative.length - 1];
  const weighted = () => {
    const x = rand() * total;
    let lo = 0;
    let hi = cumulative.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumulative[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    return orgs[lo];
  };
  const latency: number[] = [];
  let outputs = 0;
  const until = now() + 10_000;
  const t = now();
  await Promise.all(Array.from({ length: 16 }, async (_, loop) => {
    let n = 0;
    while (now() < until) {
      const o = weighted();
      const batch: [string, Uint8Array][] = [];
      for (let i = 0; i < 10; i++) {
        const uri = `${scopeOf(o.id)}notes/w${via}${loop}-${n++}`;
        batch.push([uri, bytesOf(recordOf(o, 1_000_000 + n))]);
      }
      const s = now();
      if (via === "rig") await put(rig, batch);
      else {
        const results = await clientFor(nodeOfOrg.get(o.id)!).receive(batch);
        if (!results.every((r) => r.accepted)) throw new Error("write refused");
      }
      latency.push(now() - s);
      outputs += batch.length;
      if (writtenUris.length < 100_000) {
        writtenUris.push(...batch.map(([u]) => u));
      }
    }
  }));
  const ms = now() - t;
  written += outputs;
  // Confirmed by reading back, never by the acks.
  const check = sample(writtenUris.filter((u) => u.includes(`/w${via}`)), 500);
  const got = await rig.read(check);
  const present = got.filter(([, p]) => p instanceof Uint8Array).length;
  result[via === "rig" ? "writes" : "writesDirect"] = {
    writers: 16,
    batch: 10,
    outputs,
    perS: outputs / (ms / 1000),
    batchMs: summary(latency),
    readBack: { asked: check.length, present },
  };
  log("writes", via, result[via === "rig" ? "writes" : "writesDirect"]);
}

async function newOrgs() {
  await mark("new-org");
  const out: { totalMs: number; routeMs: number; ackMs: number }[] = [];
  for (let i = 1; i <= 10; i++) {
    const id = `n${String(i).padStart(4, "0")}-${RUN}`.replace(
      /[^a-z0-9-]/g,
      "",
    );
    const org: Org = { id, tier: "tiny", records: 1, seed: hash(id) };
    const t0 = now();
    const node = LAYOUT === "a"
      ? id
      : LAYOUT === "c"
      ? shardOf(id, 16)
      : shardOf(id, Number(LAYOUT.slice(1)));
    const had = placementOf.get(node);
    if (had) had.orgs.push(id);
    else {
      const p = { node, host: hostOfNode(node), orgs: [id] };
      placements.push(p);
      placementOf.set(node, p);
    }
    orgs.push(org);
    orgById.set(id, org);
    nodeOfOrg.set(id, node);
    reroute();
    const routeMs = now() - t0;
    const token = `zq${hash(id + "x").toString(36)}`;
    await put(rig, [[uriOf(id, 0), bytesOf(recordOf(org, 0, token))]]);
    const ackMs = now() - t0;
    for (;;) {
      const [[, rows]] = await rig.read([searchOf(id, token)]);
      if (Array.isArray(rows) && rows.length > 1) break;
      if (now() - t0 > 30_000) throw new Error(`${id} not findable in 30 s`);
      await pause(2);
    }
    out.push({ totalMs: now() - t0, routeMs, ackMs });
  }
  result.newOrg = {
    findableMs: summary(out.map((o) => o.totalMs)),
    routeMs: summary(out.map((o) => o.routeMs)),
    firstWriteMs: summary(out.map((o) => o.ackMs)),
  };
  log("new org", result.newOrg);
}

async function coldWake() {
  await mark("cold");
  const nodes = LAYOUT === "a" ? tierSample(5).map((o) => o.id) : (() => {
    const shared = placements.filter((p) => p.orgs.length > 1).map((p) =>
      p.node
    );
    const out: string[] = [];
    while (out.length < 20) out.push(...sample(shared, 20 - out.length));
    return out;
  })();
  const first: number[] = [];
  const second: number[] = [];
  const byTier: Record<string, number[]> = {};
  for (const node of nodes) {
    const p = placementOf.get(node)!;
    await hosts[p.host].job({ op: "evict", nodes: [node] });
    await pause(50);
    const org = pick(p.orgs);
    const a = await searchOnce(rig, org, queryWord(rand));
    const b = await searchOnce(rig, org, queryWord(rand));
    first.push(a.ms);
    second.push(b.ms);
    if (LAYOUT === "a") (byTier[orgById.get(org)!.tier] ??= []).push(a.ms);
  }
  result.cold = {
    firstSearch: summary(first),
    nextSearch: summary(second),
    byTier: Object.fromEntries(
      Object.entries(byTier).map(([t, xs]) => [t, summary(xs)]),
    ),
  };
  log("cold", result.cold);
}

/** Write a record holding a new token to `org`, and time until a search finds it. */
async function freshness(org: string): Promise<number> {
  const token = `zq${Math.floor(rand() * 2 ** 40).toString(36)}`;
  const uri = `${scopeOf(org)}notes/f${token}`;
  const t = now();
  await put(rig, [[uri, bytesOf({ title: `probe ${token}` })]]);
  for (;;) {
    const [[, rows]] = await rig.read([searchOf(org, token)]);
    if (Array.isArray(rows) && rows.length > 1) return now() - t;
    if (now() - t > 30_000) return now() - t;
    await pause(2);
  }
}

async function hotOrg() {
  await mark("hot");
  const large = orgs.filter((o) => o.tier === "large" && !o.id.startsWith("n"));
  const hot = large.sort((a, b) => b.records - a.records)[0];
  const hotNode = nodeOfOrg.get(hot.id)!;
  const hotHost = placementOf.get(hotNode)!.host;
  const pool = orgs.filter((o) =>
    o.id !== hot.id && o.tier !== "large" && !o.id.startsWith("n")
  );
  const groups: Record<string, string[]> = {
    sameNode: sample(
      pool.filter((o) => nodeOfOrg.get(o.id) === hotNode).map((o) => o.id),
      8,
    ),
    sameHost: sample(
      pool.filter((o) =>
        nodeOfOrg.get(o.id) !== hotNode &&
        placementOf.get(nodeOfOrg.get(o.id)!)!.host === hotHost
      ).map((o) => o.id),
      8,
    ),
    otherHost: sample(
      pool.filter((o) =>
        placementOf.get(nodeOfOrg.get(o.id)!)!.host !== hotHost
      ).map((o) => o.id),
      8,
    ),
  };
  for (const k of Object.keys(groups)) {
    if (groups[k].length === 0) delete groups[k];
  }
  const phase = async (ms: number, writing: boolean) => {
    const searches: Record<string, number[]> = {};
    const fresh: Record<string, number[]> = {};
    const until = now() + ms;
    let hotOutputs = 0;
    const hotLatency: number[] = [];
    const t = now();
    const tasks: Promise<unknown>[] = [];
    for (const [g, members] of Object.entries(groups)) {
      tasks.push((async () => {
        while (now() < until) {
          const s = await searchOnce(rig, pick(members), queryWord(rand));
          (searches[g] ??= []).push(s.ms);
          await pause(5);
        }
      })());
      tasks.push((async () => {
        while (now() < until) {
          (fresh[g] ??= []).push(await freshness(pick(members)));
          await pause(200);
        }
      })());
    }
    if (writing) {
      for (let loop = 0; loop < 4; loop++) {
        tasks.push((async () => {
          let n = 0;
          while (now() < until) {
            const batch: [string, Uint8Array][] = [];
            for (let i = 0; i < 50; i++) {
              batch.push([
                `${scopeOf(hot.id)}tasks/h${RUN}-${loop}-${n++}`,
                bytesOf(recordOf(hot, 2_000_000 + loop * 1_000_000 + n)),
              ]);
            }
            const s = now();
            await put(rig, batch);
            hotLatency.push(now() - s);
            hotOutputs += batch.length;
          }
        })());
      }
    }
    await Promise.all(tasks);
    const sec = (now() - t) / 1000;
    return {
      searches: Object.fromEntries(
        Object.entries(searches).map(([g, xs]) => [g, summary(xs)]),
      ),
      freshness: Object.fromEntries(
        Object.entries(fresh).map(([g, xs]) => [g, summary(xs)]),
      ),
      hotPerS: hotOutputs / sec,
      hotBatchMs: summary(hotLatency),
    };
  };
  const baseline = await phase(10_000, false);
  const during = await phase(15_000, true);
  await pause(3_000);
  result.hot = {
    org: hot.id,
    records: hot.records,
    node: hotNode,
    orgsOnNode: placementOf.get(hotNode)!.orgs.length,
    groups: Object.fromEntries(
      Object.entries(groups).map(([g, m]) => [g, m.length]),
    ),
    baseline,
    during,
  };
  log("hot", JSON.stringify(result.hot));
}

function classify(payloads: unknown[]) {
  const refused = payloads.filter(failed).length;
  return refused === 0
    ? "complete"
    : refused === payloads.length
    ? "blank"
    : "partial";
}

/**
 * One search word across `size` orgs at once, through a rig with
 * `readFailure` and a read deadline (or none). Variants: `node`, the rig
 * with one connection per node (every layout); `host` (layout a only), one
 * connection per host, the host routing each locator to its org's node.
 */
async function fanOut(label: string, cold: boolean) {
  await mark(`fanout-${label}`);
  const all = orgs.filter((o) => !o.id.startsWith("n")).map((o) => o.id);
  const sizes = [
    ...new Set([10, 100, all.length].filter((s) => s <= all.length)),
  ];
  const deadlines: (number | null)[] = [300, 500, null];
  const out: Record<string, unknown> = {};
  // What the rig alone costs, its nodes answering at once from memory.
  const rigOnly: Record<string, number> = {};
  if (!cold) {
    const stubs = conns.map((c) =>
      connection(
        {
          read: (ls: string[]) =>
            Promise.resolve(ls.map((l) => [l, [[`${l}x`, new Uint8Array(8)]]])),
        } as unknown as ProtocolInterfaceNode,
        [...c.patterns],
        { id: c.id },
      )
    );
    const stubRig = rigOf(stubs, stubs, 10_000);
    for (const size of sizes) {
      const xs: number[] = [];
      for (let i = 0; i < 3; i++) {
        const locs = sample(all, size).map((o) => searchOf(o, "ba"));
        const t = now();
        await stubRig.read(locs);
        xs.push(now() - t);
      }
      rigOnly[size] = percentile(xs, 50)!;
    }
  }
  const variants: [string, () => Conn[]][] = [["node", () => conns]];
  if (LAYOUT === "a") {
    const hostConns = hosts.map((h) =>
      connection(
        hostClientOf(h),
        placements.filter((p) => p.host === h.index).flatMap((p) =>
          p.orgs.map((o) => `${scopeOf(o)}**`)
        ),
        { id: `h${h.index}` },
      )
    );
    variants.push(["host", () => hostConns]);
  }
  for (const [variant, routes] of variants) {
    const rigFor = new Map<string, Rig>();
    for (const size of cold ? [all.length] : sizes) {
      for (const d of deadlines) {
        // One request per node: at a thousand nodes and up each read opens
        // that many sockets, so few reads, 35 s apart (TIME_WAIT is 30 s
        // here), to leave the machine's ephemeral ports to everyone else.
        const wide = variant === "node" && routes().length >= 1000 &&
          size >= 1000;
        const queries = cold ? 1 : wide ? 3 : size >= 1000 ? 10 : 20;
        const counts = { complete: 0, partial: 0, blank: 0 };
        const ms: number[] = [];
        const answered: number[] = [];
        const reasons: Record<string, number> = {};
        for (let q = 0; q < queries; q++) {
          if (cold) {
            await Promise.all(
              hosts.map((h) => h.job({ op: "evict", nodes: "all" })),
            );
            await pause(200);
          }
          const word = queryWord(rand);
          const locs = sample(all, size).map((o) => searchOf(o, word));
          const key = String(d);
          let r = rigFor.get(key);
          if (!r) {
            r = rigOf(routes(), routes(), d ?? undefined);
            rigFor.set(key, r);
          }
          const t = now();
          const got = await r.read(locs);
          ms.push(now() - t);
          const payloads = got.map(([, p]) => p);
          counts[classify(payloads)]++;
          for (const p of payloads.filter(failed)) {
            const r = (p as { refused: { code?: string; message?: string } })
              .refused;
            const why = `${r.code}: ${
              String(r.message).replace(/route \S+ /, "route * ").slice(0, 70)
            }`;
            reasons[why] = (reasons[why] ?? 0) + 1;
          }
          answered.push(payloads.filter((p) => !failed(p)).length / size);
          await pause(wide ? 35_000 : cold ? 0 : 100);
        }
        out[`${variant}:${size}@${d ?? "none"}`] = {
          variant,
          size,
          deadlineMs: d,
          queries,
          ...counts,
          answeredShare: summary(answered),
          ms: summary(ms),
          reasons,
        };
      }
    }
  }
  result.fanout ??= {} as Record<string, unknown>;
  (result.fanout as Record<string, unknown>)[label] = {
    rigOnlyMs: rigOnly,
    cells: out,
  };
  log("fanout", label, JSON.stringify(out));
}

// ── the move: promote an org from a shared node to its own ──────────

async function promote() {
  const candidates = orgs.filter((o) =>
    o.tier === "medium" &&
    placementOf.get(nodeOfOrg.get(o.id)!)!.orgs.length > 1
  );
  const g = candidates.sort((a, b) => b.records - a.records)[0];
  const S = nodeOfOrg.get(g.id)!;
  const sp = placementOf.get(S)!;
  const GROWN = 20_000;
  const scope = scopeOf(g.id);
  await mark("move-grow");
  // It grew: on the shared node, through the node's own client.
  for (let k = g.records; k < GROWN; k += 5_000) {
    await hosts[sp.host].job({
      op: "seed",
      node: S,
      org: g,
      from: k,
      to: Math.min(GROWN, k + 5_000),
    });
  }
  await hosts[sp.host].job({ op: "settle", nodes: [S], timeoutMs: 600_000 });
  // The truth: every record as written, the driver's own record of it.
  const truth = new Map<string, Uint8Array>();
  for (let k = 0; k < GROWN; k++) {
    truth.set(uriOf(g.id, k), bytesOf(recordOf(g, k)));
  }

  const P = `p-${g.id}`;
  const pp: Placement = { node: P, host: hash(P) % H, orgs: [] };
  placements.push(pp);
  placementOf.set(P, pp);
  const sClient = clientFor(S);
  const pClient = clientFor(P);
  /** Where G's writes go now: the shared node, both, then its own. */
  let writeTo: string[] = [S];
  const removeOn = (node: string) => async (uris: string[]) => {
    await hosts[placementOf.get(node)!.host].job({ op: "remove", node, uris });
  };

  // Live load: G written every 20 ms (put 50 %, edit 35 %, remove 15 %),
  // its neighbours on S written too; readers search G and a neighbour.
  let stop = false;
  let moving: "before" | "during" | "after" = "before";
  const writes = { before: 0, during: 0, after: 0 };
  const touched = new Set<string>();
  let live = 0;
  const writer = (async () => {
    while (!stop) {
      const x = rand();
      const keys = [...truth.keys()];
      if (x < 0.5) {
        const uri = `${scope}notes/live${RUN}-${live++}`;
        const bytes = bytesOf(recordOf(g, 5_000_000 + live, `zq${live}`));
        touched.add(uri);
        await put(rig, [[uri, bytes]]);
        truth.set(uri, bytes);
      } else if (x < 0.85) {
        const uri = pick(keys);
        const bytes = bytesOf({ title: `edited ${live++}`, at: Date.now() });
        touched.add(uri);
        await put(rig, [[uri, bytes]]);
        truth.set(uri, bytes);
      } else {
        const uri = pick(keys);
        touched.add(uri);
        // Removal in each owning node's own process, never over HTTP.
        for (const n of [...writeTo]) await removeOn(n)([uri]);
        truth.delete(uri);
      }
      writes[moving]++;
      await pause(20);
    }
  })();
  const neighbours = sp.orgs.filter((o) => o !== g.id);
  const neighbourWriter = (async () => {
    let n = 0;
    while (!stop) {
      const o = orgById.get(pick(neighbours))!;
      await put(rig, [[
        `${scopeOf(o.id)}notes/nb${RUN}-${n++}`,
        bytesOf(recordOf(o, 3_000_000 + n)),
      ]]);
      await pause(50);
    }
  })();
  const reads: Record<
    string,
    { ms: number[]; refused: number; errors: number }
  > = {};
  const reader = (async () => {
    while (!stop) {
      for (const [who, org] of [["g", g.id], ["neighbour", pick(neighbours)]]) {
        const key = `${who}-${moving}`;
        const r = (reads[key] ??= { ms: [], refused: 0, errors: 0 });
        try {
          const s = await searchOnce(rig, org, queryWord(rand));
          r.ms.push(s.ms);
          if (s.refused) r.refused++;
        } catch {
          r.errors++;
        }
      }
      await pause(100);
    }
  })();

  await pause(10_000);
  await mark("move");
  moving = "during";
  const t0 = now();
  // 1. Dual-write: G's writes go to S and P; reads stay on S.
  writeTo = [S, P];
  const pConn = (orgsOnP: string[]) =>
    connectionsOf([{ node: P, host: pp.host, orgs: orgsOnP }], clients)[0];
  conns = connectionsOf(placements, clients);
  rig = rigOf(conns, [...conns, pConn([g.id])]);
  // 2. Copy, each page read back from P before the next goes.
  const send = sender(pClient, P);
  const copy = await copyPrefix(sClient, send, pClient, scope, 500);
  log("copied", copy);
  const copyEnd = now();
  // 3. Reconcile until a pass reads both sides equal.
  const passes: unknown[] = [];
  for (let i = 0; i < 10; i++) {
    const r = await reconcile(
      sClient,
      pClient,
      (o) => send.send(o),
      removeOn(P),
      scope,
      500,
    );
    passes.push(r);
    log("reconcile", r);
    if (r.differed === 0) break;
  }
  // 4. In step and findable on P: its follower, then a search per record.
  const findT = now();
  // In step: what its stream has yielded is indexed (a write every 20 ms
  // keeps the journal from going idle, so caughtUp would wait it out).
  for (;;) {
    const { lag } = await hosts[pp.host].job({ op: "lag", nodes: [P] }) as {
      lag: Record<string, { inStep: boolean; pending: number } | null>;
    };
    if (lag[P]?.inStep && lag[P]!.pending === 0) break;
    if (now() - copyEnd > 600_000) throw new Error("new node not in step");
    await pause(5);
  }
  const inStepMs = now() - copyEnd;
  const probe = [
    ...sample([...truth.keys()].filter((u) => !u.includes("/live")), 300),
    ...[...truth.keys()].filter((u) => u.includes("/live")),
  ];
  let misses = 0;
  for (const uri of probe) {
    const bytes = truth.get(uri);
    if (!bytes) continue;
    // Up to 8 of the record's own words, the longest first: few records
    // hold them all.
    const text = jsonText(uri, bytes) ?? "";
    const words = [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u))]
      .filter((w) => w.length > 1).sort((a, b) => b.length - a.length)
      .slice(0, 8).join(" ");
    let found = false;
    for (let attempt = 0; attempt < 50 && !found; attempt++) {
      let locator: string | null = `${scope}**?fn=find&search=${
        encodeURIComponent(words)
      }&limit=500`;
      while (locator !== null && !found) {
        const [[, rows]]: Output[] = await pClient.read([locator]);
        locator = null;
        for (const row of (Array.isArray(rows) ? rows : []) as Output[]) {
          if (row[0] === uri) found = true;
          const next = (row[1] as { next?: unknown } | null)?.next;
          if (typeof next === "string") locator = row[0];
        }
      }
      if (!found && truth.get(uri) !== bytes) found = true; // changed meanwhile
      if (!found) await pause(100);
    }
    if (!found) {
      misses++;
      log("not findable on the new node:", uri, words);
    }
  }
  const findableMs = now() - t0;
  const probeMs = now() - findT;
  log("findable on the new node", { probe: probe.length, misses, findableMs });
  // 5. Flip: G's reads and writes go to P alone.
  sp.orgs = sp.orgs.filter((o) => o !== g.id);
  pp.orgs = [g.id];
  nodeOfOrg.set(g.id, P);
  writeTo = [P];
  reroute();
  const flipAt = now();
  // 6. Retire in S's own process; again for any write sent under the old routes.
  const r1 = await retire(sClient, removeOn(S), scope, 500);
  await pause(2_000);
  const r2 = await retire(sClient, removeOn(S), scope, 500);
  const moveMs = now() - t0;
  log("retired", r1, r2);
  moving = "after";
  await pause(10_000);
  stop = true;
  await Promise.all([writer, neighbourWriter, reader]);
  await send.drain();

  // Proof: read P back against the truth; S must hold nothing under G.
  await mark("move-check");
  const onP = await rowsUnder(pClient, scope, 500);
  const onS = await rowsUnder(sClient, scope, 500);
  let missing = 0;
  let wrong = 0;
  let extra = 0;
  const same = (a: Uint8Array, b: Uint8Array) =>
    a.byteLength === b.byteLength && a.every((x, i) => x === b[i]);
  for (const [uri, bytes] of truth) {
    const got = onP.get(uri);
    if (!got) missing++;
    else if (!same(rowBytes(got)!, bytes)) wrong++;
  }
  for (const uri of onP.keys()) if (!truth.has(uri)) extra++;
  result.move = {
    org: g.id,
    from: S,
    orgsOnShared: sp.orgs.length + 1,
    records: GROWN,
    outputsMoved: copy.outputs,
    copyMs: copy.ms,
    outputsPerS: copy.outputs / (copy.ms / 1000),
    resent: copy.resent,
    settledMs: summary(send.settledMs),
    reconcile: passes,
    inStepAfterCopyMs: inStepMs,
    findableProbe: { asked: probe.length, misses, ms: probeMs },
    startToFindableMs: findableMs,
    flipAtMs: flipAt - t0,
    retire: [r1, r2],
    moveMs,
    writes,
    touched: touched.size,
    truth: truth.size,
    onNew: onP.size,
    lost: { missing, wrong, extra },
    leftOnOld: onS.size,
    reads: Object.fromEntries(
      Object.entries(reads).map(([k, v]) => [k, {
        ...summary(v.ms),
        refused: v.refused,
        errors: v.errors,
      }]),
    ),
  };
  log("move", JSON.stringify(result.move));
}

// ── run ─────────────────────────────────────────────────────────────

if (!Deno.args.includes("--no-guard")) await guard();
await Deno.mkdir(`${HERE}results`, { recursive: true });
log(`${N} orgs, layout ${LAYOUT}: ${placements.length} nodes on ${H} hosts`);
try {
  hosts = await Promise.all(
    Array.from(
      { length: H },
      (_, i) =>
        startHost(i, BASE_PORT + i, `${SCRATCH}/h${i}`, {
          poll: POLL,
          deadlineMs: NODE_DEADLINE,
          maxOpen: 0,
        }),
    ),
  );
  result.hostPids = hosts.map((h) => h.pid);
  const base = await Promise.all(hosts.map(async (h) => ({
    rss: await rssOf(h.pid),
    fds: await fdsOf(h.pid),
  })));
  hostBase = {
    rssMb: base.reduce((x, b) => x + b.rss, 0) / 1e6,
    fds: base.reduce((x, b) => x + b.fds, 0),
  };
  result.hostBaseline = hostBase;
  reroute();
  await seedAll();
  if (MOVE) {
    await promote();
  } else {
    if (!SKIP.has("idle")) await idleCost();
    await disk("open");
    // At rest, as a hibernated node keeps it: every node closed.
    const ev = await Promise.all(
      hosts.map((h) => h.job({ op: "evict", nodes: "all" })),
    );
    result.evictAllMs = Math.max(...ev.map((e) => e.ms as number));
    await disk("rest");
    await wakeAll();
    if (!SKIP.has("warm")) await warmSearch();
    if (!SKIP.has("writes")) {
      await writeThroughput("rig");
      await writeThroughput("direct");
    }
    if (!SKIP.has("new")) await newOrgs();
    if (!SKIP.has("cold")) await coldWake();
    if (!SKIP.has("hot")) await hotOrg();
    if (!SKIP.has("fanout")) await fanOut("warm", false);
    if (!SKIP.has("fanout")) await fanOut("cold", true);
  }
  result.load1End = load1();
} catch (e) {
  result.error = String(e instanceof Error ? e.stack : e);
  log("FAILED", e);
} finally {
  await exitHosts();
  result.ended = new Date().toISOString();
  await Deno.writeTextFile(OUT, JSON.stringify(result, null, 1));
  log(`wrote ${OUT}; scratch removed: ${result.scratchRemoved}`);
}
Deno.exit(result.error ? 1 : 0);
