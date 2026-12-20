/**
 * Markdown tables from a run's results file:
 *
 *     deno run -A driver/report.ts results/<run>.json
 */

// deno-lint-ignore no-explicit-any
type Any = any;
const d: Any = JSON.parse(await Deno.readTextFile(Deno.args[0]));
const ms = (x: number | null | undefined) =>
  x === null || x === undefined
    ? "–"
    : x < 10
    ? x.toFixed(1)
    : Math.round(x).toLocaleString("en-US");
const n = (x: number | null | undefined, digits = 0) =>
  x === null || x === undefined ? "–" : x.toLocaleString("en-US", {
    maximumFractionDigits: digits,
    minimumFractionDigits: digits,
  });
const bytes = (x: number | null | undefined) =>
  x === null || x === undefined
    ? "–"
    : x >= 1e6
    ? `${(x / 1e6).toFixed(1)} MB`
    : x >= 1e3
    ? `${(x / 1e3).toFixed(1)} KB`
    : `${Math.round(x)} B`;
const archs = Object.keys(d.steady);
const row = (cells: string[]) => console.log(`| ${cells.join(" | ")} |`);
const head = (cells: string[]) => {
  row(cells);
  row(cells.map(() => "---"));
};

console.log(
  `Run \`${d.run}\`: ${n(d.world.records)} records (${
    n(d.world.outputs)
  } outputs with their leaves) in ${d.world.orgs} orgs, ${d.world.people} people; ${d.knobs.duration} s live; ${d.keystrokes.typed} keystrokes typed, ${d.keystrokes.settled} settled. Typists: ${
    d.world.typists.join(", ")
  }.\n`,
);

console.log("Per settled keystroke, outside failure and fifth-app windows:\n");
head([
  "",
  "settled",
  "e2e p50 ms",
  "e2e p95 ms",
  "node p50 ms",
  "node p95 ms",
  "> 50 ms node",
  "> 150 ms e2e",
  "requests",
  "node requests in the rig",
  "targets",
  "rows on the wire",
  "row bytes before encoding",
  "sent",
  "received (mean)",
  "received p95",
  "failed",
]);
for (const a of archs) {
  const s = d.steady[a];
  row([
    a,
    n(s.settles),
    ms(s.e2eP50),
    ms(s.e2eP95),
    ms(s.nodeP50),
    ms(s.nodeP95),
    `${n((100 * s.over50) / Math.max(1, s.ok))}%`,
    `${n((100 * s.over150) / Math.max(1, s.ok))}%`,
    n(s.requests, 1),
    s.fanout ? n(s.fanout, 1) : "–",
    n(s.targets, 1),
    n(s.rows),
    bytes(s.rawBytes),
    bytes(s.upBytes),
    bytes(s.downBytes),
    bytes(s.downP95),
    n(s.failed),
  ]);
}

console.log(
  "\nWhat the omnibar showed, per settled keystroke (complete: every place answered; partial: some places answered and the rest were refused or failed; blank: nothing):\n",
);
head(["", "complete", "partial", "blank"]);
for (const a of archs) {
  const s = d.steady[a];
  row([a, n(s.ok), n(s.partial ?? 0), n(s.blank ?? s.failed)]);
}

console.log("\nBy typist (e2e p50 / p95 ms; node p95 ms; requests):\n");
head(["", "typical (2–6 places)", "heavy (20 places)"]);
for (const a of archs) {
  const k = d.byKind[a];
  const cell = (s: Any) =>
    `${ms(s.e2eP50)} / ${ms(s.e2eP95)}; ${ms(s.nodeP95)}; ${n(s.requests, 1)}`;
  row([a, cell(k.typical), cell(k.heavy)]);
}

console.log("\nBy letters typed (e2e p95 ms):\n");
head(["", "1", "2", "3", "4", "5", "6+"]);
for (const a of archs) {
  row([
    a,
    ...["1", "2", "3", "4", "5", "6+"].map((l) => ms(d.byLength[a][l].e2eP95)),
  ]);
}

console.log(
  "\nFreshness (probe writes a note with a new word, then searches):\n",
);
head([
  "",
  "probes",
  "ack → findable p50 ms",
  "p95 ms",
  "max ms",
  "never found",
  "delete → gone p50 ms",
  "p95 ms",
]);
for (const a of archs) {
  const f = d.freshness[a];
  row([
    a,
    n(f.probes),
    ms(f.foundP50),
    ms(f.foundP95),
    ms(f.foundMax),
    n(f.notFound),
    ms(f.goneP50),
    ms(f.goneP95),
  ]);
}

console.log(
  "\nWrites (every app's writes, applied to each architecture in order):\n",
);
head(["", "writes", "failed attempts", "ack p50 ms", "ack p95 ms"]);
for (const a of archs) {
  const w = d.writes[a];
  if (w) row([a, n(w.done), n(w.failures), ms(w.ackP50), ms(w.ackP95)]);
}

console.log(
  "\nSetup (spawn to ready; B includes the followers' first sweep):\n",
);
head(["process", "ms"]);
for (const [k, v] of Object.entries(d.setupMs)) row([k, ms(v as number)]);

console.log("\nCPU and memory (sampled every 3 s while live):\n");
head(["process", "CPU % mean", "CPU % max", "RSS MB max"]);
for (const [k, v] of Object.entries(d.resources) as [string, Any][]) {
  row([k, n(v.cpuPctMean, 1), n(v.cpuPctMax, 1), n(v.mbMax)]);
}

if (d.resourcesByArch) {
  console.log("\nEach architecture's processes together (containers apart):\n");
  head(["", "processes", "CPU % mean (sum)", "RSS MB max (sum)"]);
  for (const [k, v] of Object.entries(d.resourcesByArch) as [string, Any][]) {
    row([k, n(v.processes), n(v.cpuPctMean, 1), n(v.rssMbMax)]);
  }
}

console.log("\nFailure isolation:\n");
for (const [k, v] of Object.entries(d.failures) as [string, Any][]) {
  console.log(
    `- **${k}** (${v.arch}, ${v.settles} settled keystrokes in the window): ${
      Object.entries(v.shown).map(([s, c]) => `${c}× ${s}`).join("; ")
    }; e2e p50 ${ms(v.e2e.p50)} ms, max ${ms(v.e2e.max)} ms. ${
      JSON.stringify(v.extra)
    }`,
  );
  for (const e of v.examples.slice(0, 2)) {
    console.log(`  - ${e.replace(/\?u=[A-Za-z0-9_-]+/, "?u=…").slice(0, 260)}`);
  }
}

console.log("\nFifth app:\n");
console.log("```json\n" + JSON.stringify(d.fifth, null, 1) + "\n```");

console.log(
  `\nCorrectness: ${d.correctness.people} people, ${d.correctness.queries} queries, every (app × place) they reach, all matches, against the driver's truth read through each declaration and \`matches\`:\n`,
);
head(["", "targets", "equal", "rows missing", "rows extra", "reads failed"]);
for (const [a, v] of Object.entries(d.correctness.diffs) as [string, Any][]) {
  row([a, n(v.targets), n(v.equal), n(v.missing), n(v.extra), n(v.failed)]);
}
for (const [a, v] of Object.entries(d.correctness.diffs) as [string, Any][]) {
  const shown = [
    ...v.examples.filter((e: string) => !e.includes(" 0 missing")).slice(0, 1),
    ...v.examples.slice(0, 2),
  ];
  for (const e of new Set(shown)) console.log(`- ${a}: ${e}`);
}
