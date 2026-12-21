/**
 * Each way of supplying `observe` to a follower, measured the same way,
 * over a store already holding N records. Per strategy and N:
 *
 *   - **write**: N records written in batches of 500 through the writers'
 *     client, against the same through a plain store (the overhead);
 *   - **first start**: a follower with no position brings an in-memory
 *     index in step with the store: ms and rows read;
 *   - **idle**: rows the follower's side reads in 2 s with nothing written;
 *   - **delivery**: 200 single writes, 5 ms apart, in this process: ms
 *     from a write's return to the index holding it (p50, p95, max);
 *   - **other process**: 200 writes from a writer process: seen or not;
 *   - **restart**: stopped, 100 changes (80 rewrites, 20 deletes) made by
 *     another client, restarted from its saved position: ms and rows until
 *     the index agrees, sweeps run, and changes missed;
 *   - **burst**: 10,000 writes in about a second (100 batches of 100 every
 *     10 ms, 30 % rewrites): ms from the burst's end to the index agreeing,
 *     the most pending seen, latency p50 and p99, and URIs handed on per
 *     distinct URI written (duplicates);
 *   - **missed**: the index against a full listing of the store, at the end.
 *
 * Rows are the rows the follower's connection handed back (records,
 * journal, slot changes), counted at its executor.
 *
 *     deno run -A tests/observe-measure.ts [--sizes 16000,160000] \
 *       [--only name,…] [--pg postgresql://…] [--runs 3] [--dir /tmp/…]
 */

import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
} from "@bandeira-tech/b3nd-core/types";
import { Database } from "@db/sqlite";
import { mapToBytes, SaveClient } from "../src/clients/mod.ts";
import { BYTES_ENTITY } from "../src/entity.ts";
import type { EntityStore } from "../src/entity-store.ts";
import { journalled, observeJournal } from "../src/journal.ts";
import {
  bytesFingerprint,
  dataVersionNudge,
  observeBySweep,
  observeNudge,
  withObserve,
} from "../src/observe/mod.ts";
import {
  observePgChanges,
  pgListenNudge,
  PostgresStore,
  provisionPgChanges,
} from "../src/postgres/mod.ts";
import { SqliteStore } from "../src/sqlite/store.ts";
import {
  type FollowBackfillResult,
  type Follower,
  type FollowPosition,
  type FollowRun,
  followStore,
} from "../src/search/follow.ts";
import {
  changeOf,
  executorOver,
  fileExecutor,
  JOURNAL_LAYOUT,
  journalEntry,
} from "./helpers/journal.ts";
import { pgExecutor, pgSession } from "./helpers/pg.ts";

// ── Knobs ─────────────────────────────────────────────────────────────

const flags = new Map<string, string>();
for (let i = 0; i < Deno.args.length; i += 2) {
  flags.set(Deno.args[i].replace(/^--/, ""), Deno.args[i + 1]);
}
const SIZES = (flags.get("sizes") ?? "16000,160000").split(",").map(Number);
const ONLY = flags.get("only")?.split(",") ?? null;
const PG = flags.get("pg") ?? Deno.env.get("B3ND_OBSERVE_PG_URL") ?? null;
/** Follower batch, journal page, listing page. */
const BATCH = Number(flags.get("batch") ?? 500);
/** Poll of the journal suppliers, interval of the sweep. */
const POLL = Number(flags.get("poll") ?? 100);
const SWEEP_EVERY = Number(flags.get("sweep-every") ?? 1000);
const APP = JOURNAL_LAYOUT.scope;
const JOURNAL = { journals: [JOURNAL_LAYOUT], entry: journalEntry };
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ROOT = new URL("../", import.meta.url).pathname;

// ── Strategies ────────────────────────────────────────────────────────

interface Built {
  writer: ProtocolInterfaceNode;
  follow: ProtocolInterfaceNode;
  rows: { read: number; queries: number };
  /** Arguments to `helpers/observe-writer.ts`, before prefix and count. */
  other: string[];
  /** Run once the store is filled, before the first follower. */
  ready?: () => Promise<void>;
  close: () => Promise<void>;
}

interface Strategy {
  name: string;
  backend: "sqlite" | "pg";
  journal: boolean;
  build: (place: string) => Promise<Built>;
}

/** Remove a scratch database the measure made, with its WAL and index. */
async function discard(path: string): Promise<void> {
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    await Deno.remove(file).catch(() => {});
  }
}

const sqliteOpen = async (path: string, journal: boolean) => {
  const w = fileExecutor(path);
  const r = fileExecutor(path);
  const base = new SqliteStore("t", w.executor);
  await base.provisionEntity(base.entitySupport(BYTES_ENTITY));
  const store: EntityStore = journal
    ? journalled(base, { ...JOURNAL, retain: 1_000_000 })
    : base;
  const writer = new SaveClient(mapToBytes, BYTES_ENTITY, store);
  const reader = new SaveClient(
    mapToBytes,
    BYTES_ENTITY,
    new SqliteStore("t", r.executor),
  );
  return {
    w,
    r,
    writer,
    reader,
    other: ["sqlite", path, journal ? "1" : "0"],
    close: async () => {
      w.close();
      r.close();
      await discard(path);
    },
  };
};

const journalObserve = (
  reader: ProtocolInterfaceNode,
  poll: number,
  nudge: Parameters<typeof observeJournal>[0]["nudge"],
) =>
  withObserve(
    reader,
    observeJournal({
      node: reader,
      journals: [JOURNAL_LAYOUT],
      changeOf,
      limit: BATCH,
      poll,
      nudge,
    }),
  );

const STRATEGIES: Strategy[] = [
  {
    name: "sqlite emitter",
    backend: "sqlite",
    journal: false,
    async build(path) {
      const s = await sqliteOpen(path, false);
      return { ...s, follow: s.writer, rows: s.w.rows };
    },
  },
  {
    name: "sqlite sweep",
    backend: "sqlite",
    journal: false,
    async build(path) {
      const s = await sqliteOpen(path, false);
      const follow = withObserve(
        s.reader,
        observeBySweep({
          node: s.reader,
          interval: SWEEP_EVERY,
          limit: 1000,
          fingerprint: bytesFingerprint,
        }),
      );
      return { ...s, follow, rows: s.r.rows };
    },
  },
  {
    name: "sqlite journal, poll",
    backend: "sqlite",
    journal: true,
    async build(path) {
      const s = await sqliteOpen(path, true);
      return {
        ...s,
        follow: journalObserve(s.reader, POLL, null),
        rows: s.r.rows,
      };
    },
  },
  {
    name: "sqlite journal, data_version",
    backend: "sqlite",
    journal: true,
    async build(path) {
      const s = await sqliteOpen(path, true);
      const probe = new Database(path);
      const nudge = dataVersionNudge(executorOver(probe, "BEGIN").executor, 1);
      return {
        ...s,
        follow: journalObserve(s.reader, 1000, nudge),
        rows: s.r.rows,
        close: async () => {
          probe.close();
          await s.close();
        },
      };
    },
  },
  {
    name: "sqlite journal, emitter nudge",
    backend: "sqlite",
    journal: true,
    async build(path) {
      const s = await sqliteOpen(path, true);
      return {
        ...s,
        follow: journalObserve(
          s.reader,
          POLL,
          observeNudge(s.writer, `${APP}**`),
        ),
        rows: s.r.rows,
      };
    },
  },
];

let tables = 0;
const pgOpen = async (journal: boolean, notify: boolean) => {
  const w = pgExecutor(PG!, 4);
  const r = pgExecutor(PG!, 4);
  const table = `m${Date.now().toString(36)}${tables++}`;
  const channel = `${table}_j`;
  await w.executor.query(`DROP TABLE IF EXISTS ${table}_bytes_data`);
  const base = new PostgresStore(
    table,
    w.executor,
    notify ? { notify: channel } : {},
  );
  const meta = base.entitySupport(BYTES_ENTITY);
  await base.provisionEntity(meta);
  const store: EntityStore = journal
    ? journalled(base, { ...JOURNAL, retain: 1_000_000 })
    : base;
  const writer = new SaveClient(mapToBytes, BYTES_ENTITY, store);
  const reader = new SaveClient(
    mapToBytes,
    BYTES_ENTITY,
    new PostgresStore(table, r.executor),
  );
  return {
    w,
    r,
    table,
    channel,
    meta,
    writer,
    reader,
    other: ["pg", PG!, table, journal ? "1" : "0", notify ? channel : "-"],
    close: async () => {
      await w.executor.query(`DROP TABLE IF EXISTS ${table}_bytes_data`);
      await w.close();
      await r.close();
    },
  };
};

if (PG !== null) {
  STRATEGIES.push(
    {
      name: "pg emitter",
      backend: "pg",
      journal: false,
      async build() {
        const s = await pgOpen(false, false);
        return { ...s, follow: s.writer, rows: s.w.rows };
      },
    },
    {
      name: "pg journal, poll",
      backend: "pg",
      journal: true,
      async build() {
        const s = await pgOpen(true, false);
        return {
          ...s,
          follow: journalObserve(s.reader, POLL, null),
          rows: s.r.rows,
        };
      },
    },
    {
      name: "pg journal, LISTEN",
      backend: "pg",
      journal: true,
      async build() {
        const s = await pgOpen(true, true);
        const listener = await pgSession(PG!);
        return {
          ...s,
          follow: journalObserve(
            s.reader,
            1000,
            pgListenNudge(listener, s.channel, JOURNAL_LAYOUT.prefix),
          ),
          rows: s.r.rows,
          close: async () => {
            await listener.end();
            await s.close();
          },
        };
      },
    },
    {
      name: "pg slot",
      backend: "pg",
      journal: false,
      async build() {
        const s = await pgOpen(false, false);
        const slot = `${s.table}_slot`;
        const publication = `${s.table}_pub`;
        return {
          ...s,
          follow: withObserve(
            s.reader,
            observePgChanges({
              executor: s.r.executor,
              slot,
              publication,
              table: s.meta.tableName,
              limit: BATCH,
              poll: POLL,
              nudge: null,
            }),
          ),
          rows: s.r.rows,
          ready: () =>
            provisionPgChanges(s.r.executor, {
              slot,
              publication,
              table: s.meta.tableName,
            }),
          close: async () => {
            await s.r.executor.query(
              "SELECT pg_drop_replication_slot($1) FROM pg_replication_slots WHERE slot_name = $1",
              [slot],
            );
            await s.r.executor.query(
              `DROP PUBLICATION IF EXISTS ${publication}`,
            );
            await s.close();
          },
        };
      },
    },
  );
}

// ── The index a follower keeps ────────────────────────────────────────

const text = (payload: unknown) => decoder.decode(payload as Uint8Array);

class Index {
  readonly held = new Map<string, string>();
  /** URI → the value written last, null for a delete. */
  readonly want = new Map<string, string | null>();
  /** URI → when the index first held what `want` says. */
  readonly arrived = new Map<string, number>();
  /** URI → hand-ons. */
  readonly handed = new Map<string, number>();
  private waiting: { ok: () => boolean; resolve: () => void }[] = [];

  private note(uri: string, value: string | null) {
    if (value === null) this.held.delete(uri);
    else this.held.set(uri, value);
    if (this.want.has(uri) && this.want.get(uri) === value) {
      if (!this.arrived.has(uri)) this.arrived.set(uri, performance.now());
    }
  }

  readonly target = {
    receive: (outputs: Output[]): Promise<ReceiveResult[]> => {
      for (const [uri, payload] of outputs) {
        this.handed.set(uri, (this.handed.get(uri) ?? 0) + 1);
        this.note(uri, payload === null ? null : text(payload));
      }
      this.check();
      return Promise.resolve(outputs.map(() => ({ accepted: true })));
    },
  };

  /** A listing backfill: sets what it lists, removes what it does not. */
  backfill(node: ProtocolInterfaceNode) {
    return async (run: FollowRun): Promise<FollowBackfillResult> => {
      const params = new URLSearchParams({
        fn: "find",
        sortBy: "uri",
        limit: String(run.budget),
      });
      if (run.from !== undefined) params.set("cursor", run.from);
      const [[, page]] = await node.read([`${run.prefix}**?${params}`]);
      const answer = page as unknown as Output[];
      const slot = answer[answer.length - 1] as unknown as [
        string,
        { next: unknown },
      ];
      const rows = answer.slice(0, -1);
      const done = rows.length === 0 || slot[1].next === null;
      const mark = done ? null : rows[rows.length - 1][0];
      const listed = new Set(rows.map(([uri]) => uri));
      let removed = 0;
      for (const uri of [...this.held.keys()]) {
        if (
          (run.from === undefined || uri > run.from) &&
          (mark === null || uri <= mark) && !listed.has(uri)
        ) {
          this.note(uri, null);
          removed++;
        }
      }
      for (const [uri, payload] of rows) this.note(uri, text(payload));
      this.check();
      return { mark, records: rows.length, removed };
    };
  }

  /** Expect `uri` to end as `value`. */
  expect(uri: string, value: string | null) {
    this.want.set(uri, value);
    this.arrived.delete(uri);
    if (this.held.get(uri) === (value ?? undefined)) {
      this.arrived.set(uri, performance.now());
    }
  }

  agrees(uris: Iterable<string>): boolean {
    for (const uri of uris) {
      if ((this.held.get(uri) ?? null) !== this.want.get(uri)) return false;
    }
    return true;
  }

  private check() {
    const ready = this.waiting.filter((w) => w.ok());
    this.waiting = this.waiting.filter((w) => !w.ok());
    for (const w of ready) w.resolve();
  }

  /** Resolves once `ok()` holds; false after `ms`. */
  until(ok: () => boolean, ms: number): Promise<boolean> {
    if (ok()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting = this.waiting.filter((w) => w !== entry);
        resolve(false);
      }, ms);
      const entry = {
        ok,
        resolve: () => {
          clearTimeout(timer);
          resolve(true);
        },
      };
      this.waiting.push(entry);
    });
  }
}

// ── Measuring ─────────────────────────────────────────────────────────

const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uriOf = (i: number) =>
  `${APP}orgs/o${i % 10}/u${i % 97}/notes/${String(i).padStart(7, "0")}`;

async function put(
  node: ProtocolInterfaceNode,
  outputs: [string, string | null][],
) {
  const results = await node.receive(
    outputs.map((
      [uri, v],
    ): Output => [uri, v === null ? null : encoder.encode(v)]),
  );
  if (results.some((r) => !r.accepted)) {
    throw new Error(
      `a write refused: ${results.find((r) => !r.accepted)?.error}`,
    );
  }
}

async function fill(node: ProtocolInterfaceNode, n: number, index: Index) {
  const began = performance.now();
  for (let i = 0; i < n; i += 500) {
    const batch: [string, string][] = [];
    for (let k = i; k < Math.min(n, i + 500); k++) {
      batch.push([uriOf(k), `note ${k} round 0`]);
    }
    await put(node, batch);
    for (const [uri, v] of batch) index.want.set(uri, v);
  }
  return performance.now() - began;
}

async function plainWrite(backend: "sqlite" | "pg", n: number, dir: string) {
  const index = new Index();
  if (backend === "sqlite") {
    const s = await sqliteOpen(`${dir}/plain-${n}.db`, false);
    try {
      return await fill(s.writer, n, index);
    } finally {
      await s.close();
    }
  }
  const s = await pgOpen(false, false);
  try {
    return await fill(s.writer, n, index);
  } finally {
    await s.close();
  }
}

/** Everything under APP in the store, read outside the counted rows. */
async function listing(
  node: ProtocolInterfaceNode,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let cursor: string | null = null;
  for (;;) {
    const params = new URLSearchParams({
      fn: "find",
      sortBy: "uri",
      limit: "5000",
    });
    if (cursor !== null) params.set("cursor", cursor);
    const [[, page]] = await node.read([`${APP}**?${params}`]);
    const answer = page as unknown as Output[];
    const rows = answer.slice(0, -1);
    for (const [uri, payload] of rows) out.set(uri, text(payload));
    const slot = answer[answer.length - 1] as unknown as [
      string,
      { next: unknown },
    ];
    if (rows.length === 0 || slot[1].next === null) return out;
    cursor = rows[rows.length - 1][0];
  }
}

function missed(index: Index, store: Map<string, string>): number {
  let n = 0;
  for (const [uri, v] of store) if (index.held.get(uri) !== v) n++;
  for (const uri of index.held.keys()) if (!store.has(uri)) n++;
  return n;
}

/**
 * A sender learning that its sends have settled: it observes the store
 * itself (with an empty cursor, or bare when that is refused), sends 200
 * outputs in 10 receives of 20, and times from each receive's return to
 * the URI coming back through observe.
 */
async function sendSeen(
  node: ProtocolInterfaceNode,
  writer: ProtocolInterfaceNode,
  tag: string,
): Promise<{ p50: number; p95: number; allMs: number; seen: number }> {
  const stop = new AbortController();
  const pattern = `${APP}**`;
  const open = (locator: string) =>
    node.observe([locator], stop.signal)[Symbol.asyncIterator]();
  let it = open(`${pattern}?cursor=`);
  let first: Promise<IteratorResult<readonly string[]>> = it.next();
  try {
    await first;
  } catch {
    it = open(pattern); // refused: a live supplier, listening at once
    first = it.next();
  }
  const sentAt = new Map<string, number>();
  const seenAt = new Map<string, number>();
  let done!: () => void;
  const all = new Promise<void>((r) => (done = r));
  (async () => {
    let next = first;
    try {
      for (;;) {
        const step = await next;
        if (step.done) return;
        const now = performance.now();
        for (const v of step.value) {
          if (sentAt.has(v) && !seenAt.has(v)) seenAt.set(v, now);
        }
        if (seenAt.size === 200) done();
        next = it.next();
      }
    } catch {
      // stopped
    }
  })();
  const t0 = performance.now();
  for (let b = 0; b < 10; b++) {
    const batch: [string, string][] = [];
    for (let k = 0; k < 20; k++) {
      batch.push([`${APP}sent/${tag}/${b * 20 + k}`, `sent ${b} ${k}`]);
    }
    for (const [uri] of batch) sentAt.set(uri, 0);
    await put(writer, batch);
    const at = performance.now();
    for (const [uri] of batch) {
      sentAt.set(uri, at);
      // Seen before the receive returned: counts as at once.
      if (seenAt.has(uri)) seenAt.set(uri, at);
    }
  }
  await Promise.race([all, pause(30_000)]);
  const allMs = performance.now() - t0;
  stop.abort();
  it.return?.(undefined).catch(() => {});
  const lat = [...seenAt].map(([uri, at]) => at - sentAt.get(uri)!);
  return {
    p50: pct(lat, 50),
    p95: pct(lat, 95),
    allMs,
    seen: seenAt.size,
  };
}

interface Row {
  strategy: string;
  n: number;
  writeMs: number;
  plainMs: number;
  firstMs: number;
  firstRows: number;
  idleRows: number;
  idleQueries: number;
  lat: { p50: number; p95: number; max: number; got: number };
  sent: { p50: number; p95: number; allMs: number; seen: number };
  other: { seen: boolean; ms: number };
  restart: { ms: number; rows: number; sweeps: number; missed: number };
  burst: {
    writeMs: number;
    drainMs: number;
    maxPending: number;
    p50: number;
    p99: number;
    perUri: number;
    agreed: boolean;
  };
  missed: number;
}

async function measure(
  s: Strategy,
  n: number,
  dir: string,
  plainMs: number,
): Promise<Row> {
  const built = await s.build(
    `${dir}/${s.name.replaceAll(/[^a-z]+/g, "-")}-${n}.db`,
  );
  const index = new Index();
  let position: FollowPosition | null = null;
  let follower: Follower | null = null;
  const start = () => {
    follower = followStore({
      store: built.follow,
      prefix: APP,
      target: index.target,
      backfill: index.backfill(built.follow),
      position,
      savePosition: (p) => {
        position = p;
        return Promise.resolve();
      },
      batch: BATCH,
      retry: 100,
    });
    return follower;
  };
  try {
    const writeMs = await fill(built.writer, n, index);
    await built.ready?.();

    // First start.
    let rows0 = built.rows.read;
    let t0 = performance.now();
    start();
    const all = () => index.agrees(index.want.keys());
    if (!(await index.until(all, 600_000))) {
      throw new Error("first start stalled");
    }
    const firstMs = performance.now() - t0;
    await follower!.caughtUp();
    const firstRows = built.rows.read - rows0;

    // Idle.
    rows0 = built.rows.read;
    const q0 = built.rows.queries;
    await pause(2000);
    const idleRows = built.rows.read - rows0;
    const idleQueries = built.rows.queries - q0;

    // Delivery.
    const lats: number[] = [];
    const lat: string[] = [];
    for (let i = 0; i < 200; i++) {
      const uri = `${APP}lat/${String(i).padStart(4, "0")}`;
      const v = `lat ${i}`;
      await put(built.writer, [[uri, v]]);
      const at = performance.now();
      index.expect(uri, v);
      lat.push(uri);
      index.until(() => index.arrived.has(uri), 60_000).then((ok) => {
        if (ok) lats.push(index.arrived.get(uri)! - at);
      });
      await pause(5);
    }
    await index.until(() => index.agrees(lat), 60_000);
    await pause(10);

    // A sender seeing its own sends settle.
    const sent = await sendSeen(built.follow, built.writer, "a");
    for (let i = 0; i < 200; i++) {
      const b = Math.floor(i / 20);
      index.expect(`${APP}sent/a/${i}`, `sent ${b} ${i % 20}`);
    }

    // Another process.
    const other: string[] = [];
    for (let i = 0; i < 200; i++) {
      const uri = `${APP}other/${i}`;
      other.push(uri);
      index.expect(uri, `other ${i}`);
    }
    t0 = performance.now();
    const proc = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        "tests/helpers/observe-writer.ts",
        ...built.other,
        `${APP}other/`,
        "200",
      ],
      cwd: ROOT,
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (!proc.success) throw new Error(decoder.decode(proc.stderr));
    const seen = await index.until(() => index.agrees(other), 10_000);
    const otherMs = performance.now() - t0;
    if (!seen) {
      // Bring the index in step for what follows: the store holds them.
      for (const uri of other) {
        index.want.set(uri, `other ${other.indexOf(uri)}`);
      }
    }

    // Restart.
    await follower!.caughtUp();
    await follower!.stop();
    const changed: string[] = [];
    const changes: [string, string | null][] = [];
    for (let c = 0; c < 100; c++) {
      const i = Math.floor(((c + 0.5) * n) / 100) % n;
      const uri = uriOf(i);
      const v = c % 5 === 4 ? null : `note ${i} round 1`;
      changes.push([uri, v]);
      changed.push(uri);
    }
    await put(built.writer, changes);
    for (const [uri, v] of changes) index.expect(uri, v);
    if (!seen) { for (const uri of other) changed.push(uri); }
    rows0 = built.rows.read;
    t0 = performance.now();
    start();
    if (!(await index.until(() => index.agrees(changed), 600_000))) {
      throw new Error("restart stalled");
    }
    const restartMs = performance.now() - t0;
    await follower!.caughtUp();
    const restartRows = built.rows.read - rows0;
    const restartSweeps = follower!.lag().sweeps;
    const restartMissed = missed(index, await listing(built.writer));

    // Burst.
    let maxPending = 0;
    let sampling = true;
    (async () => {
      while (sampling) {
        maxPending = Math.max(maxPending, follower!.lag().pending);
        await pause(10);
      }
    })();
    const burst: string[] = [];
    const writtenAt = new Map<string, number>();
    t0 = performance.now();
    let fresh = 0;
    for (let b = 0; b < 100; b++) {
      const batch: [string, string][] = [];
      for (let k = 0; k < 100; k++) {
        const rewrite = (b * 100 + k) % 10 < 3;
        const uri = rewrite
          ? uriOf((b * 7919 + k * 104729) % n)
          : `${APP}burst/${String(fresh++).padStart(6, "0")}`;
        batch.push([uri, `burst ${b} ${k}`]);
      }
      const began = performance.now();
      await put(built.writer, batch);
      const done = performance.now();
      for (const [uri, v] of batch) {
        index.expect(uri, v);
        writtenAt.set(uri, done);
        burst.push(uri);
      }
      const left = 10 - (done - began);
      if (left > 0) await pause(left);
    }
    const burstWriteMs = performance.now() - t0;
    const burstEnd = performance.now();
    const agreed = await index.until(() => index.agrees(burst), 600_000);
    const drainMs = performance.now() - burstEnd;
    sampling = false;
    const burstLat = [...new Set(burst)].map((uri) =>
      index.arrived.get(uri)! - writtenAt.get(uri)!
    );
    const handed = [...new Set(burst)].reduce(
      (sum, uri) => sum + (index.handed.get(uri) ?? 0),
      0,
    );
    await follower!.caughtUp();
    const finalMissed = missed(index, await listing(built.writer));
    await follower!.stop();
    return {
      strategy: s.name,
      n,
      writeMs,
      plainMs,
      firstMs,
      firstRows,
      idleRows,
      idleQueries,
      lat: {
        p50: pct(lats, 50),
        p95: pct(lats, 95),
        max: Math.max(...lats),
        got: lats.length,
      },
      sent,
      other: { seen, ms: otherMs },
      restart: {
        ms: restartMs,
        rows: restartRows,
        sweeps: restartSweeps,
        missed: restartMissed,
      },
      burst: {
        writeMs: burstWriteMs,
        drainMs,
        maxPending,
        p50: pct(burstLat, 50),
        p99: pct(burstLat, 99),
        perUri: handed / new Set(burst).size,
        agreed,
      },
      missed: finalMissed,
    };
  } finally {
    await (follower as Follower | null)?.stop().catch(() => {});
    await built.close();
  }
}

const f = (x: number, d = 0) =>
  Number.isFinite(x)
    ? x.toLocaleString("en", { maximumFractionDigits: d })
    : "-";

console.log(
  `observe strategies; batch ${BATCH}; journal poll ${POLL} ms; sweep every ${SWEEP_EVERY} ms\n`,
);
// One directory, reused: each scratch database is removed when its run
// closes, so the measure holds one or two at a time.
const dir = flags.get("dir") ?? "/tmp/observe-measure";
await Deno.mkdir(dir, { recursive: true });

/** Writing N through each kind of store, the median of `runs`. */
async function overhead(n: number, runs: number) {
  const kinds: [
    string,
    () => Promise<
      { writer: ProtocolInterfaceNode; close: () => Promise<void> }
    >,
  ][] = [
    [
      "sqlite plain",
      () => sqliteOpen(`${dir}/w-${crypto.randomUUID()}.db`, false),
    ],
    [
      "sqlite journalled",
      () => sqliteOpen(`${dir}/w-${crypto.randomUUID()}.db`, true),
    ],
  ];
  if (PG !== null) {
    kinds.push(
      ["pg plain", () => pgOpen(false, false)],
      ["pg journalled", () => pgOpen(true, false)],
      ["pg journalled + NOTIFY", () => pgOpen(true, true)],
    );
  }
  console.log(
    `\n## writing ${
      f(n)
    } records, batches of 500, ${runs} rounds, each kind once a round\n`,
  );
  console.log("| store | median ms | median of the round's ratio to plain |");
  console.log("| --- | --: | --: |");
  const chosen = kinds.filter(([name]) =>
    ONLY === null || ONLY.some((o) => name.includes(o.split(" ")[0]))
  );
  // Kinds interleaved within a round, so each ratio compares runs made
  // under the same load.
  const times = new Map<string, number[]>(chosen.map(([k]) => [k, []]));
  const ratios = new Map<string, number[]>(chosen.map(([k]) => [k, []]));
  for (let i = 0; i < runs; i++) {
    const round = new Map<string, number>();
    for (const [name, open] of chosen) {
      const s = await open();
      try {
        round.set(name, await fill(s.writer, n, new Index()));
      } finally {
        await s.close();
      }
    }
    for (const [name, ms] of round) {
      times.get(name)!.push(ms);
      const base = round.get(`${name.split(" ")[0]} plain`)!;
      ratios.get(name)!.push(ms / base);
    }
  }
  for (const [name] of chosen) {
    console.log(
      `| ${name} | ${f(pct(times.get(name)!, 50))} | ${
        pct(ratios.get(name)!, 50).toFixed(2)
      } |`,
    );
  }
}

for (const n of SIZES) {
  if (flags.get("overhead") !== "0") {
    await overhead(n, Number(flags.get("runs") ?? 3));
  }
  const plain = new Map<string, number>();
  const rows: Row[] = [];
  for (const s of STRATEGIES) {
    if (ONLY !== null && !ONLY.some((o) => s.name.includes(o))) continue;
    if (!plain.has(s.backend)) {
      plain.set(s.backend, await plainWrite(s.backend, n, dir));
    }
    const r = await measure(s, n, dir, plain.get(s.backend)!);
    rows.push(r);
    console.error(`done: ${s.name} at ${n}`);
    console.log(JSON.stringify(r));
  }
  console.log(`\n## ${f(n)} records\n`);
  console.log(
    "| strategy | write x plain | first start ms / rows | idle queries / rows, 2 s | delivery p50 / p95 / max ms | send→seen p50 / p95 ms, all 200 | other process | restart ms / rows / sweeps / missed | burst drain ms / max pending / p50 / p99 ms / per URI | missed |",
  );
  console.log("| --- | --: | --: | --: | --: | --: | :-: | --: | --: | --: |");
  for (const r of rows) {
    console.log(
      `| ${r.strategy} | ${(r.writeMs / r.plainMs).toFixed(2)} (${
        f(r.writeMs)
      } ms) | ${f(r.firstMs)} / ${f(r.firstRows)} | ${f(r.idleQueries)} / ${
        f(r.idleRows)
      } | ${f(r.lat.p50, 1)} / ${f(r.lat.p95, 1)} / ${f(r.lat.max, 1)}${
        r.lat.got < 200 ? ` (${r.lat.got}/200)` : ""
      } | ${f(r.sent.p50, 1)} / ${f(r.sent.p95, 1)}, ${
        r.sent.seen === 200 ? `${f(r.sent.allMs)} ms` : `${r.sent.seen}/200`
      } | ${r.other.seen ? `yes, ${f(r.other.ms)} ms` : "no"} | ${
        f(r.restart.ms)
      } / ${f(r.restart.rows)} / ${r.restart.sweeps} / ${r.restart.missed} | ${
        f(r.burst.drainMs)
      } / ${f(r.burst.maxPending)} / ${f(r.burst.p50)} / ${f(r.burst.p99)} / ${
        r.burst.perUri.toFixed(2)
      }${r.burst.agreed ? "" : " (stalled)"} | ${r.missed} |`,
    );
  }
}
Deno.exit(0);
