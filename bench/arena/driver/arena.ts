/**
 * The search arena: real apps on timers, two architectures for search
 * over a person's data, measured live and shown on a dashboard.
 *
 *     deno task arena [--scale=1] [--duration=180] [--typists=8] [--port=0]
 *
 * See RESULTS.md for what each architecture is and what was measured.
 */

import { HttpClient, httpOutputsFrame, MOVE } from "../move.ts";
import "./measure.ts";
import { type AppEntry, APPS, LATE_APPS } from "../apps/registry.ts";
import {
  APPS_ROOT,
  buildWorld,
  ORGS_ROOT,
  type Person,
  placeRoot,
  recordUri,
  type World,
} from "../world.ts";
import { interpret } from "../../../src/search/declaration.ts";
import { matches, parseSearch, type TextOf } from "../../../src/search/text.ts";
import { DECODERS } from "../b/decoders.ts";
import { declarationOutput } from "../b/seed.ts";
import { writeGrants, writeMembers, writeSeed } from "./seed.ts";
import {
  containerStats,
  freePort,
  kill,
  type Proc,
  removeVia,
  sample,
  start,
  waitReady,
} from "./procs.ts";
import {
  aBackend,
  type Answer,
  type Arch,
  ARCHS,
  b0InWorker,
  type Backend,
  bBackend,
} from "./omnibar.ts";
import { aTarget, bTarget, Lane, Truth, type WriteOp } from "./writers.ts";
import {
  nodesOf,
  type NodeSpec,
  shardOf,
  STRATEGIES,
  type StrategyArch,
} from "./strategies.ts";
import {
  copyPrefix,
  reconcile,
  type ReconcileStats,
  retire,
  rowsUnder,
  sender,
} from "../b/reshard.ts";
import { isSearchRefusal } from "../../../src/search/refusal.ts";
import { connection } from "@bandeira-tech/b3nd-core";
import { mean, pct } from "./measure.ts";

// ── knobs ──────────────────────────────────────────────────────────

const flag = (name: string, fallback: string) =>
  Deno.args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ??
    fallback;
const K = {
  scale: Number(flag("scale", "1")),
  duration: Number(flag("duration", "240")),
  typists: Number(flag("typists", "8")),
  seed: Number(flag("seed", "7")),
  keyMs: Number(flag("key-ms", "120")),
  debounceMs: Number(flag("debounce-ms", "250")),
  writeMs: Number(flag("write-ms", "250")),
  probeMs: Number(flag("probe-ms", "2500")),
  foldMs: Number(flag("fold-ms", "5000")),
  failMs: Number(flag("fail-ms", "15000")),
  timeoutMs: Number(flag("timeout-ms", "10000")),
  /** ms a node lets a read wait on Elasticsearch or Neo4j, then refuses. */
  deadlineMs: Number(flag("deadline-ms", "2000")),
  port: Number(flag("port", "0")),
  engines: flag("engines", "fts5,es,neo4j").split(","),
  failures: flag("failures", "on") === "on",
  fifth: flag("fifth", "on") === "on",
  hold: flag("hold", "off") === "on",
  /**
   * `on`: once the results file is written and every process stopped, the
   * run removes its own scratch directory (/tmp/arena/<run>: the world,
   * the seed files, each node's database and log).
   */
  cleanup: flag("cleanup", "off") === "on",
  /** B0 shares the machine; off measures the others without its load. */
  b0: flag("b0", "on") === "on",
  /**
   * `engines`: A1, A2, B0 and one node per engine. `strategies`: A2 and
   * the routing strategies of strategies.ts, each a rig and its nodes.
   * `reshard`: A2, S-shared and S-shard2, and two live moves (see
   * "resharding drills" below): notes off the shared node onto a node of
   * its own, and two shards grown to four.
   */
  suite: flag("suite", "engines"),
  /** ms the resharding checker runs before and after each move. */
  aroundMs: Number(flag("around-ms", "30000")),
  /** Rows per page when a move reads a prefix. */
  movePage: Number(flag("move-page", "500")),
  /**
   * How a move keeps the writes made while it copies: `dual` (the rig
   * writes to both nodes until the flip) or `catchup` (writes stay on the
   * old node; after the flip one pass copies what changed there), the
   * control the arena measures `dual` against.
   */
  moveMode: flag("move-mode", "dual"),
  /** Which b3nd-move every B node and client speaks (see move.ts). */
  move: MOVE,
  esUrl: flag("es-url", "http://127.0.0.1:9200"),
  neo4jUrl: flag("neo4j-url", "http://127.0.0.1:7478"),
  /** Elasticsearch `refresh` behind the follower: false, true or wait_for. */
  esRefresh: flag("es-refresh", "true"),
  neo4jContainer: flag("neo4j-container", "b3nd-search-neo4j-arena"),
  esContainer: flag("es-container", "b3nd-search-es"),
  out: flag("out", new URL("../results", import.meta.url).pathname),
};
// The B0 worker loads move.ts from the environment, not from argv.
Deno.env.set("ARENA_MOVE", MOVE);
const RUN = `scale${K.scale}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
const DIR = `/tmp/arena/${RUN}`;
/** Unique per run, so runs side by side never touch each other's indexes. */
const ES_PREFIX = `arena-${RUN.toLowerCase()}`;
await Deno.mkdir(DIR, { recursive: true });
await Deno.mkdir(K.out, { recursive: true });

const ENGINE_ARCH: Record<string, Arch> = {
  none: "B0",
  fts5: "B-FTS5",
  es: "B-ES",
  neo4j: "B-Neo4j",
};
if (!["engines", "strategies", "reshard"].includes(K.suite)) {
  throw new Error("--suite= is engines, strategies or reshard");
}
if (K.moveMode !== "dual" && K.moveMode !== "catchup") {
  throw new Error("--move-mode= is dual or catchup");
}
if (K.suite === "reshard") {
  // The moves are the drill: no kills, no fifth app in the same run.
  K.failures = false;
  K.fifth = false;
}
const isStrategy = (a: Arch): a is StrategyArch =>
  (STRATEGIES as readonly Arch[]).includes(a);
const archs = ARCHS.filter((a) =>
  K.suite === "strategies"
    ? a === "A2" || isStrategy(a)
    : K.suite === "reshard"
    ? a === "A2" || a === "S-shared" || a === "S-shard2"
    : a.startsWith("A") || (a === "B0" && K.b0) ||
      K.engines.some((e) => ENGINE_ARCH[e] === a)
);

// ── log and state the dashboard reads ──────────────────────────────

const T0 = performance.now();
const now = () => performance.now() - T0;
const log: { t: number; text: string }[] = [];
function say(text: string) {
  log.push({ t: now(), text });
  if (log.length > 200) log.shift();
  console.log(`[${(now() / 1000).toFixed(1)}s] ${text}`);
}
let phase = "setup";
/** Windows where a failure or the fifth app was in play. */
const windows: {
  name: string;
  /** What the dashboard prints over the window. */
  short: string;
  archs: Arch[] | "all";
  from: number;
  to: number;
}[] = [];
const inWindow = (t: number, arch: Arch) =>
  windows.find((w) =>
    (w.archs === "all" || w.archs.includes(arch)) && t >= w.from &&
    t <= w.to
  );

// ── the world, on disk ─────────────────────────────────────────────

say(`run ${RUN}: scale ${K.scale}, writing the world to ${DIR}`);
const world: World = buildWorld({ scale: K.scale, seed: K.seed });
const startedAt = Date.now();
const seedRecs = await writeSeed(DIR, world, APPS, startedAt);
const members = await writeMembers(DIR, world);
let grants = await writeGrants(DIR, world, APPS);
const truth = new Truth();
for (const r of seedRecs) truth.add(r);
const outputsCount = seedRecs.reduce(
  (n, r) => n + 1 + (r.siblings?.length ?? 0),
  0,
);
say(
  `${seedRecs.length} records (${outputsCount} with their leaves) in ${world.orgs.length} orgs, ${world.people.length} people`,
);

let live: AppEntry[] = [...APPS];

// ── processes ──────────────────────────────────────────────────────

const procs: Proc[] = [];
const usesEs = K.suite !== "reshard" &&
  (K.engines.includes("es") || K.suite === "strategies");
const usesContainers = usesEs ||
  (K.suite !== "reshard" && K.engines.includes("neo4j"));
/** Stop every process and drop this run's Elasticsearch indexes. */
async function teardown(): Promise<void> {
  for (const p of procs) await kill(p);
  // A run without Elasticsearch leaves the shared cluster alone.
  if (!usesEs) return;
  try {
    const es =
      await (await fetch(`${K.esUrl}/_cat/indices/${ES_PREFIX}-*?format=json`))
        .json() as { index: string }[];
    for (const { index } of es) {
      await fetch(`${K.esUrl}/${index}`, { method: "DELETE" }).then((r) =>
        r.text()
      );
    }
    say(`deleted ${es.length} Elasticsearch indexes ${ES_PREFIX}-*`);
  } catch (e) {
    say(`could not delete Elasticsearch indexes: ${e}`);
  }
}
// A run that fails still leaves nothing running and no indexes behind.
globalThis.addEventListener("unhandledrejection", async (e) => {
  e.preventDefault();
  console.error("the run failed:", e.reason);
  await teardown();
  Deno.exit(1);
});
const aPorts = new Map<string, number>(); // `${arch}|${app}`
const bPorts = new Map<Arch, number>();
const healthz = (port: number) => async () =>
  (await fetch(`http://127.0.0.1:${port}/healthz`)).ok;
const lagOf = async (port: number) =>
  await (await fetch(`http://127.0.0.1:${port}/arena/lag`)).json();

async function aProc(
  arch: "A1" | "A2",
  e: AppEntry,
  seedFile: string,
): Promise<Proc> {
  const port = await freePort();
  aPorts.set(`${arch}|${e.model.name}`, port);
  const name = `${arch} ${e.model.name}`;
  return {
    name,
    arch,
    app: e.model.name,
    port,
    args: [
      e.aService,
      `--flavour=${arch === "A1" ? "like" : "fts"}`,
      `--port=${port}`,
      `--db=${DIR}/${arch}-${e.model.name}.db`,
      `--seed=${DIR}/${seedFile}`,
      `--members=${members}`,
    ],
    log: `${DIR}/${arch}-${e.model.name}.log`,
    child: null,
    pid: null,
    up: false,
    cpuPct: null,
    rssMb: null,
    ready: healthz(port),
  };
}

async function bProc(engine: string): Promise<Proc> {
  const port = await freePort();
  const arch = ENGINE_ARCH[engine];
  bPorts.set(arch, port);
  return {
    name: arch,
    arch,
    port,
    args: [
      new URL("../b/node.ts", import.meta.url).pathname,
      `--engine=${engine}`,
      `--port=${port}`,
      `--db=${DIR}/${arch}.db`,
      `--seed=${DIR}`,
      `--grants=${grants}`,
      "--batch=500",
      "--retry=500",
      `--es-url=${K.esUrl}`,
      `--es-prefix=${ES_PREFIX}`,
      `--es-refresh=${K.esRefresh}`,
      `--neo4j-url=${K.neo4jUrl}`,
      `--deadline-ms=${K.deadlineMs}`,
      `--move=${K.move}`,
    ],
    log: `${DIR}/${arch}.log`,
    child: null,
    pid: null,
    up: false,
    cpuPct: null,
    rssMb: null,
    ready: async () => (await lagOf(port)).ready === true,
    jobs: { writer: null, waiting: new Map() },
  };
}

/** The strategies' nodes and rigs: ports, and what each node holds. */
const sNodes = new Map<
  string,
  { arch: StrategyArch; spec: NodeSpec; port: number }
>();
const sRigs = new Map<StrategyArch, number>();
const allPlaces = world.spaces.map((s) => s.place);
const nodeName = (arch: StrategyArch, id: string) => `${arch} ${id}`;
async function strategyNodeProc(
  arch: StrategyArch,
  spec: NodeSpec,
  seedDir = DIR,
): Promise<Proc> {
  const port = await freePort();
  const name = nodeName(arch, spec.id);
  sNodes.set(name, { arch, spec, port });
  const file = `${DIR}/${arch}-${spec.id}`;
  const args = [
    new URL("../b/node.ts", import.meta.url).pathname,
    `--engine=${spec.engine}`,
    `--port=${port}`,
    `--db=${file}.db`,
    `--seed=${seedDir}`,
    `--grants=${grants}`,
    "--batch=500",
    "--retry=500",
    `--es-url=${K.esUrl}`,
    `--es-prefix=${ES_PREFIX}-${arch.toLowerCase()}-${spec.id}`,
    `--es-refresh=${K.esRefresh}`,
    `--neo4j-url=${K.neo4jUrl}`,
    `--deadline-ms=${K.deadlineMs}`,
    `--move=${K.move}`,
  ];
  if (spec.apps) args.push(`--apps=${spec.apps.join(",")}`);
  if (spec.places) {
    await Deno.writeTextFile(
      `${file}.places.json`,
      JSON.stringify(spec.places),
    );
    args.push(`--places=${file}.places.json`);
  }
  return {
    name,
    arch,
    port,
    args,
    log: `${file}.log`,
    child: null,
    pid: null,
    up: false,
    cpuPct: null,
    rssMb: null,
    ready: async () => (await lagOf(port)).ready === true,
    jobs: { writer: null, waiting: new Map() },
  };
}
const routesFile = (arch: StrategyArch) => `${DIR}/routes-${arch}.json`;
const writeRoutes = (arch: StrategyArch) =>
  Deno.writeTextFile(
    routesFile(arch),
    JSON.stringify(
      [...sNodes.values()].filter((n) => n.arch === arch).map((n) => ({
        id: n.spec.id,
        url: `http://127.0.0.1:${n.port}`,
        patterns: n.spec.patterns,
      })),
    ),
  );
async function rigProc(arch: StrategyArch): Promise<Proc> {
  const port = await freePort();
  sRigs.set(arch, port);
  bPorts.set(arch, port);
  return {
    name: `${arch} rig`,
    arch,
    port,
    args: [
      new URL("../b/rig.ts", import.meta.url).pathname,
      `--port=${port}`,
      `--grants=${grants}`,
      `--routes=${routesFile(arch)}`,
      `--move=${K.move}`,
    ],
    log: `${DIR}/${arch}-rig.log`,
    child: null,
    pid: null,
    up: false,
    cpuPct: null,
    rssMb: null,
    ready: async () => (await lagOf(port)).ready === true,
  };
}
/**
 * A strategy's routing rule, as the driver uses it to place a removal:
 * every node whose patterns accept the URI, as the rig sends a write to
 * every match (during a move's dual-write window that is two nodes).
 */
const ownersOf = (arch: StrategyArch, uri: string) => {
  const out: string[] = [];
  for (const n of sNodes.values()) {
    if (n.arch !== arch) continue;
    if (connection(null, n.spec.patterns).accepts(uri)) {
      out.push(nodeName(arch, n.spec.id));
    }
  }
  if (out.length === 0) throw new Error(`${arch}: no node owns ${uri}`);
  return out;
};

const setup: Record<string, number> = {};
async function launch(p: Proc, timeoutMs = 900_000): Promise<number> {
  procs.push(p);
  start(p);
  const ms = await waitReady(p, timeoutMs);
  say(`${p.name} ready in ${(ms / 1000).toFixed(1)} s`);
  return ms;
}

phase = "setup";
await Promise.all(
  APPS.flatMap((e) =>
    (["A1", "A2"] as const).filter((a) => archs.includes(a)).map(
      async (arch) => {
        const p = await aProc(arch, e, `seed-${e.model.name}.jsonl`);
        setup[p.name] = await launch(p);
      },
    )
  ),
);
if (K.suite === "engines") {
  for (const engine of [...(K.b0 ? ["none"] : []), ...K.engines]) {
    const p = await bProc(engine);
    setup[p.name] = await launch(p);
  }
}
const appNames = APPS.map((e) => e.model.name);
const neo4jOn = K.engines.includes("neo4j");
for (const arch of archs.filter(isStrategy)) {
  // A strategy is ready when every node has filled: its setup time is the
  // slowest node's, since they start together.
  const t = performance.now();
  await Promise.all(
    nodesOf(arch, appNames, allPlaces, neo4jOn).map(async (spec) => {
      const p = await strategyNodeProc(arch, spec);
      setup[p.name] = await launch(p);
    }),
  );
  await writeRoutes(arch);
  const rig = await rigProc(arch);
  setup[rig.name] = await launch(rig);
  setup[`${arch} (all nodes)`] = performance.now() - t;
}

const portOfA = (arch: Arch) => (app: string) =>
  aPorts.get(`${arch}|${app}`) ?? null;
const urlOfB = (arch: Arch) => () => `http://127.0.0.1:${bPorts.get(arch)}`;
/** Where B's deletes go: the app's worker inside the node's process. */
const removeFor = (arch: Arch) => async (_app: string, uris: string[]) => {
  const names = isStrategy(arch) ? ownersOf(arch, uris[0]) : [arch];
  for (const name of names) {
    const p = procs.find((x) => x.name === name);
    if (!p) throw new Error(`no node ${name}`);
    await removeVia(p, uris, 10_000);
  }
};
const bTargetOf = (arch: Arch) => bTarget(arch, urlOfB(arch), removeFor(arch));
/**
 * Per architecture, each record's writes in flight and when the last one
 * was acknowledged: a check made while writers run compares only the
 * records no write was touching (see `settledBefore`).
 */
const touches = new Map<
  Arch,
  Map<string, { pending: number; acked: number }>
>();
const touchKey = (app: string, place: string, id: string) =>
  `${app}|${place}|${id}`;
/** Writes acknowledged while a move ran, for the "writes during" count. */
const ackLog: { arch: Arch; app: string; place: string; t: number }[] = [];
let logAcks = false;
function watchFor(arch: Arch) {
  const m = new Map<string, { pending: number; acked: number }>();
  touches.set(arch, m);
  return {
    pushed(op: WriteOp) {
      if (op.kind === "fold") return;
      const k = touchKey(op.entry.model.name, op.place, op.id);
      const t = m.get(k) ?? { pending: 0, acked: 0 };
      t.pending++;
      m.set(k, t);
    },
    acked(op: WriteOp) {
      if (op.kind === "fold") return;
      const t = m.get(touchKey(op.entry.model.name, op.place, op.id))!;
      t.pending--;
      t.acked = now();
      if (logAcks) {
        ackLog.push({
          arch,
          app: op.entry.model.name,
          place: op.place,
          t: now(),
        });
      }
    },
  };
}
/** No write to this record is in flight, and the last was acked before `t`. */
const settledBefore = (
  arch: Arch,
  app: string,
  place: string,
  id: string,
  t: number,
) => {
  const x = touches.get(arch)?.get(touchKey(app, place, id));
  return !x || (x.pending === 0 && x.acked < t);
};
const backends = new Map<Arch, Backend>();
const lanes = new Map<Arch, Lane>();
for (const arch of archs) {
  if (arch === "A1" || arch === "A2") {
    backends.set(arch, aBackend(arch, portOfA(arch), K.timeoutMs));
    lanes.set(
      arch,
      new Lane(aTarget(arch, portOfA(arch)), 1000, watchFor(arch)),
    );
  } else {
    backends.set(
      arch,
      arch === "B0"
        ? b0InWorker(urlOfB(arch), K.timeoutMs)
        : bBackend(arch, urlOfB(arch), K.timeoutMs),
    );
    lanes.set(arch, new Lane(bTargetOf(arch), 1000, watchFor(arch)));
  }
}

// ── samples ────────────────────────────────────────────────────────

interface Settle {
  arch: Arch;
  t: number;
  who: string;
  kind: "typical" | "heavy";
  q: string;
  targets: number;
  e2e: number;
  nodeMax: number | null;
  nodeSum: number;
  requests: number;
  /** Node requests a rig made for this keystroke. */
  fanout: number;
  up: number;
  down: number;
  rows: number;
  raw: number;
  ok: boolean;
  failed: number;
  /** The one read failed (B) or nothing answered at all. */
  whole: boolean;
  stale: boolean;
  window: string | null;
}
const settles: Settle[] = [];
interface Probe {
  arch: Arch;
  t: number;
  found: number | null;
  gone: number | null;
  ack: number;
  window: string | null;
}
const probes: Probe[] = [];
const keystrokes = { typed: 0, settled: 0 };
/** What each architecture's omnibar showed in each failure window. */
const failureNotes: Record<string, {
  window: string;
  arch: Arch;
  shown: Record<string, number>;
  examples: string[];
  e2e: number[];
  extra: Record<string, unknown>;
}> = {};

function record(
  arch: Arch,
  who: Person,
  q: string,
  targets: number,
  a: Answer,
  stale: boolean,
) {
  const w = inWindow(now(), arch);
  settles.push({
    arch,
    t: now(),
    who: who.who,
    kind: who.typist ?? "typical",
    q,
    targets,
    e2e: a.e2e,
    nodeMax: a.trace.node.length ? Math.max(...a.trace.node) : null,
    nodeSum: a.trace.node.reduce((x, y) => x + y, 0),
    requests: a.trace.requests,
    fanout: a.trace.fanout,
    up: a.trace.up,
    down: a.trace.down,
    rows: a.rows,
    raw: a.raw,
    ok: a.ok,
    failed: a.failed.length,
    whole: a.failed.some((f) => f.what === "the read") ||
      a.failed.length >= targets,
    stale,
    window: w?.name ?? null,
  });
  if (w && w.name.startsWith("fail")) {
    const note = failureNotes[`${w.name} → ${arch}`] ??= {
      window: w.name,
      arch,
      shown: {},
      examples: [],
      e2e: [],
      extra: {},
    };
    const whole = a.failed.some((f) => f.what === "the read");
    const shown = a.ok
      ? "complete: every place answered"
      : whole
      ? "blank: the one read failed"
      : a.failed.length >= targets
      ? "blank: every place refused"
      : `partial: ${
        targets - a.failed.length
      } of ${targets} answered, the rest refused or failed`;
    note.e2e.push(a.e2e);
    const key = shown.replace(/\d+ of \d+/, "some");
    note.shown[key] = (note.shown[key] ?? 0) + 1;
    if (!a.ok && note.examples.length < 4) {
      note.examples.push(
        `${shown}; ${a.hits.length} results shown; first error: ${
          a.failed[0].what
        }: ${a.failed[0].error}`,
      );
    }
  }
}

// ── typists ────────────────────────────────────────────────────────

const typists = world.people.filter((p) => p.typist).slice(0, K.typists);
const textCache = new Map<string, TextOf>();
const textOfApp = (e: AppEntry): TextOf => {
  let t = textCache.get(e.model.name);
  if (!t) {
    t = interpret(e.declaration, { decoders: DECODERS }).textOf;
    textCache.set(e.model.name, t);
  }
  return t;
};
const fold = (s: string) =>
  s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** What a person types: names, topics, dates, a topic then a name. */
function bank(p: Person): string[] {
  const w = world.words;
  const counts = new Map<string, number>();
  const dates: string[] = [];
  for (const place of p.places) {
    for (const e of APPS) {
      for (const live of truth.of(e.model.name, place).values()) {
        const f = live.fields;
        for (const v of [f.title, f.person, f.name]) {
          if (typeof v === "string") {
            for (const word of v.split(" ")) {
              counts.set(word, (counts.get(word) ?? 0) + 1);
            }
          }
        }
        if (typeof f.date === "string" && dates.length < 50) dates.push(f.date);
      }
    }
  }
  const names = [...counts].filter(([word, n]) =>
    /^\p{Lu}/u.test(word) && n >= 3
  )
    .map(([word]) => word);
  const topics = [...counts].filter(([word, n]) =>
    /^\p{Ll}/u.test(word) && word.length >= 5 && n >= 2
  )
    .map(([word]) => word);
  const out: string[] = [];
  for (let i = 0; i < 6 && names.length; i++) {
    const name = w.pick(names);
    out.push(w.rand() < 0.5 ? fold(name) : name);
  }
  for (let i = 0; i < 4 && topics.length; i++) out.push(w.pick(topics));
  for (let i = 0; i < 3 && dates.length; i++) {
    out.push(w.pick(dates).slice(0, 7 + w.int(0, 1) * 3));
  }
  for (let i = 0; i < 3 && topics.length && names.length; i++) {
    out.push(`${w.pick(topics)} ${fold(w.pick(names)).slice(0, 2)}`);
  }
  return out;
}

interface TypistState {
  p: Person;
  queries: string[];
  typing: string;
  seq: number;
  rot: number;
}
const typistStates: TypistState[] = typists.map((p, i) => ({
  p,
  queries: bank(p),
  typing: "",
  seq: 0,
  rot: i,
}));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let running = false;

async function settle(ts: TypistState, q: string) {
  keystrokes.settled++;
  const seq = ++ts.seq;
  const arch = archs[ts.rot++ % archs.length];
  const backend = backends.get(arch)!;
  const answer = await backend.search(ts.p, q, live, ts.p.places, "page");
  // A stale answer is dropped by its flag; its read still ran.
  record(
    arch,
    ts.p,
    q,
    live.length * ts.p.places.length,
    answer,
    seq !== ts.seq,
  );
}

async function type(ts: TypistState) {
  const w = world.words;
  while (running) {
    const q = w.pick(ts.queries);
    let timer: ReturnType<typeof setTimeout> | undefined;
    for (let i = 1; i <= q.length && running; i++) {
      ts.typing = q.slice(0, i);
      keystrokes.typed++;
      clearTimeout(timer);
      const text = ts.typing;
      if (text.trim().length > 0 && !text.endsWith(" ")) {
        timer = setTimeout(() => settle(ts, text.trim()), K.debounceMs);
      }
      // A key every keyMs, and now and then a pause long enough to settle.
      await sleep(w.rand() < 0.3 ? 300 + w.int(0, 400) : K.keyMs);
    }
    await sleep(1500 + w.int(0, 1500));
    clearTimeout(timer);
    ts.typing = "";
  }
}

// ── writers ────────────────────────────────────────────────────────

const writerStats: Record<
  string,
  { puts: number; edits: number; deletes: number }
> = {};
const writers = world.people.filter((p) => !p.who.endsWith("/probe"));
const pushAll = (op: WriteOp) => {
  for (const lane of lanes.values()) lane.push(op);
};

function writeOnce(e: AppEntry) {
  const w = world.words;
  const app = e.model.name;
  const p = w.pick(writers);
  const place = w.rand() < 0.6 ? p.places[0] : w.pick(p.places);
  const held = truth.of(app, place);
  const s = writerStats[app] ??= { puts: 0, edits: 0, deletes: 0 };
  const r = w.rand();
  if (r < 0.5 || held.size === 0) {
    const id = `${app[0]}${String(truth.nextId(app, place)).padStart(6, "0")}`;
    const fields = e.model.make(w, Date.now());
    const siblings = e.model.siblings?.(w, id).map((x) => ({
      suffix: x.suffix,
      json: new TextDecoder().decode(x.payload),
    }));
    truth.add({ app, place, id, fields, siblings });
    pushAll({
      kind: "put",
      entry: e,
      place,
      id,
      token: p.token,
      fields,
      siblings,
    });
    s.puts++;
  } else if (r < 0.85) {
    const id = w.pick([...held.keys()]);
    const was = held.get(id)!;
    const fields = e.model.edit(w, was.fields, Date.now());
    held.set(id, { ...was, fields });
    pushAll({ kind: "put", entry: e, place, id, token: p.token, fields });
    s.edits++;
  } else {
    const id = w.pick([...held.keys()]);
    const was = held.get(id)!;
    held.delete(id);
    pushAll({
      kind: "delete",
      entry: e,
      place,
      id,
      token: p.token,
      gone: was.siblings,
    });
    s.deletes++;
  }
  truth.dirty.add(`${app}|${place}`);
}

async function writeLoop(e: AppEntry) {
  while (running) {
    writeOnce(e);
    await sleep(K.writeMs);
  }
}

/** Listing folds: each changed collection's fold, rewritten now and then. */
async function foldLoop() {
  while (running) {
    await sleep(K.foldMs);
    for (const k of [...truth.dirty]) {
      truth.dirty.delete(k);
      const [app, place] = k.split("|");
      const e = live.find((x) => x.model.name === app)!;
      const children = [...truth.of(app, place)].map(([id, l]) =>
        [id, l.fields] as [string, typeof l.fields]
      );
      const op: WriteOp = {
        kind: "fold",
        entry: e,
        place,
        id: "_fold",
        token: "tk-folder",
        children,
      };
      for (const [arch, lane] of lanes) if (arch.startsWith("B")) lane.push(op);
    }
  }
}

// ── freshness probes ───────────────────────────────────────────────

const probeTargets = new Map<Arch, ReturnType<typeof aTarget>>();
for (const arch of archs) {
  probeTargets.set(
    arch,
    arch.startsWith("A") ? aTarget(arch, portOfA(arch)) : bTargetOf(arch),
  );
}

async function probeLoop(arch: Arch, offset: number) {
  const prober = world.people.find((p) => p.who === `${world.orgs[0]}/probe`)!;
  const notes = live.find((e) => e.model.name === "notes")!;
  await sleep(offset);
  let n = 0;
  while (running) {
    const word = `zq${
      Math.random().toString(36).slice(2, 8).replace(/\d/g, "x")
    }`;
    const id = `n9${String(n++).padStart(5, "0")}`;
    const fields = {
      title: `probe ${word}`,
      body: "probe",
      updatedAt: Date.now(),
    };
    const target = probeTargets.get(arch)!;
    const backend = backends.get(arch)!;
    const t = performance.now();
    const at = now();
    try {
      await target.apply({
        kind: "put",
        entry: notes,
        place: prober.places[0],
        id,
        token: prober.token,
        fields,
      });
    } catch {
      await sleep(K.probeMs);
      continue;
    }
    const ack = performance.now();
    const seen = async (want: boolean) => {
      const until = performance.now() + 20_000;
      while (performance.now() < until) {
        const a = await backend.search(
          prober,
          word,
          [notes],
          prober.places,
          "all",
        );
        if (a.ok && a.hits.some((h) => h.id === id) === want) {
          return performance.now();
        }
        await sleep(25);
      }
      return null;
    };
    const found = await seen(true);
    let gone: number | null = null;
    try {
      const d = performance.now();
      await target.apply({
        kind: "delete",
        entry: notes,
        place: prober.places[0],
        id,
        token: prober.token,
      });
      const g = await seen(false);
      gone = g === null ? null : g - d;
    } catch { /* counted as not gone */ }
    probes.push({
      arch,
      t: at,
      ack: ack - t,
      found: found === null ? null : found - ack,
      gone,
      window: inWindow(at, arch)?.name ?? null,
    });
    await sleep(K.probeMs);
  }
}

// ── resources ──────────────────────────────────────────────────────

const containers: Record<
  string,
  { cpuPct: number | null; memMb: number; last?: { at: number; ms: number } }
> = {};
const resourceLog: {
  t: number;
  name: string;
  cpuPct: number | null;
  mb: number | null;
}[] = [];
/** The machine's 1-minute load average, sampled with the resources. */
const loadLog: { t: number; load1: number }[] = [];
const uptime = async () =>
  new TextDecoder().decode(
    (await new Deno.Command("uptime", { stdout: "piped" }).output()).stdout,
  ).trim();
const uptimeAt: Record<string, string> = { start: await uptime() };
async function resourceLoop() {
  let tick = 0;
  while (running || phase !== "done") {
    loadLog.push({ t: now(), load1: Deno.loadavg()[0] });
    await sample(procs).catch(() => {});
    for (const p of procs) {
      if (p.up) {
        resourceLog.push({
          t: now(),
          name: p.name,
          cpuPct: p.cpuPct,
          mb: p.rssMb,
        });
      }
    }
    if (tick++ % 2 === 0 && usesContainers) {
      // Only the containers this run uses: none for FTS5 alone.
      const names = [
        ...(K.engines.includes("es") && K.suite !== "reshard"
          ? [K.esContainer]
          : []),
        ...(K.engines.includes("neo4j") && K.suite !== "reshard"
          ? [K.neo4jContainer]
          : []),
      ];
      const got = await containerStats(names).catch(
        () => ({} as Record<string, { cpuMs: number; memMb: number }>),
      );
      for (const [name, s] of Object.entries(got)) {
        const c = containers[name] ??= { cpuPct: null, memMb: s.memMb };
        const at = performance.now();
        if (c.last) c.cpuPct = (100 * (s.cpuMs - c.last.ms)) / (at - c.last.at);
        c.last = { at, ms: s.cpuMs };
        c.memMb = s.memMb;
        resourceLog.push({
          t: now(),
          name: `container ${name}`,
          cpuPct: c.cpuPct,
          mb: s.memMb,
        });
      }
    }
    if (resourceLog.length > 20000) resourceLog.splice(0, 5000);
    await sleep(3000);
  }
}

// ── aggregates ─────────────────────────────────────────────────────

const steady = (s: { window: string | null }) => s.window === null;
function summarize(xs: Settle[]) {
  const ok = xs.filter((s) => s.ok);
  const node = ok.map((s) => s.nodeMax).filter((x): x is number => x !== null);
  return {
    settles: xs.length,
    ok: ok.length,
    failed: xs.length - ok.length,
    stale: xs.filter((s) => s.stale).length,
    e2eP50: pct(ok.map((s) => s.e2e), 0.5),
    e2eP95: pct(ok.map((s) => s.e2e), 0.95),
    nodeP50: pct(node, 0.5),
    nodeP95: pct(node, 0.95),
    nodeSumP95: pct(ok.map((s) => s.nodeSum), 0.95),
    requests: mean(xs.map((s) => s.requests)),
    fanout: mean(xs.map((s) => s.fanout)),
    targets: mean(xs.map((s) => s.targets)),
    upBytes: mean(ok.map((s) => s.up)),
    downBytes: mean(ok.map((s) => s.down)),
    downP95: pct(ok.map((s) => s.down), 0.95),
    rows: mean(ok.map((s) => s.rows)),
    rawBytes: mean(ok.map((s) => s.raw)),
    over50: ok.filter((s) => (s.nodeMax ?? 0) > 50).length,
    partial: xs.filter((s) => !s.ok && !s.whole).length,
    blank: xs.filter((s) => !s.ok && s.whole).length,
    over150: ok.filter((s) => s.e2e > 150).length,
  };
}
function freshness(xs: Probe[]) {
  const found = xs.map((p) => p.found).filter((x): x is number => x !== null);
  const gone = xs.map((p) => p.gone).filter((x): x is number => x !== null);
  return {
    probes: xs.length,
    foundP50: pct(found, 0.5),
    foundP95: pct(found, 0.95),
    foundMax: found.length ? Math.max(...found) : null,
    notFound: xs.length - found.length,
    goneP50: pct(gone, 0.5),
    goneP95: pct(gone, 0.95),
    ackP50: pct(xs.map((p) => p.ack), 0.5),
  };
}
const WINDOW_MS = 5000;
function series() {
  const out: Record<
    string,
    {
      t: number;
      p50: number | null;
      p95: number | null;
      n: number;
      rpk: number | null;
      down: number | null;
      err: number;
    }[]
  > = {};
  const end = now();
  const first = Math.max(0, liveFrom);
  for (const arch of archs) {
    const xs = settles.filter((s) => s.arch === arch);
    const pts = [];
    for (let t = first; t < end; t += WINDOW_MS) {
      const w = xs.filter((s) => s.t >= t && s.t < t + WINDOW_MS);
      const ok = w.filter((s) => s.ok);
      pts.push({
        t: (t + WINDOW_MS - liveFrom) / 1000,
        p50: pct(ok.map((s) => s.e2e), 0.5),
        p95: pct(ok.map((s) => s.e2e), 0.95),
        n: w.length,
        rpk: mean(w.map((s) => s.requests)),
        down: mean(ok.map((s) => s.down)),
        err: w.length - ok.length,
      });
    }
    out[arch] = pts.slice(-240);
  }
  return out;
}
async function lags() {
  const out: Record<string, unknown> = {};
  const nodes: [string, number][] = [
    ...[...bPorts].filter(([arch]) =>
      arch !== "B0" && !isStrategy(arch as Arch)
    ),
    ...[...sNodes].map(([name, n]): [string, number] => [name, n.port]),
  ];
  for (const [arch, port] of nodes) {
    try {
      const l = await lagOf(port);
      let pending = 0;
      let oldest = 0;
      let sweeping = false;
      let error: string | null = null;
      for (
        const v of Object.values(
          l.lag ?? {},
        ) as ({
          pending: number;
          oldestPendingMs: number | null;
          sweeping: boolean;
          lastError: string | null;
        } | null)[]
      ) {
        if (!v) continue;
        pending += v.pending;
        oldest = Math.max(oldest, v.oldestPendingMs ?? 0);
        sweeping ||= v.sweeping;
        error ??= v.lastError;
      }
      out[arch] = { pending, oldestMs: oldest, sweeping, error };
    } catch (e) {
      out[arch] = { down: true, error: String(e).slice(0, 120) };
    }
  }
  return out;
}

let liveFrom = 0;
async function snapshot() {
  const totals: Record<string, unknown> = {};
  for (const arch of archs) {
    totals[arch] = {
      ...summarize(settles.filter((s) => s.arch === arch && steady(s))),
      ...Object.fromEntries(
        Object.entries(
          freshness(probes.filter((p) => p.arch === arch && steady(p))),
        ).map(([k, v]) => [`fresh_${k}`, v]),
      ),
      lane: (() => {
        const l = lanes.get(arch)!;
        return {
          queued: l.queued,
          done: l.done,
          failures: l.failures,
          ackP50: pct(l.acks, 0.5),
          ackP95: pct(l.acks, 0.95),
          lastError: l.lastError,
        };
      })(),
    };
  }
  return {
    run: RUN,
    knobs: K,
    phase,
    elapsed: (now() - liveFrom) / 1000,
    archs,
    apps: live.map((e) => e.model.name),
    procs: procs.map((p) => ({
      name: p.name,
      arch: p.arch,
      app: p.app ?? null,
      port: p.port,
      up: p.up,
      cpuPct: p.cpuPct,
      rssMb: p.rssMb,
    })),
    containers: Object.fromEntries(
      Object.entries(containers).map((
        [k, v],
      ) => [k, { cpuPct: v.cpuPct, memMb: v.memMb }]),
    ),
    writers: writerStats,
    typists: typistStates.map((t) => ({
      who: t.p.who,
      kind: t.p.typist,
      places: t.p.places.length,
      typing: t.typing,
    })),
    keystrokes,
    series: series(),
    fresh: Object.fromEntries(
      archs.map((a) => [
        a,
        probes.filter((p) => p.arch === a).slice(-60).map((p) => ({
          t: (p.t - liveFrom) / 1000,
          found: p.found,
          gone: p.gone,
        })),
      ]),
    ),
    totals,
    lags: await lags(),
    windows: windows.map((w) => ({
      ...w,
      from: (w.from - liveFrom) / 1000,
      to: (w.to - liveFrom) / 1000,
    })),
    log: log.slice(-30).map((l) => ({
      t: l.t / 1000,
      text: l.text,
    })),
  };
}

// ── dashboard ──────────────────────────────────────────────────────

const page = await Deno.readTextFile(
  new URL("./dashboard.html", import.meta.url),
);
const listeners = new Set<ReadableStreamDefaultController<Uint8Array>>();
let latest = "{}";
const server = Deno.serve(
  { hostname: "127.0.0.1", port: K.port, onListen: () => {} },
  (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/") {
      return new Response(page, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (url.pathname === "/snapshot") {
      return new Response(latest, {
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/events") {
      let me: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          me = c;
          listeners.add(c);
          c.enqueue(new TextEncoder().encode(`data: ${latest}\n\n`));
        },
        cancel() {
          listeners.delete(me);
        },
      });
      return new Response(body, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        },
      });
    }
    return new Response("not found", { status: 404 });
  },
);
say(`dashboard: http://127.0.0.1:${server.addr.port}/`);
async function pushLoop() {
  while (phase !== "done" || K.hold) {
    latest = JSON.stringify(await snapshot());
    const msg = new TextEncoder().encode(`data: ${latest}\n\n`);
    for (const c of listeners) {
      try {
        c.enqueue(msg);
      } catch {
        listeners.delete(c);
      }
    }
    await sleep(1000);
  }
}

// ── failures and the fifth app ─────────────────────────────────────

async function failWindow(
  name: string,
  short: string,
  archs: Arch[],
  down: () => Promise<void>,
  up: () => Promise<Record<string, unknown>>,
) {
  const w = { name, short, archs, from: now(), to: Infinity };
  windows.push(w);
  say(`failure: ${name}`);
  await down();
  await sleep(K.failMs);
  const extra = await up();
  windowExtras[name] = extra;
  // Count until the architecture answers again, and a little after.
  await sleep(3000);
  w.to = now();
  say(`recovered: ${name} ${JSON.stringify(extra)}`);
}
const windowExtras: Record<string, Record<string, unknown>> = {};

/** Kill a process for a while, then start it again and time its return. */
const killAndRestart = (p: Proc, note?: string) =>
  [
    () => kill(p),
    async () => {
      const t = performance.now();
      start(p);
      const ms = await waitReady(p, 600_000);
      return {
        restartToReadyMs: Math.round(ms),
        wallMs: Math.round(performance.now() - t),
        ...(note ? { note } : {}),
      };
    },
  ] as const;

/** SIGSTOP a process for a while: it holds its connections and answers nothing. */
const stallAndResume = (p: Proc) =>
  [
    async () => {
      if (p.pid) Deno.kill(p.pid, "SIGSTOP");
    },
    async () => {
      if (p.pid) Deno.kill(p.pid, "SIGCONT");
      return {};
    },
  ] as const;
const podman = (verb: string) => async () => {
  await new Deno.Command("podman", { args: [verb, K.neo4jContainer] })
    .output();
};

async function failures() {
  // Each step starts at its share of the run, and never before the one
  // before it has recovered.
  const at = (f: number) =>
    sleep(Math.max(5000, liveFrom + f * K.duration * 1000 - now()));
  if (K.suite === "strategies") return strategyFailures(at);
  // A: one custom backend dies; the others keep answering.
  await at(0.14);
  if (!running) return;
  await failWindow(
    "fail: kill A2 events backend",
    "A2 events down",
    ["A2"],
    ...killAndRestart(procs.find((p) => p.name === "A2 events")!),
  );
  // B: the one search node dies.
  const fts = procs.find((p) => p.name === "B-FTS5");
  if (fts) {
    await at(0.30);
    if (!running) return;
    await failWindow(
      "fail: kill B-FTS5 search node",
      "B-FTS5 down",
      ["B-FTS5"],
      ...killAndRestart(
        fts,
        "a restart declares and fills every index again: a sweep of every record",
      ),
    );
  }
  // B: the engine behind the node stops answering; the node stays up.
  if (K.engines.includes("neo4j")) {
    await at(0.50);
    if (!running) return;
    await neo4jStall(["B-Neo4j"], "B-Neo4j");
  }
}

async function neo4jStall(archs: Arch[], lagKey: string) {
  let peak = 0;
  const watch = setInterval(async () => {
    const l = (await lags())[lagKey] as { pending?: number } | undefined;
    peak = Math.max(peak, l?.pending ?? 0);
  }, 1000);
  await failWindow(
    "fail: pause the Neo4j container",
    "Neo4j paused",
    archs,
    podman("pause"),
    async () => {
      await podman("unpause")();
      // Neo4j is back: have it compile the search statements before the
      // next readers (warmNeo4jSearch, in the node's process).
      const port = bPorts.get(lagKey as Arch) ?? sNodes.get(lagKey)?.port;
      const w0 = performance.now();
      let warmMs: Record<string, number> | string = {};
      try {
        warmMs = await (await fetch(`http://127.0.0.1:${port}/arena/warm`, {
          method: "POST",
        })).json();
      } catch (e) {
        warmMs = String(e);
      }
      const warmWallMs = Math.round(performance.now() - w0);
      const t = performance.now();
      for (;;) {
        const l = (await lags())[lagKey] as {
          pending?: number;
          sweeping?: boolean;
        };
        if (l?.pending === 0 && !l.sweeping) break;
        if (performance.now() - t > 120_000) break;
        await sleep(200);
      }
      clearInterval(watch);
      return {
        pendingPeak: peak,
        warmAfterUnpauseMs: warmWallMs,
        warmMs,
        drainAfterUnpauseMs: Math.round(performance.now() - t),
      };
    },
  );
}

/**
 * The strategies' drills, every strategy at once: the node holding notes
 * (A2's notes backend for comparison) dies, then the same nodes stall
 * (SIGSTOP), then the Neo4j container pauses under S-engine's events.
 */
async function strategyFailures(at: (f: number) => Promise<unknown>) {
  const victims: Proc[] = [procs.find((p) => p.name === "A2 notes")!];
  for (const arch of archs.filter(isStrategy)) {
    const id = [...sNodes.values()].find((n) =>
      n.arch === arch &&
      connection(null, n.spec.patterns).accepts(
        `mutable://arena/orgs/${world.orgs[0]}/u01/notes/n000001`,
      )
    )!.spec.id;
    victims.push(procs.find((p) => p.name === nodeName(arch, id))!);
  }
  const all = (
    fn: (p: Proc) => readonly [
      () => Promise<void>,
      () => Promise<Record<string, unknown>>,
    ],
  ) =>
    [
      async () => {
        await Promise.all(victims.map((p) => fn(p)[0]()));
      },
      async () => {
        const got = await Promise.all(victims.map(async (p) => {
          const [, up] = fn(p);
          return [p.name, await up()] as const;
        }));
        return Object.fromEntries(got);
      },
    ] as const;
  await at(0.16);
  if (!running) return;
  // Each kill and restart pair shares its Proc: build them once.
  const kills = new Map(victims.map((p) => [p, killAndRestart(p)]));
  await failWindow(
    "fail: kill the node holding notes",
    "notes node down",
    archs,
    ...all((p) => kills.get(p)!),
  );
  await at(0.34);
  if (!running) return;
  const stalls = new Map(victims.map((p) => [p, stallAndResume(p)]));
  await failWindow(
    "fail: stall the node holding notes",
    "notes node stalled",
    archs,
    ...all((p) => stalls.get(p)!),
  );
  if (neo4jOn && archs.includes("S-engine")) {
    await at(0.52);
    if (!running) return;
    await neo4jStall(["S-engine"], nodeName("S-engine", "neo4j"));
  }
}

const fifth: Record<string, unknown> = {};
async function addLateApps() {
  await sleep(Math.max(5000, liveFrom + 0.70 * K.duration * 1000 - now()));
  if (!running || LATE_APPS.length === 0) return;
  for (const e of LATE_APPS) {
    const app = e.model.name;
    const w = {
      name: `fifth app: ${app}`,
      short: `+${app}`,
      archs: "all" as const,
      from: now(),
      to: Infinity,
    };
    windows.push(w);
    say(`adding the fifth app: ${app}`);
    const recs = await writeSeed(
      DIR,
      world,
      [e],
      Date.now(),
      (a) => `seed-${a}.jsonl`,
    );
    for (const r of recs) truth.add(r);
    const probe = recs.find((r) => r.place === typists[0].places[0])!;
    const word = String(probe.fields[e.model.text[0]]).split(" ")[0];
    const findable = async (arch: Arch) => {
      const t = performance.now();
      for (;;) {
        const a = await backends.get(arch)!.search(typists[0], word, [e], [
          probe.place,
        ], "all");
        if (a.ok && a.hits.some((h) => h.id === probe.id)) {
          return performance.now() - t;
        }
        if (performance.now() - t > 300_000) return null;
        await sleep(100);
      }
    };
    const timings: Record<string, unknown> = {};
    // A: two new services (one per flavour), each with a database, a port,
    // the membership table copied in, and an entry in the omnibar.
    await Promise.all(
      (["A1", "A2"] as const).filter((a) => archs.includes(a)).map(
        async (arch) => {
          const t = performance.now();
          const p = await aProc(arch, e, `seed-${app}.jsonl`);
          await launch(p, 120_000);
          timings[`${arch} deploy to findable ms`] = Math.round(
            performance.now() - t + (await findable(arch) ?? NaN),
          );
        },
      ),
    );
    // B: the app writes its declaration and its records; the operator
    // grants the index to the keys that reach its places.
    grants = await writeGrants(DIR, world, [...APPS, ...LATE_APPS]);
    // A strategy first takes the app into its routing: a node of its own
    // (S-app), new patterns on the node of its engine (S-engine), nothing
    // for a shared node or for shards (each place already routes).
    const reshape = async (arch: StrategyArch) => {
      const empty = `${DIR}/empty`;
      await Deno.mkdir(empty, { recursive: true });
      const names = [...APPS, ...LATE_APPS].map((x) => x.model.name);
      for (const spec of nodesOf(arch, names, allPlaces, neo4jOn)) {
        const name = nodeName(arch, spec.id);
        const had = sNodes.get(name);
        if (had) had.spec = spec;
        else await launch(await strategyNodeProc(arch, spec, empty), 600_000);
      }
      await writeRoutes(arch);
      for (const n of sNodes.values()) {
        if (n.arch !== arch) continue;
        await fetch(`http://127.0.0.1:${n.port}/arena/grants`, {
          method: "POST",
        });
      }
      await fetch(`http://127.0.0.1:${sRigs.get(arch)}/arena/routes`, {
        method: "POST",
      });
    };
    await Promise.all([
      ...[...bPorts].map(
        async ([arch, port]) => {
          const t = performance.now();
          if (isStrategy(arch)) await reshape(arch);
          await fetch(`http://127.0.0.1:${port}/arena/grants`, {
            method: "POST",
          });
          const c = new HttpClient({
            url: `http://127.0.0.1:${port}`,
            codec: httpOutputsFrame(),
            headers: { authorization: `Bearer tk-app-${app}` },
          });
          await c.receive([declarationOutput(e)]);
          // The fill: from the declaration's acknowledgement until every
          // node that declared it serves it (before the app's records come).
          const key = `${e.declaration.name}@${e.declaration.version}`;
          const holders = isStrategy(arch)
            ? [...sNodes.values()].filter((n) => n.arch === arch).map((n) =>
              n.port
            )
            : [port];
          const f0 = performance.now();
          // B0 serves no index: nothing fills.
          for (; arch !== "B0";) {
            const states = (await Promise.all(holders.map(async (p) =>
              ((await lagOf(p)).indexes as { key: string; state: string }[])
                .find((i) =>
                  i.key === key
                )?.state
            ))).filter((x) =>
              x !== undefined
            );
            if (states.length > 0 && states.every((x) => x === "serving")) {
              break;
            }
            if (performance.now() - f0 > 600_000) break;
            await sleep(50);
          }
          timings[`${arch} fill ms`] = Math.round(performance.now() - f0);
          const writer = new HttpClient({
            url: `http://127.0.0.1:${port}`,
            codec: httpOutputsFrame(),
            headers: { authorization: "Bearer tk-folder" },
          });
          const { recordOutputs } = await import("../b/seed.ts");
          const outs = recs.flatMap((r) => recordOutputs(e, r));
          for (let i = 0; i < outs.length; i += 500) {
            await writer.receive(outs.slice(i, i + 500));
          }
          const wrote = performance.now() - t;
          const f = await findable(arch);
          timings[`${arch} records written ms`] = Math.round(wrote);
          timings[`${arch} deploy to findable ms`] = f === null
            ? null
            : Math.round(wrote + f);
        },
      ),
    ]);
    for (const r of recs) truth.dirty.add(`${app}|${r.place}`);
    live = [...live, e];
    w.to = now() + 5000;
    fifth[app] = { records: recs.length, ...timings };
    say(`fifth app ${app} live: ${JSON.stringify(timings)}`);
    writeLoop(e);
  }
}

// ── resharding drills ──────────────────────────────────────────────

/**
 * A live move of a URI prefix from one node to another under the rig,
 * with every typist, writer and probe running (`--suite=reshard`):
 *
 *  1. start the new node, empty but for the declarations;
 *  2. dual-write: the new node's patterns join the rig's routes after the
 *     old node's, so reads still go to the old node (first match) and
 *     every write goes to both (every match); a removal goes to both;
 *  3. copy the prefix from the old node in pages (`copyPrefix`);
 *  4. reconcile until one pass finds both sides equal: a page read
 *     racing a live write can carry an older version, or bring back a
 *     record just removed, and the pass sets those from the old node,
 *     which took every write;
 *  5. wait until the new node's followers are in step, and check that
 *     every record of the prefix is findable there, asking it directly;
 *  6. flip: the old node's patterns lose the prefix, so reads and writes
 *     go to the new node only;
 *  7. retire: the old node's copy is removed in its own process.
 *
 * `receive` is fire-and-forget: settlement is confirmed by `read` (or
 * `observe`), never taken from an ack. The copy reads each prefix back
 * from the new node, reconcile reads both nodes until they are equal, and
 * the checks after the move read the new node's store against the truth.
 *
 * Why dual-write and not a catch-up pass after the flip: while the rig
 * sends every write to both nodes, the old node stays a complete source
 * and the new node can be read against it until they are equal, before
 * any read or write depends on the new node alone. A catch-up after the
 * flip would have to tell a late copy of an old write from a newer one on
 * the new node, and b3nd's mutable URIs carry no version to compare: the
 * copy can overwrite the newer write, and cannot tell a removal on the
 * old node from a record written to the new one since the flip.
 */

const SLACK_MS = 300;
const nodeUrl = (arch: StrategyArch, id: string) =>
  `http://127.0.0.1:${sNodes.get(nodeName(arch, id))!.port}`;
const rigClient = (url: string) =>
  new HttpClient({
    url,
    codec: httpOutputsFrame(),
    timeout: 60_000,
    headers: { authorization: "Bearer tk-rig" },
  });
const reloadRoutes = async (arch: StrategyArch) => {
  await writeRoutes(arch);
  await (await fetch(`http://127.0.0.1:${sRigs.get(arch)}/arena/routes`, {
    method: "POST",
  })).text();
};
const removeOn = (arch: StrategyArch, id: string) => (uris: string[]) =>
  removeVia(procs.find((p) => p.name === nodeName(arch, id))!, uris, 60_000);
const appOf = (name: string) => live.find((e) => e.model.name === name)!;
const isProbe = (id: string) => id.startsWith("n9");

interface Scope {
  apps: AppEntry[];
  places: string[];
}
const targetsOf = (s: Scope) =>
  s.apps.flatMap((e) => s.places.map((place) => ({ e, place })));

/** What the live checker saw in each phase of a move. */
interface Tally {
  checks: number;
  targets: number;
  exact: number;
  missing: number;
  extra: number;
  duplicated: number;
  failed: number;
  /** Records left out because a write was touching them. */
  skipped: number;
  examples: string[];
}
const tally = (): Tally => ({
  checks: 0,
  targets: 0,
  exact: 0,
  missing: 0,
  extra: 0,
  duplicated: 0,
  failed: 0,
  skipped: 0,
  examples: [],
});

/** One search through the rig, every match, compared with the truth. */
async function checkOnce(
  arch: Arch,
  p: Person,
  q: string,
  scope: Scope,
  into: Tally,
) {
  const places = p.places.filter((x) => scope.places.includes(x));
  if (places.length === 0) return;
  let search;
  try {
    search = parseSearch(q);
  } catch {
    return;
  }
  const t = now();
  const a = await backends.get(arch)!.search(p, q, scope.apps, places, "all");
  into.checks++;
  if (!a.ok) {
    into.failed++;
    if (into.examples.length < 4) {
      into.examples.push(`failed: ${a.failed[0]?.error}`);
    }
    return;
  }
  const seen = new Map<string, number>();
  for (const h of a.hits) {
    const k = `${h.app}|${h.place}|${h.id}`;
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  for (const n of seen.values()) into.duplicated += n - 1;
  const before = t - SLACK_MS;
  for (const e of scope.apps) {
    const textOf = textOfApp(e);
    const app = e.model.name;
    for (const place of places) {
      into.targets++;
      let wrong = 0;
      const held = truth.of(app, place);
      for (const [id, l] of held) {
        if (!settledBefore(arch, app, place, id, before)) {
          into.skipped++;
          continue;
        }
        const text = textOf(
          recordUri(place, app, id),
          e.model.encode(l.fields),
        );
        const want = text !== null && matches(text, search);
        const got = seen.has(`${app}|${place}|${id}`);
        if (want && !got) {
          into.missing++;
          wrong++;
          if (into.examples.length < 4) {
            into.examples.push(`missing ${app} ${place} ${id} for "${q}"`);
          }
        }
      }
      for (const k of seen.keys()) {
        const [ha, hp, id] = k.split("|");
        if (ha !== app || hp !== place || held.has(id) || isProbe(id)) continue;
        if (!settledBefore(arch, app, place, id, before)) continue;
        into.extra++;
        wrong++;
        if (into.examples.length < 4) {
          into.examples.push(`extra ${app} ${place} ${id} for "${q}"`);
        }
      }
      if (wrong === 0) into.exact++;
    }
  }
}

/**
 * Every record under the scope findable on one node, asked directly (not
 * through the rig): each record is searched by a word of its own text,
 * picked so that as few searches as possible cover every record.
 */
async function findableOn(arch: Arch, url: string, scope: Scope) {
  const t = performance.now();
  const c = rigClient(url);
  const before = now() - SLACK_MS;
  let records = 0;
  let missing = 0;
  let extra = 0;
  let unchecked = 0;
  let searches = 0;
  let refused = 0;
  const asks: {
    locator: string;
    app: string;
    place: string;
    word: string;
    want: Set<string>;
    got: Set<string>;
  }[] = [];
  for (const { e, place } of targetsOf(scope)) {
    const app = e.model.name;
    const textOf = textOfApp(e);
    const words = new Map<string, string[]>();
    const count = new Map<string, number>();
    for (const [id, l] of truth.of(app, place)) {
      if (!settledBefore(arch, app, place, id, before)) continue;
      const text = textOf(recordUri(place, app, id), e.model.encode(l.fields));
      const ws = text === null ? [] : [
        ...new Set(
          fold(text).split(/[^\p{L}\p{N}]+/u).filter((w) => {
            if (w.length < 3 || !/^\p{L}+$/u.test(w)) return false;
            try {
              return matches(text, parseSearch(w));
            } catch {
              return false;
            }
          }),
        ),
      ];
      if (ws.length === 0) {
        unchecked++;
        continue;
      }
      words.set(id, ws);
      for (const w of ws) count.set(w, (count.get(w) ?? 0) + 1);
    }
    const byWord = new Map<string, Set<string>>();
    for (const [id, ws] of words) {
      const best = ws.reduce((x, y) => (count.get(y)! > count.get(x)! ? y : x));
      if (!byWord.has(best)) byWord.set(best, new Set());
      byWord.get(best)!.add(id);
      records++;
    }
    for (const [word, want] of byWord) {
      asks.push({
        locator: `${placeRoot(place)}${app}/{id}?search=${
          encodeURIComponent(word)
        }&limit=1000&format=uris&x-search.index=${e.declaration.name}@${e.declaration.version}`,
        app,
        place,
        word,
        want,
        got: new Set(),
      });
    }
  }
  let pending = asks.map((a) => ({ a, locator: a.locator }));
  while (pending.length > 0) {
    const more: typeof pending = [];
    for (let i = 0; i < pending.length; i += 40) {
      const batch = pending.slice(i, i + 40);
      const answers = await c.read(batch.map((b) => b.locator));
      searches += batch.length;
      answers.forEach(([, answer], k) => {
        const { a } = batch[k];
        if (isSearchRefusal(answer)) {
          refused++;
          return;
        }
        for (const row of answer as unknown[]) {
          if (typeof row === "string") {
            a.got.add(row.slice(row.lastIndexOf("/") + 1));
          } else if (Array.isArray(row) && typeof row[0] === "string") {
            const next = (row[1] as { next?: unknown } | null)?.next;
            if (next !== null && next !== undefined) {
              more.push({ a, locator: row[0] });
            }
          }
        }
      });
    }
    pending = more;
  }
  for (const a of asks) {
    // A record written or removed while the check ran is left out.
    for (const id of a.want) {
      if (a.got.has(id)) continue;
      if (settledBefore(arch, a.app, a.place, id, before)) missing++;
    }
    const held = truth.of(a.app, a.place);
    for (const id of a.got) {
      if (held.has(id) || isProbe(id)) continue;
      if (!settledBefore(arch, a.app, a.place, id, before)) continue;
      extra++;
    }
  }
  return {
    records,
    missing,
    extra,
    refused,
    unchecked,
    searches,
    ms: Math.round(performance.now() - t),
  };
}

/**
 * What one node's store holds under the scope against the truth: every
 * record there with the bytes the last acknowledged write gave it, its
 * leaves, and nothing the truth removed. A record a write is touching is
 * left out unless `exact`.
 */
async function storeAgainstTruth(
  arch: Arch,
  url: string,
  scope: Scope,
  exact: boolean,
) {
  const c = rigClient(url);
  const before = now() - SLACK_MS;
  const out = {
    records: 0,
    leaves: 0,
    missing: 0,
    stale: 0,
    extra: 0,
    missingLeaves: 0,
    orphanLeaves: 0,
    skipped: 0,
    examples: [] as string[],
  };
  const note = (x: string) => {
    if (out.examples.length < 6) out.examples.push(x);
  };
  for (const { e, place } of targetsOf(scope)) {
    const app = e.model.name;
    const rows = await rowsUnder(c, `${placeRoot(place)}${app}/`, 1000);
    const held = truth.of(app, place);
    const ok = (id: string) =>
      exact || settledBefore(arch, app, place, id, before);
    for (const [id, l] of held) {
      if (!ok(id)) {
        out.skipped++;
        continue;
      }
      const uri = recordUri(place, app, id);
      out.records++;
      const got = rows.get(uri);
      if (!got) {
        out.missing++;
        note(`missing ${uri}`);
      } else {
        const want = e.model.encode(l.fields);
        if (
          got.byteLength !== want.byteLength ||
          got.some((b, i) => b !== want[i])
        ) {
          out.stale++;
          note(`stale ${uri}`);
        }
      }
      for (const suffix of l.siblings) {
        out.leaves++;
        if (!rows.has(uri + suffix)) {
          out.missingLeaves++;
          note(`missing leaf ${uri}${suffix}`);
        }
      }
    }
    for (const uri of rows.keys()) {
      if (uri.endsWith("/_fold")) continue;
      const base = uri.match(/^(.*\/[a-z]\d{6})(.*)$/);
      if (!base) continue;
      const id = base[1].slice(base[1].lastIndexOf("/") + 1);
      if (isProbe(id) || held.has(id) || !ok(id)) continue;
      if (base[2] === "") {
        out.extra++;
        note(`extra ${uri}`);
      } else {
        out.orphanLeaves++;
        note(`orphan leaf ${uri}`);
      }
    }
  }
  return out;
}
const rowsOn = async (url: string, prefixes: string[]) => {
  let n = 0;
  for (const p of prefixes) {
    n += (await rowsUnder(rigClient(url), p, 1000)).size;
  }
  return n;
};

interface MovePlan {
  name: string;
  arch: StrategyArch;
  /** Nodes to start, empty but for declarations. */
  start: NodeSpec[];
  /** Each copy: from one node to another, these prefixes. */
  legs: { from: string; to: string; prefixes: string[] }[];
  scope: Scope;
  /** Patterns per node id while both take writes, then after the flip. */
  dual: Record<string, string[]>;
  after: Record<string, string[]>;
}
const moves: Record<string, unknown>[] = [];

async function waitInStep(arch: StrategyArch, ids: string[]) {
  const t = performance.now();
  for (;;) {
    const l = await lags();
    const quiet = ids.every((id) => {
      const x = l[nodeName(arch, id)] as
        | { pending?: number; sweeping?: boolean; down?: boolean }
        | undefined;
      return x && !x.down && (x.pending ?? 0) === 0 && !x.sweeping;
    });
    if (quiet || performance.now() - t > 120_000) return quiet;
    await sleep(50);
  }
}

async function runMove(m: MovePlan) {
  const tallies = { before: tally(), during: tally(), after: tally() };
  let phaseOf: keyof typeof tallies = "before";
  const people = world.people.filter((p) =>
    !p.who.endsWith("/probe") &&
    p.places.some((x) => m.scope.places.includes(x))
  );
  const checkers = [...typists, ...people.filter((p) => !p.typist)].filter(
    (p) => p.places.some((x) => m.scope.places.includes(x)),
  ).slice(0, 16);
  let checking = true;
  const checker = (async () => {
    let i = 0;
    while (checking) {
      const p = checkers[i++ % checkers.length];
      const qs = typistStates.find((t) => t.p === p)?.queries ?? bank(p);
      try {
        const q = qs[Math.floor(Math.random() * qs.length)];
        await checkOnce(m.arch, p, q, m.scope, tallies[phaseOf]);
      } catch (e) {
        tallies[phaseOf].failed++;
        say(`checker: ${e}`);
      }
      await sleep(200);
    }
  })();
  const r: Record<string, unknown> = { name: m.name, arch: m.arch };
  const at: Record<string, number> = {};
  at.checkFrom = now();
  await sleep(K.aroundMs);
  say(`move ${m.name}: starting ${m.start.map((s) => s.id).join(", ")}`);
  const w = {
    name: `move: ${m.name}`,
    short: m.name,
    archs: [m.arch] as Arch[],
    from: now(),
    to: Infinity,
  };
  windows.push(w);
  phaseOf = "during";
  at.start = now();
  // 1. the new nodes: empty, the declarations seeded, no routes yet.
  await Promise.all(m.start.map(async (spec) => {
    const p = await strategyNodeProc(m.arch, { ...spec, patterns: [] }, DIR);
    await launch(p, 120_000);
  }));
  at.started = now();
  // 2. dual-write.
  const setPatterns = (by: Record<string, string[]>) => {
    for (const [id, patterns] of Object.entries(by)) {
      sNodes.get(nodeName(m.arch, id))!.spec.patterns = patterns;
    }
  };
  const dual = K.moveMode === "dual";
  if (dual) {
    setPatterns(m.dual);
    await reloadRoutes(m.arch);
  }
  at.dual = now();
  logAcks = true;
  say(`move ${m.name}: ${dual ? "dual-write on" : "no dual-write"}; copying`);
  // 3. copy: each leg in its own stream, its prefixes one after another.
  const copies = await Promise.all(m.legs.map(async (leg) => {
    const from = rigClient(nodeUrl(m.arch, leg.from));
    const toC = rigClient(nodeUrl(m.arch, leg.to));
    const to = sender(toC, leg.to);
    const s = {
      outputs: 0,
      bytes: 0,
      pages: 0,
      resent: 0,
      readBacks: 0,
      ms: 0,
      settledMs: [] as number[],
      refused: 0,
    };
    const t = performance.now();
    for (const prefix of leg.prefixes) {
      const c = await copyPrefix(from, to, toC, prefix, K.movePage);
      s.outputs += c.outputs;
      s.bytes += c.bytes;
      s.pages += c.pages;
      s.resent += c.resent;
      s.readBacks += c.readBacks;
    }
    s.ms = performance.now() - t;
    // Settlement is timed, not waited on: the read-back above confirmed.
    await to.drain();
    s.settledMs = to.settledMs;
    s.refused = to.refused;
    return s;
  }));
  at.copied = now();
  const outputs = copies.reduce((n, c) => n + c.outputs, 0);
  r.copy = {
    outputs,
    bytes: copies.reduce((n, c) => n + c.bytes, 0),
    pages: copies.reduce((n, c) => n + c.pages, 0),
    ms: Math.round(at.copied - at.dual),
    outputsPerS: Math.round(outputs / ((at.copied - at.dual) / 1000)),
    /** Rows the read-back did not find and that were sent again. */
    resent: copies.reduce((n, c) => n + c.resent, 0),
    readBacks: copies.reduce((n, c) => n + c.readBacks, 0),
    /** A send's `op.settled`, timed only (ms, p50 / p95). */
    settledP50: pct(copies.flatMap((c) => c.settledMs), 0.5),
    settledP95: pct(copies.flatMap((c) => c.settledMs), 0.95),
    refusedRoutes: copies.reduce((n, c) => n + c.refused, 0),
  };
  say(`move ${m.name}: copied ${JSON.stringify(r.copy)}`);
  // 4. reconcile until a pass finds both sides equal (dual only: without
  // the dual-write window the old node is ahead and the pass comes after
  // the flip, as a catch-up).
  const passes: ReconcileStats[] = [];
  for (let pass = 0; pass < (dual ? 10 : 0); pass++) {
    const got = await Promise.all(m.legs.map(async (leg) => {
      const from = rigClient(nodeUrl(m.arch, leg.from));
      const toC = rigClient(nodeUrl(m.arch, leg.to));
      const toW = sender(toC, leg.to).send;
      const s: ReconcileStats = { differed: 0, written: 0, removed: 0, ms: 0 };
      for (const prefix of leg.prefixes) {
        const x = await reconcile(
          from,
          toC,
          toW,
          removeOn(m.arch, leg.to),
          prefix,
          1000,
        );
        s.differed += x.differed;
        s.written += x.written;
        s.removed += x.removed;
        s.ms += x.ms;
      }
      return s;
    }));
    const s = got.reduce((x, y) => ({
      differed: x.differed + y.differed,
      written: x.written + y.written,
      removed: x.removed + y.removed,
      ms: Math.max(x.ms, y.ms),
    }));
    passes.push({ ...s, ms: Math.round(s.ms) });
    if (s.differed === 0) break;
  }
  at.reconciled = now();
  r.reconcile = passes;
  // 5. the new nodes' indexes in step, and every record findable there.
  const fresh = [...new Set(m.legs.map((l) => l.to))];
  r.inStep = await waitInStep(m.arch, fresh);
  at.inStep = now();
  const findable = async (passes: number) => {
    const checks = [];
    for (let i = 0; i < passes; i++) {
      const per = await Promise.all(fresh.map(async (id) => {
        const places = m.legs.filter((l) => l.to === id).flatMap((l) =>
          m.scope.places.filter((p) =>
            l.prefixes.some((x) => x.startsWith(placeRoot(p)))
          )
        );
        return await findableOn(m.arch, nodeUrl(m.arch, id), {
          apps: m.scope.apps,
          places,
        });
      }));
      const c = per.reduce((x, y) => ({
        records: x.records + y.records,
        missing: x.missing + y.missing,
        extra: x.extra + y.extra,
        refused: x.refused + y.refused,
        unchecked: x.unchecked + y.unchecked,
        searches: x.searches + y.searches,
        ms: Math.max(x.ms, y.ms),
      }));
      checks.push(c);
      if (c.missing === 0 && c.extra === 0 && c.refused === 0) break;
    }
    at.findable = now();
    r.findable = checks;
  };
  // Without dual-write the new node is behind until the catch-up: it is
  // checked after it.
  if (dual) await findable(20);
  // 6. flip.
  setPatterns(m.after);
  await reloadRoutes(m.arch);
  at.flip = now();
  say(`move ${m.name}: flipped`);
  if (!dual) {
    // The catch-up: what changed on the old node while it copied is
    // copied again. It cannot remove what the old node lacks (a record
    // written to the new node since the flip looks the same), so it
    // writes and never removes.
    await sleep(1000);
    const caught = { differed: 0, written: 0 };
    for (const leg of m.legs) {
      const from = rigClient(nodeUrl(m.arch, leg.from));
      const toC = rigClient(nodeUrl(m.arch, leg.to));
      const toW = sender(toC, leg.to).send;
      for (const prefix of leg.prefixes) {
        const x = await reconcile(
          from,
          toC,
          toW,
          async () => {},
          prefix,
          1000,
        );
        caught.differed += x.differed;
        caught.written += x.written;
      }
    }
    r.catchup = caught;
    at.caughtUp = now();
    await waitInStep(m.arch, fresh);
    await findable(3);
  }
  // 7. retire the old copy, in the old node's own process; a write sent
  // under the old routes may still land: a second pass takes it.
  await sleep(1000);
  const retired = [];
  for (let pass = 0; pass < 2; pass++) {
    let removed = 0;
    for (const leg of m.legs) {
      for (const prefix of leg.prefixes) {
        removed += (await retire(
          rigClient(nodeUrl(m.arch, leg.from)),
          removeOn(m.arch, leg.from),
          prefix,
          K.movePage,
        )).removed;
      }
    }
    retired.push(removed);
  }
  at.retired = now();
  r.retired = retired;
  logAcks = false;
  w.to = now();
  phaseOf = "after";
  // Right after: the new owner against the truth, for every record no
  // write is touching, and what the old owner still holds.
  const newOwner = [];
  for (const id of fresh) {
    const places = m.legs.filter((l) => l.to === id).flatMap((l) =>
      m.scope.places.filter((p) =>
        l.prefixes.some((x) => x.startsWith(placeRoot(p)))
      )
    );
    newOwner.push({
      id,
      ...(await storeAgainstTruth(
        m.arch,
        nodeUrl(m.arch, id),
        { apps: m.scope.apps, places },
        false,
      )),
    });
  }
  r.storeAfterMove = newOwner;
  let residual = 0;
  for (const leg of m.legs) {
    residual += await rowsOn(nodeUrl(m.arch, leg.from), leg.prefixes);
  }
  r.residualOnOld = residual;
  say(
    `move ${m.name}: done in ${((now() - at.start) / 1000).toFixed(1)} s; ${
      JSON.stringify({ newOwner, residual })
    }`,
  );
  at.settled = now();
  await sleep(K.aroundMs);
  checking = false;
  await checker;
  at.checkTo = now();
  r.at = Object.fromEntries(
    Object.entries(at).map(([k, v]) => [k, Math.round(v - liveFrom)]),
  );
  r.ms = {
    total: Math.round(at.retired - at.start),
    startNodes: Math.round(at.started - at.start),
    copy: Math.round(at.copied - at.dual),
    reconcile: Math.round(at.reconciled - at.copied),
    inStep: Math.round(at.inStep - at.reconciled),
    findableCheck: Math.round(at.findable - at.inStep),
    retire: Math.round(at.retired - (at.caughtUp ?? at.flip)),
    catchup: at.caughtUp === undefined
      ? null
      : Math.round(at.caughtUp - at.flip),
    /** From the first copied page to every record found on the new node. */
    moveStartToFindable: Math.round(at.findable - at.dual),
    copyEndToInStep: Math.round(at.inStep - at.copied),
  };
  r.writesDuring =
    ackLog.filter((x) =>
      x.arch === m.arch && x.t >= at.dual && x.t <= at.retired
    ).length;
  r.writesDuringInScope =
    ackLog.filter((x) =>
      x.arch === m.arch && x.t >= at.dual && x.t <= at.retired &&
      m.scope.apps.some((e) => e.model.name === x.app) &&
      m.scope.places.includes(x.place)
    ).length;
  r.checker = tallies;
  r.mode = K.moveMode;
  r.legs = m.legs.map((l) => ({
    from: l.from,
    to: l.to,
    prefixes: l.prefixes.length,
  }));
  // What the final check after the run needs.
  r.final = {
    fresh,
    scope: m.scope.apps.map((e) => e.model.name),
    legs: m.legs,
  };
  moves.push(r);
  say(`move ${m.name}: ${JSON.stringify(r.ms)}`);
}

/** Notes leave the shared node for a node of their own. */
function splitPlan(): MovePlan {
  const notes = appOf("notes");
  const others = live.filter((e) => e !== notes).map((e) => e.model.name);
  const appRoots = (app: string) => [`${ORGS_ROOT}*/*/${app}/**`];
  return {
    name: "notes off the shared node",
    arch: "S-shared",
    start: [{
      id: "notes",
      engine: "fts5",
      apps: ["notes"],
      places: [],
      patterns: [],
    }],
    legs: [{
      from: "all",
      to: "notes",
      prefixes: allPlaces.map((p) => `${placeRoot(p)}notes/`),
    }],
    scope: { apps: [notes], places: allPlaces },
    dual: {
      all: [`${ORGS_ROOT}**`, `${APPS_ROOT}**`],
      notes: [...appRoots("notes"), `${APPS_ROOT}notes/**`],
    },
    // b3nd patterns have no "except": the shared node now lists the apps
    // it keeps.
    after: {
      all: [...others.flatMap(appRoots), `${APPS_ROOT}**`],
      notes: [...appRoots("notes"), `${APPS_ROOT}notes/**`],
    },
  };
}

/** Two shards grow to four: half of each shard's places move. */
function growPlan(): MovePlan {
  const now2 = (k: number) => allPlaces.filter((p) => shardOf(p, 2) === k);
  const goes = (k: number) => allPlaces.filter((p) => shardOf(p, 4) === k);
  // h % 4 is h % 2 or h % 2 + 2: shard1 keeps 0 and gives 2 to shard3,
  // shard2 keeps 1 and gives 3 to shard4.
  const keep1 = goes(0);
  const keep2 = goes(1);
  const to3 = goes(2);
  const to4 = goes(3);
  if (now2(0).length !== keep1.length + to3.length) {
    throw new Error("grow: shard1's places do not split in two");
  }
  const pats = (ps: string[]) => [
    ...ps.map((p) => `${ORGS_ROOT}${p}/**`),
    `${APPS_ROOT}**`,
  ];
  return {
    name: "two shards grow to four",
    arch: "S-shard2",
    start: [3, 4].map((k) => ({
      id: `shard${k}`,
      engine: "fts5" as const,
      apps: null,
      places: [],
      patterns: [],
    })),
    legs: [
      { from: "shard1", to: "shard3", prefixes: to3.map(placeRoot) },
      { from: "shard2", to: "shard4", prefixes: to4.map(placeRoot) },
    ],
    scope: { apps: live, places: [...to3, ...to4] },
    dual: {
      shard1: pats([...keep1, ...to3]),
      shard2: pats([...keep2, ...to4]),
      shard3: pats(to3),
      shard4: pats(to4),
    },
    after: {
      shard1: pats(keep1),
      shard2: pats(keep2),
      shard3: pats(to3),
      shard4: pats(to4),
    },
  };
}

async function reshardDrills() {
  await sleep(Math.max(0, liveFrom + 0.1 * K.duration * 1000 - now()));
  if (archs.includes("S-shared")) await runMove(splitPlan());
  if (archs.includes("S-shard2")) await runMove(growPlan());
}

/** After the run, writers stopped: each moved prefix against the truth. */
async function finalMoveChecks() {
  for (const r of moves) {
    const arch = r.arch as StrategyArch;
    const f = r.final as {
      fresh: string[];
      scope: string[];
      legs: MovePlan["legs"];
    };
    const owner = [];
    for (const id of f.fresh) {
      const places = allPlaces.filter((p) =>
        f.legs.some((l) =>
          l.to === id && l.prefixes.some((x) => x.startsWith(placeRoot(p)))
        )
      );
      owner.push({
        id,
        ...(await storeAgainstTruth(arch, nodeUrl(arch, id), {
          apps: f.scope.map(appOf),
          places,
        }, true)),
      });
    }
    let residual = 0;
    for (const l of f.legs) {
      residual += await rowsOn(nodeUrl(arch, l.from), l.prefixes);
    }
    r.storeAtEnd = owner;
    r.residualAtEnd = residual;
    delete r.final;
    say(`final check ${r.name}: ${JSON.stringify({ owner, residual })}`);
  }
}

// ── correctness ────────────────────────────────────────────────────

interface Diff {
  arch: Arch;
  targets: number;
  equal: number;
  missing: number;
  extra: number;
  failed: number;
  examples: string[];
}
async function correctness() {
  const sample = [
    ...typists,
    ...world.people.filter((p) => !p.typist && !p.who.endsWith("/probe")).slice(
      0,
      8,
    ),
  ];
  const diffs = new Map<Arch, Diff>(
    archs.map((
      a,
    ) => [a, {
      arch: a,
      targets: 0,
      equal: 0,
      missing: 0,
      extra: 0,
      failed: 0,
      examples: [],
    }]),
  );
  let queries = 0;
  for (const p of sample) {
    const bankOf = typistStates.find((t) => t.p === p)?.queries ?? bank(p);
    const qs = [
      ...new Set(
        bankOf.flatMap((q) => [q, q.slice(0, 1), q.slice(0, 3)]).filter((q) =>
          q.trim().length > 0 && !q.endsWith(" ")
        ),
      ),
    ].slice(0, 14);
    for (const q of qs) {
      queries++;
      let search;
      try {
        search = parseSearch(q);
      } catch {
        continue;
      }
      // The oracle: the driver's truth, read through each declaration.
      const want = new Map<string, Set<string>>();
      for (const e of live) {
        const textOf = textOfApp(e);
        for (const place of p.places) {
          const ids = new Set<string>();
          for (const [id, l] of truth.of(e.model.name, place)) {
            const uri = recordUri(place, e.model.name, id);
            const text = textOf(uri, e.model.encode(l.fields));
            if (text !== null && matches(text, search)) ids.add(id);
          }
          want.set(`${e.model.name}|${place}`, ids);
        }
      }
      for (const arch of archs) {
        const d = diffs.get(arch)!;
        const a = await backends.get(arch)!.search(p, q, live, p.places, "all");
        if (!a.ok) {
          d.failed++;
          continue;
        }
        const got = new Map<string, Set<string>>();
        for (const h of a.hits) {
          const k = `${h.app}|${h.place}`;
          if (!got.has(k)) got.set(k, new Set());
          got.get(k)!.add(h.id);
        }
        for (const [k, ids] of want) {
          d.targets++;
          const g = got.get(k) ?? new Set();
          const missing = [...ids].filter((x) => !g.has(x));
          const extra = [...g].filter((x) => !ids.has(x));
          if (missing.length === 0 && extra.length === 0) d.equal++;
          d.missing += missing.length;
          d.extra += extra.length;
          if (
            (missing.length || extra.length) &&
            (d.examples.length < 4 ||
              (missing.length > 0 && d.examples.length < 8 &&
                !d.examples.some((x) => !x.includes(" 0 missing"))))
          ) {
            const [app, place] = k.split("|");
            const show = (id: string) => {
              const l = truth.of(app, place).get(id);
              return l
                ? JSON.stringify(l.fields).slice(0, 110)
                : "(not in the truth)";
            };
            d.examples.push(
              `${p.who} typed "${q}" in ${app} @ ${place}: ${missing.length} missing${
                missing.length ? ` (e.g. ${show(missing[0])})` : ""
              }, ${extra.length} extra${
                extra.length ? ` (e.g. ${show(extra[0])})` : ""
              }`,
            );
          }
        }
      }
    }
  }
  return { people: sample.length, queries, diffs: Object.fromEntries(diffs) };
}

// ── the run ────────────────────────────────────────────────────────

pushLoop();
running = true;
phase = "live";
liveFrom = now();
resourceLoop();
say(
  `live for ${K.duration} s: ${typists.length} typists, writes every ${K.writeMs} ms per app, debounce ${K.debounceMs} ms`,
);
const loops = [
  ...typistStates.map(type),
  ...APPS.map(writeLoop),
  foldLoop(),
  ...archs.map((a, i) => probeLoop(a, (i * K.probeMs) / archs.length)),
];
const side = [(async () => {
  if (K.suite === "reshard") await reshardDrills();
  if (K.failures) await failures();
  if (K.fifth) await addLateApps();
})()];
// The moves run under live load to their end, however long they take.
await Promise.all([
  sleep(K.duration * 1000),
  K.suite === "reshard" ? side[0] : null,
]);
running = false;
phase = "settling";
say("live run over; draining writes");
await Promise.all(side);
await Promise.allSettled(loops);
for (const [arch, lane] of lanes) {
  if (!(await lane.drained(120_000))) {
    say(`${arch}: writes still queued after 120 s`);
  }
}
say("waiting for every follower to be in step");
const settleUntil = performance.now() + 300_000;
for (let quiet = 0; quiet < 3 && performance.now() < settleUntil;) {
  const l = await lags();
  const busy = Object.values(l).some((v) => {
    const x = v as { pending?: number; sweeping?: boolean; down?: boolean };
    return x.down || (x.pending ?? 0) > 0 || x.sweeping;
  });
  quiet = busy ? 0 : quiet + 1;
  await sleep(1000);
}
await sleep(1500); // Elasticsearch's refresh interval
if (moves.length > 0) await finalMoveChecks();
/** Each Neo4j node's warm-ups: after its fills and after Neo4j came back. */
const neo4jWarm: Record<string, unknown> = {};
for (
  const [name, port] of [
    ...[...bPorts].filter(([a]) => a === "B-Neo4j"),
    ...[...sNodes].filter(([, n]) => n.spec.engine === "neo4j").map((
      [name, n],
    ): [string, number] => [name, n.port]),
  ]
) {
  try {
    neo4jWarm[name] = (await lagOf(port)).warmed;
  } catch (e) {
    neo4jWarm[name] = String(e);
  }
}
phase = "correctness";
say("checking every architecture against the truth");
const diff = await correctness();
say(
  `correctness: ${
    Object.values(diff.diffs).map((d) =>
      `${d.arch} ${d.equal}/${d.targets} equal`
    ).join("; ")
  }`,
);

// ── results ────────────────────────────────────────────────────────

const resourceSummary: Record<string, unknown> = {};
for (const name of new Set(resourceLog.map((r) => r.name))) {
  const xs = resourceLog.filter((r) => r.name === name && liveFrom <= r.t);
  resourceSummary[name] = {
    cpuPctMean: mean(
      xs.map((r) => r.cpuPct).filter((x): x is number => x !== null),
    ),
    cpuPctMax: Math.max(...xs.map((r) => r.cpuPct ?? 0)),
    mbMax: Math.max(...xs.map((r) => r.mb ?? 0)),
  };
}
/** Each architecture's processes together: count, CPU, memory. */
const byArch: Record<string, unknown> = {};
for (const arch of archs) {
  const mine = procs.filter((p) => p.arch === arch);
  let cpu = 0;
  let mb = 0;
  for (const p of mine) {
    const r = resourceSummary[p.name] as
      | { cpuPctMean: number | null; mbMax: number }
      | undefined;
    cpu += r?.cpuPctMean ?? 0;
    mb += r?.mbMax ?? 0;
  }
  byArch[arch] = { processes: mine.length, cpuPctMean: cpu, rssMbMax: mb };
}
const results = {
  run: RUN,
  knobs: K,
  world: {
    orgs: world.orgs.length,
    people: world.people.length,
    records: seedRecs.length,
    outputs: outputsCount,
    typists: typists.map((t) =>
      `${t.who} (${t.typist}, ${t.places.length} places)`
    ),
  },
  setupMs: setup,
  keystrokes,
  steady: Object.fromEntries(
    archs.map((a) => [
      a,
      summarize(settles.filter((s) => s.arch === a && steady(s))),
    ]),
  ),
  byKind: Object.fromEntries(archs.map((a) => [a, {
    typical: summarize(
      settles.filter((s) => s.arch === a && steady(s) && s.kind === "typical"),
    ),
    heavy: summarize(
      settles.filter((s) => s.arch === a && steady(s) && s.kind === "heavy"),
    ),
  }])),
  byLength: Object.fromEntries(
    archs.map((
      a,
    ) => [
      a,
      Object.fromEntries(
        [1, 2, 3, 4, 5, 6].map((
          n,
        ) => [
          n === 6 ? "6+" : String(n),
          summarize(
            settles.filter((s) =>
              s.arch === a && steady(s) &&
              (n === 6 ? s.q.length >= 6 : s.q.length === n)
            ),
          ),
        ]),
      ),
    ]),
  ),
  freshness: Object.fromEntries(
    archs.map((a) => [
      a,
      freshness(probes.filter((p) => p.arch === a && steady(p))),
    ]),
  ),
  writes: Object.fromEntries(
    [...lanes].map((
      [a, l],
    ) => [a, {
      done: l.done,
      failures: l.failures,
      ackP50: pct(l.acks, 0.5),
      ackP95: pct(l.acks, 0.95),
    }]),
  ),
  writers: writerStats,
  resources: resourceSummary,
  resourcesByArch: byArch,
  failures: Object.fromEntries(
    Object.entries(failureNotes).map(([k, v]) => [k, {
      ...v,
      e2e: {
        p50: pct(v.e2e, 0.5),
        max: v.e2e.length ? Math.max(...v.e2e) : null,
      },
      extra: windowExtras[v.window] ?? {},
      settles: settles.filter((s) =>
        s.window === v.window && s.arch === v.arch
      ).length,
    }]),
  ),

  fifth,
  correctness: diff,
  reshard: moves,
  neo4jWarm,
  load: {
    uptime: { ...uptimeAt, end: await uptime() },
    load1: {
      median: pct(loadLog.map((x) => x.load1), 0.5),
      max: loadLog.length ? Math.max(...loadLog.map((x) => x.load1)) : null,
    },
    log: loadLog.map((x) => ({
      t: Math.round((x.t - liveFrom) / 1000),
      load1: Math.round(x.load1 * 100) / 100,
    })),
  },
  /** Every settled keystroke's time, architecture, e2e and node ms. */
  settles: K.suite === "reshard"
    ? settles.map((x) => ({
      t: Math.round(x.t - liveFrom),
      arch: x.arch,
      e2e: Math.round(x.e2e * 10) / 10,
      node: x.nodeMax === null ? null : Math.round(x.nodeMax * 10) / 10,
      ok: x.ok,
    }))
    : undefined,
};
const outFile = `${K.out}/${RUN}.json`;
await Deno.writeTextFile(outFile, JSON.stringify(results, null, 1));
say(`results: ${outFile}`);
phase = "done";
running = false;

// ── teardown ───────────────────────────────────────────────────────

if (!K.hold) {
  await teardown();
  if (K.cleanup) {
    // Only this run's own directory, and only after the results are out.
    await Deno.remove(DIR, { recursive: true });
    say(`removed ${DIR}`);
  }
  // An open dashboard holds its event stream: exit without waiting on it.
  for (const c of listeners) {
    try {
      c.close();
    } catch { /* closed */ }
  }
  Deno.exit(0);
} else {
  say("holding: processes and dashboard stay up until interrupted");
}
