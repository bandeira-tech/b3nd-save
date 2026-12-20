/**
 * Medians over repeated runs, as markdown:
 *
 *     deno run -A driver/medians.ts results/round4/<run>.json …
 *
 * For `--suite=reshard` runs: each move's timings, rates, correctness
 * and latency before, during and after. For other runs: each
 * architecture's steady numbers.
 */

// deno-lint-ignore no-explicit-any
type Any = any;
const runs: Any[] = await Promise.all(
  Deno.args.map(async (f) => JSON.parse(await Deno.readTextFile(f))),
);
const med = (xs: (number | null | undefined)[]) => {
  const s = xs.filter((x): x is number => typeof x === "number").sort((a, b) =>
    a - b
  );
  if (s.length === 0) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const q = (xs: number[], p: number) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
const f = (x: number | null, digits = 0) =>
  x === null
    ? "–"
    : x < 10 && digits === 0
    ? x.toFixed(1)
    : x.toLocaleString("en-US", { maximumFractionDigits: digits });
const range = (xs: (number | null)[]) => {
  const s = xs.filter((x): x is number => x !== null);
  return s.length
    ? `${f(med(s))} (${f(Math.min(...s))}–${f(Math.max(...s))})`
    : "–";
};
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const row = (cells: string[]) => console.log(`| ${cells.join(" | ")} |`);
const head = (cells: string[]) => {
  row(cells);
  row(cells.map(() => "---"));
};

console.log(
  `${runs.length} runs: ${runs.map((r) => `\`${r.run}\``).join(", ")}.`,
);
console.log(
  `Load (1-minute, median of each run's samples): ${
    runs.map((r) => f(r.load?.load1?.median ?? null, 1)).join(", ")
  }; max ${runs.map((r) => f(r.load?.load1?.max ?? null, 1)).join(", ")}.\n`,
);

const moves = new Map<string, Any[]>();
for (const r of runs) {
  for (const m of r.reshard ?? []) {
    const k = `${m.name} (${m.mode})`;
    if (!moves.has(k)) moves.set(k, []);
    moves.get(k)!.push({ ...m, run: r });
  }
}

if (moves.size > 0) {
  console.log("Each move, median (min–max) over runs:\n");
  head([
    "move",
    "outputs copied",
    "copy s",
    "outputs/s",
    "move start → findable on the new node s",
    "copy end → index in step ms",
    "total s",
    "retire s",
    "rows sent again after read-back",
    "op.settled p50 / p95 ms (timed only)",
    "writes during (in scope)",
    "lost",
    "left on old node",
  ]);
  for (const [k, ms] of moves) {
    const lost = (xs: Any[]) =>
      sum(xs.map((x) => x.missing + x.stale + x.extra + x.missingLeaves));
    row([
      k,
      range(ms.map((m) => m.copy.outputs)),
      range(ms.map((m) => m.ms.copy / 1000)),
      range(ms.map((m) => m.copy.outputsPerS)),
      range(ms.map((m) => m.ms.moveStartToFindable / 1000)),
      range(ms.map((m) => m.ms.copyEndToInStep)),
      range(ms.map((m) => m.ms.total / 1000)),
      range(ms.map((m) => m.ms.retire / 1000)),
      String(sum(ms.map((m) => m.copy.resent ?? 0))),
      `${f(med(ms.map((m) => m.copy.settledP50)))} / ${
        f(med(ms.map((m) => m.copy.settledP95)))
      }`,
      `${sum(ms.map((m) => m.writesDuring))} (${
        sum(ms.map((m) => m.writesDuringInScope))
      })`,
      `${sum(ms.map((m) => lost(m.storeAfterMove)))} after, ${
        sum(ms.map((m) => lost(m.storeAtEnd)))
      } at end`,
      `${sum(ms.map((m) => m.residualOnOld))} / ${
        sum(ms.map((m) => m.residualAtEnd))
      }`,
    ]);
  }

  console.log(
    "\nLive checker, every run summed (searches through the rig, moved scope, against the truth):\n",
  );
  head([
    "move",
    "phase",
    "checks",
    "targets exact",
    "rows missing",
    "rows extra",
    "duplicated",
    "reads failed",
  ]);
  for (const [k, ms] of moves) {
    for (const ph of ["before", "during", "after"]) {
      const t = ms.map((m) => m.checker[ph]);
      row([
        k,
        ph,
        String(sum(t.map((x) => x.checks))),
        `${sum(t.map((x) => x.exact))} / ${sum(t.map((x) => x.targets))}`,
        String(sum(t.map((x) => x.missing))),
        String(sum(t.map((x) => x.extra))),
        String(sum(t.map((x) => x.duplicated))),
        String(sum(t.map((x) => x.failed))),
      ]);
    }
  }

  console.log(
    "\nLatency per phase, e2e p50 / p95 ms and node p95 ms (median over runs of each run's percentile; keystrokes summed):\n",
  );
  head(["move", "architecture", "before", "during", "after", "keystrokes"]);
  for (const [k, ms] of moves) {
    for (const arch of [ms[0].arch, "A2"]) {
      const cells: string[] = [];
      const counts: number[] = [];
      for (const ph of ["before", "during", "after"]) {
        const per = ms.map((m) => {
          const at = m.at;
          const [from, to] = ph === "before"
            ? [at.checkFrom, at.start]
            : ph === "during"
            ? [at.start, at.retired]
            : [at.settled ?? at.retired, at.checkTo];
          const xs = (m.run.settles as Any[]).filter((s) =>
            s.arch === arch && s.t >= from && s.t < to && s.ok
          );
          return {
            n: xs.length,
            p50: q(xs.map((s) => s.e2e), 0.5),
            p95: q(xs.map((s) => s.e2e), 0.95),
            node: q(
              xs.map((s) => s.node).filter((x: number | null) => x !== null),
              0.95,
            ),
          };
        });
        counts.push(sum(per.map((x) => x.n)));
        cells.push(
          `${f(med(per.map((x) => x.p50)))} / ${
            f(med(per.map((x) => x.p95)))
          }; ${f(med(per.map((x) => x.node)))}`,
        );
      }
      row([k, arch, ...cells, counts.join(" / ")]);
    }
  }
} else {
  console.log("Steady state, median over runs (min–max):\n");
  head([
    "",
    "e2e p50 ms",
    "e2e p95 ms",
    "node p95 ms",
    "heavy e2e p95 ms",
    "received mean",
    "received p95",
    "row bytes",
  ]);
  const mb = (x: number | null) =>
    x === null
      ? "–"
      : x >= 1e6
      ? `${(x / 1e6).toFixed(2)} MB`
      : `${(x / 1e3).toFixed(1)} KB`;
  for (const a of Object.keys(runs[0].steady)) {
    const s = runs.map((r) => r.steady[a]);
    row([
      a,
      range(s.map((x) => x.e2eP50)),
      range(s.map((x) => x.e2eP95)),
      range(s.map((x) => x.nodeP95)),
      range(runs.map((r) => r.byKind[a].heavy.e2eP95)),
      mb(med(s.map((x) => x.downBytes))),
      mb(med(s.map((x) => x.downP95))),
      mb(med(s.map((x) => x.rawBytes))),
    ]);
  }
}
