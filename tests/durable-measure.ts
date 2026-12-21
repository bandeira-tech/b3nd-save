/**
 * What FTS5 search costs inside a SQLite-backed Durable Object, run in
 * `workerd`, against what it replaces: one unpaged `<root>**?fn=find` per
 * place, matched where it lands.
 *
 *     B3ND_WORKERD=/path/to/workerd deno run -A tests/durable-measure.ts \
 *       [--scales=1,5] [--places=2,5,20] [--deadlines=300,500,2000] \
 *       [--typists=1,4] [--runs=3] [--json=<file>] \
 *       [--wait-while=<pattern>] [--wait-minutes=150] \
 *       [--wait-except=<text>] \
 *       [--phases=fill,writes,typing,memory,wake,explain,rows,amid] \
 *       [--modes=plain,journal,inline,follow] [--saves=40]
 *
 * Three more phases count rows and bytes only, and are asked for by name:
 *
 *   - `orders`: one keystroke of 1, 2 and 4 letters, in URI order, by
 *     `x-order=relevance` and by `x-order=recent`, over objects whose index
 *     keeps times (`time: "dated"`), the scope given as the places
 *     searches start at; where one such read's rows go; what a read of the
 *     latest records with no search word would cost over the time index;
 *     and `recent` again with one scope entry above every place;
 *   - `timed-writes`: rows per record write with the time kept and
 *     without, in the same `receive` and behind the follower;
 *   - `ids`: what a token that is each record's alone (an id in its text)
 *     costs the index: bytes, vocabulary, rows written, and rows read to
 *     find a record by it.
 *
 * The fixture (`tests/durable/fixture.ts`): 20 places, each holding 400
 * records at scale 1 (notes, tasks, contacts, events, bookmarks; 8,000 in
 * all), 2,000 at scale 5 (40,000). One object per configuration, its rows
 * counted by each statement's cursor (`rowsRead`, `rowsWritten`: what a
 * Durable Object is billed by).
 *
 * A typist types four queries a letter at a time (a person's name, a word
 * most records hold, a rarer one, two words), with gaps drawn per key
 * (most 80 to 220 ms, some pauses of 280 to 900 ms); a search is sent only
 * when 250 ms pass after a key, as an omnibar's debounce does. Each search
 * is one `read` holding one locator per place,
 * `<place>{kind}/{id}?search=…&limit=5&format=records`. Typists run at
 * once, each sending its next search when the last is answered; the gaps
 * decide which searches are sent, not when.
 *
 * Measured per search: rows read and written, rows and bytes answered,
 * time inside the object, time at the client, and whether the deadline cut
 * it (partial: some locators refused with `deadline`; blank: all). CPU ms
 * per request is the `workerd` process's CPU time over the requests of a
 * run (with the Worker in front and the RPC to the object), less nothing:
 * an empty request's cost is reported beside it. Memory is the process's
 * resident size. Cold wake is a restart of the process over the same disk,
 * then the first search of one object.
 *
 * `--phases=rows` asks one search per role at 1, 2 and 4 letters, over 2,
 * 5 and 20 places, and reports the rows each read: what a keystroke of
 * that length costs. Rows do not depend on the machine's load, and the
 * index holds the same rows whoever keeps it, so this phase reads the
 * `inline` objects (`--modes=inline` fills only those).
 *
 * `--phases=amid` is writes landing during searches: four typists search
 * every place while one note is saved again every 500 ms (`--saves` of
 * them a run), for each way of keeping the index. Per run it reports the
 * rows each search read (its own, from the node's `cost`, whatever else
 * ran beside it), the rows each save read and wrote, the searches' times,
 * and how long after a save began a search first found it. A run of the
 * same typists with no saves stands beside it.
 *
 * `--wait-while=<pattern>`: before each timed step, wait while a process
 * matching `pattern` runs (polled every 60 s, for `--wait-minutes` at most,
 * 150 unless given; this process and its parents are not counted, nor any
 * whose command line holds `--wait-except`), so a
 * timing does not share the machine with it. Load averages are recorded
 * with every step either way.
 */

import { fromFileUrl } from "@std/path";
import { startWorkerd, type Workerd } from "./durable/workerd.ts";
import {
  idToken,
  PER_PLACE,
  placeRecords,
  placeRoot,
  PLACES,
  queries,
  ROOT,
} from "./durable/fixture.ts";

const flag = (name: string, fallback: string): string =>
  Deno.args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ??
    fallback;
const list = (name: string, fallback: string) =>
  flag(name, fallback).split(",").filter(Boolean).map(Number);

const WORKERD = Deno.env.get("B3ND_WORKERD");
if (!WORKERD) throw new Error("B3ND_WORKERD must name a workerd binary");
const SCALES = list("scales", "1,5");
const PLACE_COUNTS = list("places", "2,5,20");
const DEADLINES = list("deadlines", "300,500,2000");
const TYPISTS = list("typists", "1,4");
const RUNS = Number(flag("runs", "3"));
const JSON_OUT = flag("json", "");
const WAIT_WHILE = flag("wait-while", "");
const WAIT_MINUTES = Number(flag("wait-minutes", "150"));
const WAIT_EXCEPT = flag("wait-except", "");
const PHASES = new Set(
  flag("phases", "fill,writes,typing,memory,wake,explain").split(","),
);
const MODES = new Set(
  flag("modes", "plain,journal,inline,follow").split(","),
);
const SAVES = Number(flag("saves", "40"));
const SAVE_EVERY_MS = 500;
const SEED = 1;
const DEBOUNCE_MS = 250;
const LIMIT = 5;
const PREFIXES: Record<string, number[]> = { none: [], "1,2,3": [1, 2, 3] };

// ── Machine ──────────────────────────────────────────────────────────

function load(): string {
  return Deno.loadavg().map((x) => x.toFixed(2)).join(" ");
}

/**
 * This process and the ones it descends from. The pattern is on their own
 * command lines (`--wait-while=<pattern>`), so `pgrep -f` finds them too,
 * and a measure that counted them would wait for itself.
 */
async function ownProcesses(): Promise<Set<number>> {
  const out = new Set<number>([Deno.pid]);
  let pid = Deno.pid;
  for (let i = 0; i < 16; i++) {
    const { stdout } = await new Deno.Command("ps", {
      args: ["-o", "ppid=", "-p", String(pid)],
    }).output();
    const parent = Number(new TextDecoder().decode(stdout).trim());
    if (!Number.isInteger(parent) || parent <= 1) break;
    out.add(parent);
    pid = parent;
  }
  return out;
}

async function quiet(): Promise<string> {
  if (!WAIT_WHILE) return "not checked";
  const own = await ownProcesses();
  const t0 = Date.now();
  for (;;) {
    const { stdout } = await new Deno.Command("pgrep", {
      args: ["-fl", WAIT_WHILE],
      stdout: "piped",
    }).output();
    // Not counted: this process and its parents, and whatever
    // `--wait-except` names (a `tail -f` left following a log is not work).
    const others = new TextDecoder().decode(stdout).split("\n")
      .filter((line) => line.trim() !== "")
      .filter((line) => !own.has(Number(line.trim().split(" ")[0])))
      .filter((line) => WAIT_EXCEPT === "" || !line.includes(WAIT_EXCEPT));
    if (others.length === 0) {
      return Date.now() - t0 < 1000
        ? "quiet"
        : `waited ${Math.round((Date.now() - t0) / 60_000)} min`;
    }
    if (Date.now() - t0 > WAIT_MINUTES * 60_000) {
      return `busy after ${WAIT_MINUTES} min; measured`;
    }
    await new Promise((r) => setTimeout(r, 60_000));
  }
}

async function ps(pid: number): Promise<{ cpuMs: number; rssMb: number }> {
  const { stdout } = await new Deno.Command("ps", {
    args: ["-o", "time=,rss=", "-p", String(pid)],
  }).output();
  const [time, rss] = new TextDecoder().decode(stdout).trim().split(/\s+/);
  const parts = time.split(":").map(Number);
  const seconds = parts.reduce((acc, x) => acc * 60 + x, 0);
  return { cpuMs: seconds * 1000, rssMb: Number(rss) / 1024 };
}

// ── Numbers ──────────────────────────────────────────────────────────

function quantile(xs: number[], q: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}
const median = (xs: number[]) => quantile(xs, 0.5);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const r1 = (x: number) => Math.round(x * 10) / 10;

// ── Typing ───────────────────────────────────────────────────────────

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

/** What a debounced omnibar sends while `query` is typed. */
function debounced(query: string, r: () => number): string[] {
  const sent: string[] = [];
  for (let i = 1; i <= query.length; i++) {
    const last = i === query.length;
    const gap = r() < 0.7 ? 80 + r() * 140 : 280 + r() * 620;
    const typed = query.slice(0, i);
    if ((last || gap >= DEBOUNCE_MS) && typed.trim().length > 0) {
      sent.push(typed);
    }
  }
  return sent;
}

/** One locator per place; `order` is an `x-order`, or "uri" for none. */
function locators(places: number, typed: string, order = "uri"): string[] {
  return Array.from(
    { length: places },
    (_, p) =>
      `${placeRoot(p)}{kind}/{id}?search=${
        encodeURIComponent(typed)
      }&limit=${LIMIT}&format=records${
        order === "uri" ? "" : `&x-order=${order}`
      }`,
  );
}

const roots = (places: number) =>
  Array.from({ length: places }, (_, p) => placeRoot(p));

interface Search {
  ms: number;
  answered: number;
  late: number;
  other: number;
  rows: number;
  bytes: number;
  rowsRead: number;
  rowsWritten: number;
  statements: number;
  /** The read's own cost, as the node counted it. */
  cost: {
    rowsRead: number | null;
    recordsRead: number;
    statements: number;
    statementsRefused: number;
  } | null;
}

interface Saved {
  saveMs: number;
  findableMs: number;
  afterSaveMs: number;
  looks: number;
  looksRowsRead: number;
}

interface Baseline {
  ms: number;
  readMs: number;
  rows: number;
  bytes: number;
  matched: number;
  rowsRead: number;
  rowsWritten: number;
}

// ── Objects ──────────────────────────────────────────────────────────

const name = (mode: string, scale: number, prefixes: string) =>
  `${mode}-s${scale}-p${prefixes.replaceAll(",", "")}`;

async function call<T>(
  rt: Workerd,
  object: string,
  method: string,
  arg: unknown,
): Promise<T> {
  return await rt.post(`/bench/${object}/${method}`, [arg]) as T;
}

async function fill(
  rt: Workerd,
  object: string,
  config: unknown,
  scale: number,
) {
  await call(rt, object, "open", config);
  let rowsWritten = 0;
  let records = 0;
  let ms = 0;
  for (let p = 0; p < PLACES; p++) {
    const got = await call<
      { records: number; rowsWritten: number; ms: number }
    >(
      rt,
      object,
      "load",
      { from: p, to: p + 1, scale, seed: SEED },
    );
    rowsWritten += got.rowsWritten;
    records += got.records;
    ms += got.ms;
  }
  return { records, rowsWritten, ms };
}

/** What an object is set up as (`Bench.open`). */
interface Setup {
  mode: string;
  prefixes: number[];
  /** What a record says, and its time or none, by name. */
  text: string;
  time: string | null;
  scope: string[];
}

/** The scope as the places searches start at, and as one entry above them. */
const BY_PLACE = [`${ROOT}{place}/`];
const WHOLE = [ROOT];

const filledOnce = new Map<string, Record<string, unknown>>();

/** Fill an object once per run, and say what the fill cost. */
async function ensure(
  rt: Workerd,
  object: string,
  setup: Setup,
  scale: number,
): Promise<Record<string, unknown>> {
  const had = filledOnce.get(object);
  if (had !== undefined) return had;
  const got = await fill(rt, object, {
    ...setup,
    root: ROOT,
    retain: 100_000,
    poll: 60_000,
  }, scale);
  const info = await call<Record<string, unknown>>(rt, object, "info", {});
  const out = {
    ...got,
    rowsWrittenPerRecord: r1(got.rowsWritten / got.records),
    databaseSize: info.databaseSize,
    indexed: info.indexed,
    vocabulary: info.vocabulary,
    ftsBytes: info.ftsBytes,
    wordsBytes: info.wordsBytes,
  };
  filledOnce.set(object, out);
  console.log(object, JSON.stringify(out));
  return out;
}

// ── Run ──────────────────────────────────────────────────────────────

const report: Record<string, unknown> = {
  workerd: "local workerd, SQLite-backed Durable Objects on a local disk",
  started: new Date().toISOString(),
  load: load(),
  runs: RUNS,
  fixture: { places: PLACES, perPlace: PER_PLACE, root: ROOT },
  queries: queries(),
  scales: {},
};

const rt = await startWorkerd({
  workerd: WORKERD,
  entry: fromFileUrl(new URL("./durable/worker.ts", import.meta.url)),
  compatibilityDate: "2026-06-01",
  // A fill of one place at the largest size, on a loaded machine.
  requestMs: 600_000,
});
try {
  for (const scale of SCALES) {
    const out: Record<string, unknown> = {};
    (report.scales as Record<string, unknown>)[scale] = out;
    console.log(`\n## scale ${scale}`);

    // Fill: one object per mode, and the follower's with each prefix setting.
    // No time is kept in these, and the scope is one entry: as measured
    // before times were kept.
    const standard = (mode: string, prefixes: number[]): Setup => ({
      mode,
      prefixes,
      text: "json",
      time: null,
      scope: WHOLE,
    });
    const every: Record<string, Setup> = {
      [name("plain", scale, "none")]: standard("plain", []),
      [name("journal", scale, "none")]: standard("journal", []),
      [name("inline", scale, "none")]: standard("inline", []),
      [name("inline", scale, "1,2,3")]: standard("inline", [1, 2, 3]),
      [name("follow", scale, "none")]: standard("follow", []),
      [name("follow", scale, "1,2,3")]: standard("follow", [1, 2, 3]),
    };
    // Filled only for the phases that read them; the rows-only phases
    // asked for by name (`orders`, `timed-writes`, `ids`) fill their own.
    const objects: Record<string, Setup> = [
        "fill",
        "writes",
        "typing",
        "memory",
        "wake",
        "explain",
        "rows",
        "amid",
      ].some((phase) => PHASES.has(phase))
      ? Object.fromEntries(
        Object.entries(every).filter(([, o]) => MODES.has(o.mode)),
      )
      : {};
    const filled: Record<string, unknown> = {};
    for (const [object, o] of Object.entries(objects)) {
      filled[object] = await ensure(rt, object, o, scale);
    }
    out.filled = filled;

    if (PHASES.has("writes")) {
      // Rows per record write, on the filled objects.
      const writes: Record<string, unknown> = {};
      for (const object of Object.keys(objects)) {
        writes[object] = await call(rt, object, "writeCost", { n: 50 });
        console.log("write", object, JSON.stringify(writes[object]));
      }
      out.writes = writes;
    }

    if (PHASES.has("typing")) {
      // The plumbing alone: an empty request, through the Worker to an object.
      {
        const pid = rt.pid();
        const before = await ps(pid);
        const n = 300;
        for (let i = 0; i < n; i++) {
          await call(rt, name("plain", scale, "none"), "settle", {});
        }
        const after = await ps(pid);
        out.emptyRequestCpuMs = r1((after.cpuMs - before.cpuMs) / n);
        console.log("empty request CPU ms", out.emptyRequestCpuMs);
      }
    }

    if (PHASES.has("typing")) {
      // Typing: FTS5 per prefix setting and deadline, the baseline per place count.
      const typing: Record<string, unknown>[] = [];
      for (const places of PLACE_COUNTS) {
        for (const typists of TYPISTS) {
          const configs: {
            kind: "fts5" | "find";
            prefixes: string;
            deadlineMs: number | null;
          }[] = [
            { kind: "find", prefixes: "none", deadlineMs: null },
            ...Object.keys(PREFIXES).flatMap((prefixes) =>
              DEADLINES.map((deadlineMs) => ({
                kind: "fts5" as const,
                prefixes,
                deadlineMs,
              }))
            ),
          ];
          for (const c of configs) {
            const object = name("follow", scale, c.prefixes);
            const runs: Record<string, number>[] = [];
            const short: { rowsRead: number[]; ms: number[] } = {
              rowsRead: [],
              ms: [],
            };
            let state = "";
            for (let run = 0; run < RUNS; run++) {
              state = await quiet();
              const at = load();
              const pid = rt.pid();
              const before = await ps(pid);
              const seen: (Search | Baseline)[] = [];
              const wall: number[] = [];
              await Promise.all(
                Array.from({ length: typists }, async (_, t) => {
                  const r = prng(SEED * 7919 + run * 104729 + t * 31);
                  for (const query of Object.values(queries())) {
                    for (const typed of debounced(query, r)) {
                      const t0 = performance.now();
                      const got = c.kind === "find"
                        ? await call<Baseline>(rt, object, "baseline", {
                          roots: roots(places),
                          query: typed,
                          limit: LIMIT,
                          match: "words",
                        })
                        : await call<Search>(rt, object, "search", {
                          locators: locators(places, typed),
                          deadlineMs: c.deadlineMs,
                        });
                      wall.push(performance.now() - t0);
                      seen.push(got);
                      if (c.kind === "fts5" && typed.trim().length <= 2) {
                        short.rowsRead.push(got.rowsRead);
                        short.ms.push(got.ms);
                      }
                    }
                  }
                }),
              );
              const after = await ps(pid);
              const searches = seen as Search[];
              runs.push({
                requests: seen.length,
                rowsRead: mean(seen.map((s) => s.rowsRead)),
                rowsReadMax: Math.max(...seen.map((s) => s.rowsRead)),
                bytes: mean(seen.map((s) => s.bytes)),
                rows: mean(seen.map((s) => s.rows)),
                p50: quantile(seen.map((s) => s.ms), 0.5),
                p95: quantile(seen.map((s) => s.ms), 0.95),
                wallP50: quantile(wall, 0.5),
                wallP95: quantile(wall, 0.95),
                cpuMs: (after.cpuMs - before.cpuMs) / seen.length,
                rssMb: after.rssMb,
                partial: c.kind === "find"
                  ? 0
                  : searches.filter((s) => s.late > 0 && s.answered > 0).length,
                blank: c.kind === "find"
                  ? 0
                  : searches.filter((s) => s.answered === 0).length,
                other: c.kind === "find"
                  ? 0
                  : searches.reduce((a, s) => a + s.other, 0),
                load1: Number(at.split(" ")[0]),
              });
            }
            const pick = (k: string) => median(runs.map((x) => x[k]));
            const row = {
              scale,
              places,
              typists,
              kind: c.kind,
              prefixes: c.kind === "find" ? "-" : c.prefixes,
              deadlineMs: c.deadlineMs,
              requests: runs[0].requests,
              rowsRead: r1(pick("rowsRead")),
              rowsReadMax: pick("rowsReadMax"),
              bytes: Math.round(pick("bytes")),
              rows: r1(pick("rows")),
              p50: r1(pick("p50")),
              p95: r1(pick("p95")),
              wallP50: r1(pick("wallP50")),
              wallP95: r1(pick("wallP95")),
              cpuMs: r1(pick("cpuMs")),
              rssMb: r1(pick("rssMb")),
              partial: pick("partial"),
              blank: pick("blank"),
              other: pick("other"),
              shortRowsRead: short.rowsRead.length
                ? r1(mean(short.rowsRead))
                : null,
              shortP50: short.ms.length ? r1(median(short.ms)) : null,
              load: runs.map((x) => x.load1),
              machine: state,
            };
            typing.push(row);
            console.log(JSON.stringify(row));
          }
        }
      }
      out.typing = typing;
    }

    if (PHASES.has("memory")) {
      // Memory: a fresh process, one object woken, one typist's session of
      // one way of answering over the most places; the process's resident
      // size before and after.
      const memory: Record<string, unknown>[] = [];
      const most = Math.max(...PLACE_COUNTS);
      for (const kind of ["find", "fts5"] as const) {
        const object = name("follow", scale, "none");
        const rss: { idle: number; after: number }[] = [];
        for (let run = 0; run < RUNS; run++) {
          await quiet();
          await rt.restart();
          await call(rt, object, "info", {});
          const idle = (await ps(rt.pid())).rssMb;
          const r = prng(SEED * 7919 + run * 104729);
          for (const query of Object.values(queries())) {
            for (const typed of debounced(query, r)) {
              if (kind === "find") {
                await call(rt, object, "baseline", {
                  roots: roots(most),
                  query: typed,
                  limit: LIMIT,
                  match: "words",
                });
              } else {
                await call(rt, object, "search", {
                  locators: locators(most, typed),
                  deadlineMs: 2_000,
                });
              }
            }
          }
          rss.push({ idle, after: (await ps(rt.pid())).rssMb });
        }
        const row = {
          kind,
          places: most,
          idleRssMb: r1(median(rss.map((x) => x.idle))),
          afterRssMb: r1(median(rss.map((x) => x.after))),
          load: load(),
        };
        memory.push(row);
        console.log("memory", JSON.stringify(row));
      }
      out.memory = memory;
    }

    if (PHASES.has("wake")) {
      // Cold wake: restart the process over the same disk, then one search.
      const wake: Record<string, unknown>[] = [];
      for (const prefixes of Object.keys(PREFIXES)) {
        const object = name("follow", scale, prefixes);
        for (let run = 0; run < RUNS; run++) {
          const state = await quiet();
          const at = load();
          await rt.restart();
          const t0 = performance.now();
          const first = await call<Search>(rt, object, "search", {
            locators: locators(5, queries().name.slice(0, 3)),
            deadlineMs: 2_000,
          });
          const firstMs = performance.now() - t0;
          const info = await call<{ wake: Record<string, number> }>(
            rt,
            object,
            "info",
            {},
          );
          const { rssMb } = await ps(rt.pid());
          const row = {
            prefixes,
            processStartMs: r1(rt.startMs()),
            firstSearchMs: r1(firstMs),
            wakeToAnswerMs: r1(rt.startMs() + firstMs),
            buildMs: r1(info.wake.buildMs),
            buildRowsRead: info.wake.rowsRead,
            buildRowsWritten: info.wake.rowsWritten,
            firstSearchRowsRead: first.rowsRead,
            rssMb: r1(rssMb),
            load: at,
            machine: state,
          };
          wake.push(row);
          console.log("wake", JSON.stringify(row));
        }
      }
      out.wake = wake;
    }

    // Writes landing during searches: four typists over the most places,
    // and one note saved again every half second.
    if (PHASES.has("amid")) {
      const amid: Record<string, unknown>[] = [];
      const places = Math.max(...PLACE_COUNTS);
      const typists = 4;
      const note = `${placeRoot(0)}notes/n000000`;
      for (const mode of ["inline", "follow"]) {
        if (!MODES.has(mode)) continue;
        for (const prefixes of Object.keys(PREFIXES)) {
          const object = name(mode, scale, prefixes);
          for (const saving of [false, true]) {
            const runs: Record<string, number>[] = [];
            let state = "";
            for (let run = 0; run < RUNS; run++) {
              state = await quiet();
              const at = load();
              await call(rt, object, "totals", { reset: true });
              let stop = false;
              const seen: Search[] = [];
              const wall: number[] = [];
              const typing = Promise.all(
                Array.from({ length: typists }, async (_, t) => {
                  const r = prng(SEED * 7919 + run * 104729 + t * 31);
                  while (!stop) {
                    for (const query of Object.values(queries())) {
                      for (const typed of debounced(query, r)) {
                        if (stop) return;
                        const t0 = performance.now();
                        const got = await call<Search>(rt, object, "search", {
                          locators: locators(places, typed),
                          deadlineMs: 2_000,
                        });
                        wall.push(performance.now() - t0);
                        seen.push(got);
                      }
                    }
                  }
                }),
              );
              const saves: Saved[] = [];
              const began = performance.now();
              for (let k = 0; k < SAVES; k++) {
                const due = began + k * SAVE_EVERY_MS;
                const wait = due - performance.now();
                if (wait > 0) await new Promise((r) => setTimeout(r, wait));
                if (!saving) continue;
                // A word no other record holds, so only this save's text
                // is found by it.
                const token = `tok${scale}x${run}x${k}x${
                  crypto.randomUUID().slice(0, 6)
                }`;
                saves.push(
                  await call<Saved>(rt, object, "saveAndFind", {
                    uri: note,
                    value: {
                      title: `draft ${k}`,
                      body: `edited again ${token} and again`,
                      updated: "2026-01-01",
                    },
                    locator: `${
                      placeRoot(0)
                    }{kind}/{id}?search=${token}&limit=1`,
                    deadlineMs: 2_000,
                    giveUpMs: 10_000,
                  }),
                );
              }
              const lasted = performance.now() - began;
              stop = true;
              await typing;
              // Past the last save's being handed on, so its rows count.
              await call(rt, object, "settle", {});
              const total = await call<
                { rowsRead: number; rowsWritten: number }
              >(rt, object, "totals", { reset: true });
              const own = (s: Search) =>
                (s.cost?.rowsRead ?? 0) + (s.cost?.recordsRead ?? 0);
              const searched = seen.reduce((a, s) => a + own(s), 0);
              const looked = saves.reduce((a, s) => a + s.looksRowsRead, 0);
              runs.push({
                searches: seen.length,
                perSecond: seen.length / (lasted / 1000),
                rowsReadPerSearch: mean(seen.map(own)),
                p50: quantile(seen.map((s) => s.ms), 0.5),
                p95: quantile(seen.map((s) => s.ms), 0.95),
                wallP50: quantile(wall, 0.5),
                wallP95: quantile(wall, 0.95),
                late: seen.filter((s) => s.late > 0).length,
                refused: seen.reduce(
                  (a, s) => a + (s.cost?.statementsRefused ?? 0),
                  0,
                ),
                saves: saves.length,
                rowsWrittenPerSave: saves.length
                  ? total.rowsWritten / saves.length
                  : 0,
                rowsReadPerSave: saves.length
                  ? (total.rowsRead - searched - looked) / saves.length
                  : 0,
                saveP50: quantile(saves.map((s) => s.saveMs), 0.5),
                saveP95: quantile(saves.map((s) => s.saveMs), 0.95),
                findableP50: quantile(saves.map((s) => s.findableMs), 0.5),
                findableP95: quantile(saves.map((s) => s.findableMs), 0.95),
                findableMax: Math.max(0, ...saves.map((s) => s.findableMs)),
                looks: saves.length ? mean(saves.map((s) => s.looks)) : 0,
                load1: Number(at.split(" ")[0]),
              });
            }
            const pick = (k: string) => median(runs.map((x) => x[k]));
            const row = {
              scale,
              mode,
              prefixes,
              places,
              typists,
              saving,
              searches: pick("searches"),
              perSecond: r1(pick("perSecond")),
              rowsReadPerSearch: r1(pick("rowsReadPerSearch")),
              p50: r1(pick("p50")),
              p95: r1(pick("p95")),
              wallP50: r1(pick("wallP50")),
              wallP95: r1(pick("wallP95")),
              late: pick("late"),
              refused: pick("refused"),
              saves: pick("saves"),
              rowsWrittenPerSave: r1(pick("rowsWrittenPerSave")),
              rowsReadPerSave: r1(pick("rowsReadPerSave")),
              saveP50: r1(pick("saveP50")),
              saveP95: r1(pick("saveP95")),
              findableP50: r1(pick("findableP50")),
              findableP95: r1(pick("findableP95")),
              findableMax: r1(pick("findableMax")),
              looks: r1(pick("looks")),
              load: runs.map((x) => x.load1),
              machine: state,
            };
            amid.push(row);
            console.log("amid", JSON.stringify(row));
          }
        }
      }
      out.amid = amid;
    }

    // Rows per keystroke, by how many letters are typed: one search per
    // role at 1, 2 and 4 letters, over each count of places.
    if (PHASES.has("rows")) {
      const rows: Record<string, unknown>[] = [];
      for (const prefixes of Object.keys(PREFIXES)) {
        for (const places of PLACE_COUNTS) {
          for (const letters of [1, 2, 4]) {
            const roles: Record<string, unknown>[] = [];
            for (const [role, query] of Object.entries(queries())) {
              const typed = query.slice(0, letters);
              const got = await call<Search>(
                rt,
                name("inline", scale, prefixes),
                "search",
                { locators: locators(places, typed), deadlineMs: 2_000 },
              );
              if (got.late + got.other > 0) {
                throw new Error(`${typed} over ${places} places was refused`);
              }
              roles.push({
                role,
                typed,
                rowsRead: got.rowsRead,
                rows: got.rows,
                statements: got.statements,
              });
            }
            const read = roles.map((r) => r.rowsRead as number);
            const row = {
              scale,
              prefixes,
              places,
              letters,
              rowsRead: r1(mean(read)),
              rowsReadMax: Math.max(...read),
              rowsReadPerPlace: r1(mean(read) / places),
              rows: r1(mean(roles.map((r) => r.rows as number))),
              statements: r1(mean(roles.map((r) => r.statements as number))),
              roles,
            };
            rows.push(row);
            console.log("rows", JSON.stringify({ ...row, roles: undefined }));
          }
        }
      }
      out.rows = rows;
    }

    // Where a search's rows go, by statement, for each role at its first
    // letter, two letters and in full, over the most places.
    if (PHASES.has("explain")) {
      const explain: Record<string, unknown>[] = [];
      const most = Math.max(...PLACE_COUNTS);
      for (const prefixes of Object.keys(PREFIXES)) {
        for (const [role, query] of Object.entries(queries())) {
          for (const typed of [query.slice(0, 1), query.slice(0, 2), query]) {
            const got = await call<{ rows: number; by: unknown }>(
              rt,
              name("follow", scale, prefixes),
              "explain",
              { locators: locators(most, typed) },
            );
            const row = { prefixes, role, typed, places: most, ...got };
            explain.push(row);
            console.log("explain", JSON.stringify(row));
          }
        }
      }
      out.explain = explain;

      // A journal at its retention: each write also deletes the entry it
      // pushes out.
      const object = name("follow-retain", scale, "none");
      await call(rt, object, "open", {
        mode: "follow",
        root: ROOT,
        text: "json",
        time: null,
        scope: WHOLE,
        prefixes: [],
        retain: 100,
        poll: 60_000,
      });
      await call(rt, object, "load", { from: 0, to: 1, scale, seed: SEED });
      out.writesAtRetention = await call(rt, object, "writeCost", { n: 50 });
      console.log("write at retention", JSON.stringify(out.writesAtRetention));
    }

    // Rows only, from here on: nothing below is timed.

    if (PHASES.has("orders")) {
      // Indexes that keep times. The scope is the places searches start
      // at; one more object has one entry above every place.
      const timed = (prefixes: number[], scope: string[]): Setup => ({
        mode: "follow",
        prefixes,
        text: "prose",
        time: "dated",
        scope,
      });
      const keeping: Record<string, Setup> = {
        [name("timed", scale, "none")]: timed([], BY_PLACE),
        [name("timed", scale, "1,2,3")]: timed([1, 2, 3], BY_PLACE),
        [name("timed-whole", scale, "none")]: timed([], WHOLE),
      };
      const kept: Record<string, unknown> = {};
      for (const [object, o] of Object.entries(keeping)) {
        kept[object] = await ensure(rt, object, o, scale);
      }
      // The same index with no time kept, for what the time adds.
      kept[name("untimed", scale, "none")] = await ensure(
        rt,
        name("untimed", scale, "none"),
        {
          mode: "follow",
          prefixes: [],
          text: "prose",
          time: null,
          scope: BY_PLACE,
        },
        scale,
      );

      // One keystroke per order: a name, a word most records hold and a
      // rarer one, at their first 1, 2 and 4 letters.
      const roles = Object.entries(queries()).filter(([role]) =>
        role !== "two"
      );
      const keystrokes: Record<string, unknown>[] = [];
      for (const object of Object.keys(keeping)) {
        for (const places of PLACE_COUNTS) {
          for (const letters of [1, 2, 4]) {
            const by: Record<string, Search[]> = {};
            for (const order of ["uri", "relevance", "recent"]) {
              by[order] = [];
              for (const [, query] of roles) {
                by[order].push(
                  await call<Search>(rt, object, "search", {
                    locators: locators(places, query.slice(0, letters), order),
                    deadlineMs: 10_000,
                  }),
                );
              }
            }
            // Every order answers the same rows, in its own order.
            roles.forEach(([role, query], k) => {
              const rows = Object.values(by).map((got) => got[k].rows);
              const refused = Object.values(by).some((got) =>
                got[k].late + got[k].other > 0
              );
              if (refused || new Set(rows).size !== 1) {
                throw new Error(
                  `${object}: ${role} ${
                    query.slice(0, letters)
                  } at ${places} places answered ${rows} rows by order`,
                );
              }
            });
            const row = {
              object,
              scale,
              places,
              letters,
              typed: roles.map(([, query]) => query.slice(0, letters)),
              rows: by.uri.map((s) => s.rows),
              ...Object.fromEntries(
                Object.entries(by).map(([order, got]) => [order, {
                  rowsRead: Math.round(mean(got.map((s) => s.rowsRead))),
                  each: got.map((s) => s.rowsRead),
                  statements: Math.round(mean(got.map((s) => s.statements))),
                }]),
              ),
            };
            keystrokes.push(row);
            console.log("orders", JSON.stringify(row));
          }
        }
      }

      // Where one read's rows go, per order, over the most places.
      const most = Math.max(...PLACE_COUNTS);
      const spent: Record<string, unknown>[] = [];
      for (const [role, query] of roles) {
        for (const letters of [1, 2, 4]) {
          for (const order of ["uri", "relevance", "recent"]) {
            const got = await call<{ rows: number; by: unknown }>(
              rt,
              name("timed", scale, "none"),
              "explain",
              { locators: locators(most, query.slice(0, letters), order) },
            );
            const row = {
              role,
              typed: query.slice(0, letters),
              order,
              places: most,
              ...got,
            };
            spent.push(row);
            console.log("orders explain", JSON.stringify(row));
          }
        }
      }

      // For a pending decision: the latest records under a path, no search
      // word. Not answered by the package; counted over its time index.
      const latest: Record<string, unknown>[] = [];
      for (
        const [what, object, under] of [
          ["a place, a scope entry", name("timed", scale, "none"), roots(1)],
          [
            `${most} places, each a scope entry`,
            name("timed", scale, "none"),
            roots(most),
          ],
          [
            "a folder inside a place (notes)",
            name("timed", scale, "none"),
            [`${placeRoot(0)}notes/`],
          ],
          [
            "a folder with no time (contacts)",
            name("timed", scale, "none"),
            [`${placeRoot(0)}contacts/`],
          ],
          [
            "a place, under one entry for every place",
            name("timed-whole", scale, "none"),
            roots(1),
          ],
        ] as const
      ) {
        const got = await call<Record<string, unknown>>(rt, object, "latest", {
          roots: under,
          limit: LIMIT,
        });
        const find = await call<Baseline>(rt, object, "baseline", {
          roots: under,
          query: "a",
          limit: LIMIT,
          match: "words",
        });
        const row = {
          what,
          object,
          limit: LIMIT,
          answered: got.answered,
          indexRowsRead: got.indexRowsRead,
          recordRowsRead: got.recordRowsRead,
          rowsRead: got.rowsRead,
          findRowsRead: find.rowsRead,
          first: got.first,
        };
        latest.push(row);
        console.log("latest", JSON.stringify(row));
      }
      out.orders = { filled: kept, keystrokes, explain: spent, latest };
    }

    if (PHASES.has("timed-writes")) {
      // Rows per record write, with the time kept and without. A place of
      // the fixture, then 50 records written one `receive` each: new,
      // rewritten (words and time), the time alone, the words alone,
      // deleted. The same text either way: the time is not a word.
      const writes: Record<string, unknown> = {};
      for (const mode of ["inline", "follow"]) {
        for (const time of [null, "dated"]) {
          const object = `${mode}-${time ?? "untimed"}-s${scale}-writes`;
          await call(rt, object, "open", {
            mode,
            root: ROOT,
            text: "prose",
            time,
            scope: BY_PLACE,
            prefixes: [],
            retain: 100_000,
            poll: 60_000,
          });
          const loaded = await call<{ records: number; rowsWritten: number }>(
            rt,
            object,
            "load",
            { from: 0, to: 1, scale, seed: SEED },
          );
          writes[object] = {
            mode,
            time,
            loaded: r1(loaded.rowsWritten / loaded.records),
            ...await call<Record<string, unknown>>(rt, object, "writeCost", {
              n: 50,
              timed: true,
            }),
          };
          console.log("timed write", object, JSON.stringify(writes[object]));
        }
      }
      out.timedWrites = writes;
    }

    if (PHASES.has("ids")) {
      // A token that is each record's alone, in its text: what it costs
      // the index. The same records and journal with and without it, so
      // the difference is the index's; a journal with no index beside
      // them, for the index's own size.
      const bare = await ensure(
        rt,
        name("journal", scale, "none"),
        {
          mode: "journal",
          prefixes: [],
          text: "json",
          time: null,
          scope: WHOLE,
        },
        scale,
      );
      // Three records to look for, in the first, a middle and the last
      // place.
      const sought = [0, 7, PLACES - 1].map((p, k) =>
        placeRecords(p, scale, SEED)[k * 97].uri
      );
      const ids: Record<string, unknown>[] = [];
      for (const prefixes of Object.keys(PREFIXES)) {
        for (const text of ["prose", "prose-id"]) {
          const object = name(
            text === "prose" ? "noid" : "id",
            scale,
            prefixes,
          );
          const got = await ensure(rt, object, {
            mode: "follow",
            prefixes: PREFIXES[prefixes],
            text,
            time: null,
            scope: WHOLE,
          }, scale);
          const records = got.records as number;
          const write = await call<{ create: { rowsWritten: number } }>(
            rt,
            object,
            "writeCost",
            { n: 50 },
          );
          // A search for the whole token, under the record's place and
          // under every place.
          const found: Record<string, number[]> = { one: [], all: [] };
          const answered: number[] = [];
          for (const uri of sought) {
            const token = idToken(uri);
            const place = Number(/\/p(\d+)\//.exec(uri)![1]);
            const one = await call<Search>(rt, object, "search", {
              locators: [locators(place + 1, token)[place]],
              deadlineMs: 10_000,
            });
            const all = await call<Search>(rt, object, "search", {
              locators: locators(PLACES, token),
              deadlineMs: 10_000,
            });
            if (
              one.rows !== (text === "prose" ? 0 : 1) || all.rows !== one.rows
            ) {
              throw new Error(
                `${object}: ${token} answered ${one.rows} and ${all.rows} rows`,
              );
            }
            found.one.push(one.rowsRead);
            found.all.push(all.rowsRead);
            answered.push(one.rows);
          }
          const row = {
            object,
            scale,
            prefixes,
            token: text === "prose-id",
            records,
            indexBytesPerRecord: Math.round(
              ((got.databaseSize as number) - (bare.databaseSize as number)) /
                records,
            ),
            ftsBytesPerRecord: Math.round((got.ftsBytes as number) / records),
            wordsBytesPerRecord: Math.round(
              (got.wordsBytes as number) / records,
            ),
            databaseSize: got.databaseSize,
            vocabulary: got.vocabulary,
            rowsWrittenPerRecordFill: got.rowsWrittenPerRecord,
            rowsWrittenPerNewRecord: write.create.rowsWritten,
            answered,
            rowsReadOnePlace: found.one,
            rowsReadEveryPlace: found.all,
          };
          ids.push(row);
          console.log("ids", JSON.stringify(row));
        }
      }
      out.ids = ids;
    }
  }
} finally {
  await rt.stop();
}

report.finished = new Date().toISOString();
if (JSON_OUT) {
  await Deno.writeTextFile(JSON_OUT, JSON.stringify(report, null, 2));
}
