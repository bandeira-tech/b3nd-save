/**
 * Tables for RESULTS.md: the median over runs of each figure, with the
 * range in brackets where runs were repeated.
 *
 *     deno run -A report.ts [results-dir]
 */

const DIR = Deno.args[0] ?? new URL("./results/", import.meta.url).pathname;
type R = Record<string, unknown>;

const runs: R[] = [];
for await (const f of Deno.readDir(DIR)) {
  if (!f.name.endsWith(".json") || f.name.startsWith("ceiling")) continue;
  if (/-(dev|smoke)/.test(f.name)) continue;
  runs.push({
    ...JSON.parse(await Deno.readTextFile(`${DIR}/${f.name}`)),
    file: f.name,
  });
}

const get = (r: unknown, path: string): number | null => {
  let v: unknown = r;
  for (const k of path.split(".")) {
    if (v === null || typeof v !== "object") return null;
    v = (v as R)[k];
  }
  return typeof v === "number" && Number.isFinite(v) ? v : null;
};
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0
    ? null
    : s.length % 2
    ? s[(s.length - 1) / 2]
    : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const fmt = (x: number | null) =>
  x === null
    ? "–"
    : Math.abs(x) >= 100
    ? Math.round(x).toLocaleString("en-US")
    : Math.abs(x) >= 10
    ? x.toFixed(0)
    : Math.abs(x) >= 1
    ? x.toFixed(1)
    : x.toFixed(2);
const of = (rs: R[], path: string) =>
  rs.map((r) => get(r, path)).filter((x): x is number => x !== null);
const med = (rs: R[], path: string) => fmt(median(of(rs, path)));
const rng = (rs: R[], path: string) => {
  const xs = of(rs, path);
  if (xs.length === 0) return "–";
  const m = fmt(median(xs));
  return xs.length < 2
    ? m
    : `${m} (${fmt(Math.min(...xs))}–${fmt(Math.max(...xs))})`;
};
const pair = (rs: R[], a: string, b: string) => `${med(rs, a)} / ${med(rs, b)}`;

const LAYOUTS = ["a", "b4", "b16", "b64", "c"];
const COUNTS = [100, 1000, 5000];
const groups = new Map<string, R[]>();
for (const r of runs) {
  const k = `${r.orgs}-${r.layout}-${
    typeof r.move === "object" ? "move" : "plain"
  }`;
  groups.set(k, [...(groups.get(k) ?? []), r]);
}
const group = (n: number, l: string, move = false) =>
  groups.get(`${n}-${l}-${move ? "move" : "plain"}`) ?? [];

const table = (head: string[], rows: string[][]) =>
  [
    `| ${head.join(" | ")} |`,
    `| ${head.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${r.join(" | ")} |`),
  ].join("\n");

const out: string[] = [];
const load = (rs: R[]) => {
  const xs = rs.flatMap((r) =>
    ((r.marks as { uptime: string }[]) ?? []).map((m) =>
      Number(/load averages?: ([\d.]+)/.exec(m.uptime)?.[1])
    )
  ).filter((x) => Number.isFinite(x));
  return xs.length
    ? `${fmt(median(xs))} (${fmt(Math.min(...xs))}–${fmt(Math.max(...xs))})`
    : "–";
};

for (const n of COUNTS) {
  const present = LAYOUTS.filter((l) => group(n, l).length > 0);
  if (present.length === 0) continue;
  out.push(`\n#### ${n.toLocaleString("en-US")} orgs\n`);
  out.push(table(
    ["layout", "runs", "nodes", "hosts", "load (1 min)", "records"],
    present.map((l) => {
      const rs = group(n, l);
      return [
        l,
        String(rs.length),
        med(rs, "nodes"),
        med(rs, "hosts"),
        load(rs),
        med(rs, "records"),
      ];
    }),
  ));
  out.push(
    "\nResources, every node open and idle (memory: physical footprint):\n",
  );
  out.push(table(
    [
      "layout",
      "memory MB",
      "MB per node, less hosts",
      "open files",
      "files per node",
      "idle CPU, cores",
      "idle CPU ms per node per s",
      "journal tails/s",
      "disk open MB",
      "disk at rest MB",
      "tiny node at rest KB",
      "bytes per record at rest",
    ],
    present.map((l) => {
      const rs = group(n, l);
      return [
        l,
        rng(rs, "idle.rssMb"),
        med(rs, "idle.rssMbPerNodeLessHosts"),
        med(rs, "idle.fds"),
        med(rs, "idle.fdsPerNodeLessHosts"),
        rng(rs, "idle.cpuCoresBusy"),
        med(rs, "idle.cpuMsPerNodePerS"),
        med(rs, "idle.tailsPerS"),
        med(rs, "disk.open.totalMb"),
        med(rs, "disk.rest.totalMb"),
        med(rs, "disk.rest.tinyNodeKb.p50"),
        med(rs, "disk.rest.bytesPerRecord"),
      ];
    }),
  ));
  out.push("\nLatency and throughput (ms, p50 / p95; median over runs):\n");
  out.push(table(
    [
      "layout",
      "cold wake, first search",
      "warm search, all tiers",
      "warm, large org",
      "warm, tiny org",
      "new org → findable",
      "writes/s through the rig (16 writers × 10)",
      "write batch p95",
      "writes/s direct to the node",
      "seed indexed/s",
      "evict all ms",
    ],
    present.map((l) => {
      const rs = group(n, l);
      return [
        l,
        pair(rs, "cold.firstSearch.p50", "cold.firstSearch.p95"),
        pair(rs, "warm.all.p50", "warm.all.p95"),
        pair(rs, "warm.byTier.large.p50", "warm.byTier.large.p95"),
        pair(rs, "warm.byTier.tiny.p50", "warm.byTier.tiny.p95"),
        pair(rs, "newOrg.findableMs.p50", "newOrg.findableMs.p95"),
        rng(rs, "writes.perS"),
        med(rs, "writes.batchMs.p95"),
        rng(rs, "writesDirect.perS"),
        rng(rs, "seed.indexedPerS"),
        med(rs, "evictAllMs"),
      ];
    }),
  ));
  if (present.includes("a")) {
    const rs = group(n, "a");
    out.push(
      "\nCold wake by tier, layout a (first search after the node was closed, p50 / p95 ms):\n",
    );
    out.push(table(
      ["large", "medium", "small", "tiny"],
      [["large", "medium", "small", "tiny"].map((t) =>
        pair(rs, `cold.byTier.${t}.p50`, `cold.byTier.${t}.p95`)
      )],
    ));
  }
  out.push(
    "\nThe hot org: one large org writing 4 × 50-record batches back to back. Neighbours' searches and freshness (write → found), p50 / p95 ms, before → during:\n",
  );
  const hotRows: string[][] = [];
  for (const l of present) {
    const rs = group(n, l);
    for (const g of ["sameNode", "sameHost", "otherHost"]) {
      if (of(rs, `hot.baseline.searches.${g}.p50`).length === 0) continue;
      hotRows.push([
        l,
        g,
        `${
          pair(
            rs,
            `hot.baseline.searches.${g}.p50`,
            `hot.baseline.searches.${g}.p95`,
          )
        } → ${
          pair(
            rs,
            `hot.during.searches.${g}.p50`,
            `hot.during.searches.${g}.p95`,
          )
        }`,
        `${
          pair(
            rs,
            `hot.baseline.freshness.${g}.p50`,
            `hot.baseline.freshness.${g}.p95`,
          )
        } → ${
          pair(
            rs,
            `hot.during.freshness.${g}.p50`,
            `hot.during.freshness.${g}.p95`,
          )
        }`,
        med(rs, "hot.during.hotPerS"),
        med(rs, "hot.orgsOnNode"),
      ]);
    }
  }
  out.push(table(
    [
      "layout",
      "neighbours",
      "search",
      "freshness",
      "hot org writes/s",
      "orgs on the hot node",
    ],
    hotRows,
  ));
}

// ── fan-out ─────────────────────────────────────────────────────────

out.push("\n### Fan-out across orgs\n");
out.push(
  "One search word to `size` orgs at once through a rig with `readFailure`; complete / partial / blank summed over runs, then p50 / p95 ms (median over runs). `rig only`: the same read against in-memory nodes, the rig's own cost.\n",
);
for (const n of COUNTS) {
  const present = LAYOUTS.filter((l) => group(n, l).length > 0);
  if (present.length === 0) continue;
  const rows: string[][] = [];
  for (const l of present) {
    const rs = group(n, l);
    const cells = new Set<string>();
    for (const r of rs) {
      for (const label of ["warm", "cold"]) {
        const c = ((r.fanout as R | undefined)?.[label] as R | undefined)
          ?.cells as R | undefined;
        for (const k of Object.keys(c ?? {})) cells.add(`${label}|${k}`);
      }
    }
    const order = (k: string) => {
      const [label, cell] = k.split("|");
      const [variant, rest] = cell.includes(":")
        ? cell.split(":")
        : ["node", cell];
      const [size, d] = rest.split("@");
      return [
        label === "warm" ? 0 : 1,
        variant === "node" ? 0 : 1,
        Number(size),
        d === "none" ? 1e9 : Number(d),
      ];
    };
    const sorted = [...cells].sort((x, y) => {
      const a = order(x);
      const b = order(y);
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
      return 0;
    });
    for (const key of sorted) {
      const [label, cell] = key.split("|");
      const base = `fanout.${label}.cells.${cell}`;
      const sum = (f: string) =>
        of(
          rs.map((r) =>
            ((((r.fanout as R)?.[label] as R)?.cells as R)?.[cell] ?? {}) as R
          ),
          f,
        )
          .reduce((a, b) => a + b, 0);
      const [variant, rest] = cell.includes(":")
        ? cell.split(":")
        : ["node", cell];
      const [size, d] = rest.split("@");
      rows.push([
        l,
        label,
        variant,
        size,
        d,
        `${sum("complete")} / ${sum("partial")} / ${sum("blank")}`,
        pair(rs, `${base}.answeredShare.p50`, `${base}.answeredShare.p95`),
        pair(rs, `${base}.ms.p50`, `${base}.ms.p95`),
        label === "warm" && variant === "node" && d === "none"
          ? med(rs, `fanout.warm.rigOnlyMs.${size}`)
          : "",
      ]);
    }
  }
  out.push(`\n#### ${n.toLocaleString("en-US")} orgs\n`);
  out.push(table(
    [
      "layout",
      "nodes were",
      "via",
      "orgs asked",
      "deadline ms",
      "complete / partial / blank",
      "share answered p50 / p95",
      "ms p50 / p95",
      "rig only ms",
    ],
    rows,
  ));
}

// ── moves ───────────────────────────────────────────────────────────

const moveRuns = runs.filter((r) =>
  typeof r.move === "object" && r.move !== null
);
if (moveRuns.length) {
  out.push("\n### Promote: an org that grew, from a shared node to its own\n");
  const byKey = new Map<string, R[]>();
  for (const r of moveRuns) {
    const k = `${r.orgs}-${r.layout}`;
    byKey.set(k, [...(byKey.get(k) ?? []), r]);
  }
  const rows: string[][] = [];
  for (const [k, rs] of byKey) {
    const sum = (p: string) => of(rs, p).reduce((a, b) => a + b, 0);
    rows.push([
      k,
      String(rs.length),
      med(rs, "move.outputsMoved"),
      rng(rs, "move.copyMs"),
      med(rs, "move.outputsPerS"),
      rng(rs, "move.startToFindableMs"),
      med(rs, "move.inStepAfterCopyMs"),
      rng(rs, "move.moveMs"),
      String(sum("move.writes.during")),
      `${sum("move.lost.missing")} / ${sum("move.lost.wrong")} / ${
        sum("move.lost.extra")
      }`,
      String(sum("move.leftOnOld")),
      String(sum("move.findableProbe.misses")),
    ]);
  }
  out.push(table(
    [
      "orgs-layout",
      "runs",
      "outputs moved",
      "copy ms",
      "outputs/s",
      "start → findable ms",
      "copy end → in step ms",
      "whole move ms",
      "writes during (all runs)",
      "lost: missing / wrong / extra",
      "left on old",
      "findable misses",
    ],
    rows,
  ));
}

console.log(out.join("\n"));
