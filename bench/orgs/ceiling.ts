/**
 * How many open nodes fit: open tiny org nodes (20 records each) across 8
 * hosts in steps, and at each step read what the open nodes cost: memory
 * (RSS), open files, idle CPU and journal tails per second. Stops at
 * `--max` nodes, or before the machine's limits are near: open files
 * system-wide past 60 % of `kern.maxfiles`, or free plus inactive memory
 * under 1.5 GB.
 *
 *     deno run -A ceiling.ts --step=2500 --max=20000 [--poll=1000] --run=r1
 */

import { cpuOf, fdsOf, type Host, rssOf, startHost, uptime } from "./hosts.ts";
import { orgId } from "./world.ts";

const flag = (name: string, fallback: string) =>
  Deno.args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ??
    fallback;
const STEP = Number(flag("step", "2500"));
const MAX = Number(flag("max", "20000"));
const POLL = Number(flag("poll", "1000"));
const RUN = flag("run", "r1");
const H = 8;
const SCRATCH = `/tmp/orgs-bench/ceiling-${RUN}`;
const HERE = new URL(".", import.meta.url).pathname;
const decoder = new TextDecoder();

const sysctl = async (name: string) =>
  Number(
    decoder.decode(
      (await new Deno.Command("sysctl", { args: ["-n", name], stdout: "piped" })
        .output()).stdout,
    ).trim(),
  );

/** Free plus inactive memory, MB (vm_stat pages). */
async function availableMb(): Promise<number> {
  const out = decoder.decode(
    (await new Deno.Command("vm_stat", { stdout: "piped" }).output()).stdout,
  );
  const page = Number(/page size of (\d+)/.exec(out)![1]);
  const pages = (k: string) =>
    Number(new RegExp(`${k}:\\s+(\\d+)`).exec(out)?.[1] ?? 0);
  return ((pages("Pages free") + pages("Pages inactive") +
    pages("Pages speculative")) * page) / 1e6;
}

const maxFiles = await sysctl("kern.maxfiles");
const steps: unknown[] = [];
let hosts: Host[] = [];
let stopped = "max";
try {
  hosts = await Promise.all(
    Array.from(
      { length: H },
      (_, i) =>
        startHost(i, 8900 + i, `${SCRATCH}/h${i}`, {
          poll: POLL,
          deadlineMs: 1000,
          maxOpen: 0,
        }),
    ),
  );
  const base = {
    rssMb: (await Promise.all(hosts.map((h) => rssOf(h.pid)))).reduce(
      (a, b) => a + b,
      0,
    ) / 1e6,
    fds: (await Promise.all(hosts.map((h) => fdsOf(h.pid)))).reduce(
      (a, b) => a + b,
      0,
    ),
  };
  for (let open = 0; open < MAX;) {
    const files = await sysctl("kern.num_files");
    const mem = await availableMb();
    if (files + STEP * 4 > 0.6 * maxFiles) {
      stopped = `open files: ${files} of ${maxFiles}`;
      break;
    }
    if (mem < 1500) {
      stopped = `memory: ${mem.toFixed(0)} MB free and inactive`;
      break;
    }
    const t = performance.now();
    await Promise.all(hosts.map(async (h, i) => {
      for (let k = open + i; k < open + STEP; k += H) {
        const id = orgId(k + 1);
        await h.job({
          op: "seed",
          node: id,
          org: { id, seed: k + 1 },
          from: 0,
          to: 20,
        });
      }
    }));
    open += STEP;
    const openMs = performance.now() - t;
    await Promise.all(
      hosts.map((h) => h.job({ op: "settle", timeoutMs: 600_000 })),
    );
    await new Promise((r) => setTimeout(r, 3000));
    const c0 = await Promise.all(hosts.map((h) => cpuOf(h.pid)));
    const s0 = await Promise.all(hosts.map((h) => h.stats()));
    const t0 = performance.now();
    await new Promise((r) => setTimeout(r, 10_000));
    const sec = (performance.now() - t0) / 1000;
    const c1 = await Promise.all(hosts.map((h) => cpuOf(h.pid)));
    const s1 = await Promise.all(hosts.map((h) => h.stats()));
    const rss = (await Promise.all(hosts.map((h) => rssOf(h.pid)))).reduce(
      (a, b) => a + b,
      0,
    ) / 1e6;
    const fds = (await Promise.all(hosts.map((h) => fdsOf(h.pid)))).reduce(
      (a, b) => a + b,
      0,
    );
    const step = {
      open,
      openStepMs: openMs,
      rssMb: rss,
      rssMbPerNode: (rss - base.rssMb) / open,
      fds,
      fdsPerNode: (fds - base.fds) / open,
      idleCores: c1.reduce((a, c, i) => a + c - c0[i], 0) / sec,
      tailsPerS: s1.reduce((a, s, i) => a + s.tails - s0[i].tails, 0) / sec,
      systemFiles: await sysctl("kern.num_files"),
      availableMb: await availableMb(),
      uptime: await uptime(),
    };
    steps.push(step);
    console.log(JSON.stringify(step));
  }
} catch (e) {
  stopped = `error: ${e}`;
  console.log(stopped);
} finally {
  await Promise.all(hosts.map(async (h) => {
    await h.job({ op: "exit" }).catch((e) => console.log(String(e)));
    await h.done;
  }));
  await Deno.remove(SCRATCH).catch(() => {});
  await Deno.mkdir(`${HERE}results`, { recursive: true });
  await Deno.writeTextFile(
    `${HERE}results/ceiling-${RUN}.json`,
    JSON.stringify({ poll: POLL, hosts: H, maxFiles, stopped, steps }, null, 1),
  );
  console.log(`stopped: ${stopped}`);
}
