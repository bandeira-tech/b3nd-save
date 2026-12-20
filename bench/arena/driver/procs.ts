/**
 * The arena's processes: start, wait for, kill, restart, and sample their
 * CPU and memory with `ps`.
 */

export interface Proc {
  name: string;
  arch: string;
  app?: string;
  port: number;
  args: string[];
  log: string;
  child: Deno.ChildProcess | null;
  pid: number | null;
  up: boolean;
  /** ms of CPU at the last sample, and when. */
  cpu?: { at: number; ms: number; pid: number };
  cpuPct: number | null;
  rssMb: number | null;
  ready: () => Promise<boolean>;
  /** A b3nd node that takes removal jobs on stdin (see b/node.ts). */
  jobs?: {
    writer: WritableStreamDefaultWriter<Uint8Array> | null;
    waiting: Map<number, (ack: { ok: boolean; error?: string }) => void>;
  };
}

let nextJob = 0;
const enc = new TextEncoder();

/**
 * Hand the node's in-process worker a removal and wait for its answer.
 * Throws when the node is down or does not answer in time.
 */
export async function removeVia(
  p: Proc,
  uris: string[],
  timeoutMs: number,
): Promise<void> {
  const jobs = p.jobs;
  if (!jobs?.writer || !p.child) throw new Error(`${p.name} is down`);
  const id = nextJob++;
  const ack = new Promise<{ ok: boolean; error?: string }>(
    (resolve, reject) => {
      jobs.waiting.set(id, resolve);
      setTimeout(() => {
        if (jobs.waiting.delete(id)) reject(new Error(`${p.name}: no answer`));
      }, timeoutMs);
    },
  );
  await jobs.writer.write(
    enc.encode(JSON.stringify({ id, remove: uris }) + "\n"),
  );
  const got = await ack;
  if (!got.ok) throw new Error(`${p.name} refused a removal: ${got.error}`);
}

const CONFIG = new URL("../deno.json", import.meta.url).pathname;

export async function freePort(): Promise<number> {
  const l = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (l.addr as Deno.NetAddr).port;
  l.close();
  return port;
}

export function start(p: Proc): void {
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "--config", CONFIG, ...p.args],
    stdin: p.jobs ? "piped" : "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  p.child = child;
  p.pid = child.pid;
  if (p.jobs) p.jobs.writer = child.stdin.getWriter();
  const file = Deno.openSync(p.log, { append: true, create: true });
  const write = (bytes: Uint8Array) => {
    try {
      file.writeSync(bytes);
    } catch { /* closed */ }
  };
  const pump = async (s: ReadableStream<Uint8Array>) => {
    for await (const chunk of s) write(chunk);
  };
  // stdout carries the removal answers among the log lines.
  const lines = async (s: ReadableStream<Uint8Array>) => {
    let buffered = "";
    for await (
      const text of s.pipeThrough(
        new TextDecoderStream() as unknown as TransformStream<
          Uint8Array,
          string
        >,
      )
    ) {
      buffered += text;
      let nl: number;
      while ((nl = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        if (line.startsWith("ARENA-ACK ")) {
          const ack = JSON.parse(line.slice(10));
          p.jobs?.waiting.get(ack.id)?.(ack);
          p.jobs?.waiting.delete(ack.id);
        } else write(enc.encode(line + "\n"));
      }
    }
  };
  Promise.all([lines(child.stdout), pump(child.stderr)]).finally(() => {
    try {
      file.close();
    } catch { /* closed */ }
  });
  child.status.then(() => {
    if (p.child === child) {
      p.up = false;
      p.child = null;
      if (p.jobs) p.jobs.writer = null;
    }
  });
}

export async function waitReady(p: Proc, timeoutMs: number): Promise<number> {
  const t = performance.now();
  while (performance.now() - t < timeoutMs) {
    if (p.child === null) throw new Error(`${p.name} exited; see ${p.log}`);
    if (await p.ready().catch(() => false)) {
      p.up = true;
      return performance.now() - t;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${p.name} not ready in ${timeoutMs} ms; see ${p.log}`);
}

export async function kill(p: Proc): Promise<void> {
  const child = p.child;
  if (!child) return;
  p.up = false;
  p.child = null;
  try {
    child.kill("SIGKILL");
  } catch { /* gone */ }
  await child.status;
}

/** `[[h:]m]m:ss.cc` → ms. */
function cpuMs(text: string): number {
  const parts = text.trim().split(":").map(Number);
  let s = 0;
  for (const x of parts) s = s * 60 + x;
  return s * 1000;
}

export async function sample(procs: Proc[]): Promise<void> {
  const live = procs.filter((p) => p.child && p.pid);
  if (live.length === 0) return;
  const out = await new Deno.Command("ps", {
    args: ["-o", "pid=,time=,rss=", "-p", live.map((p) => p.pid).join(",")],
    stdout: "piped",
    stderr: "null",
  }).output();
  const now = performance.now();
  const rows = new Map<number, [number, number]>();
  for (const line of new TextDecoder().decode(out.stdout).split("\n")) {
    const [pid, time, rss] = line.trim().split(/\s+/);
    if (pid) rows.set(Number(pid), [cpuMs(time), Number(rss)]);
  }
  for (const p of live) {
    const row = rows.get(p.pid!);
    if (!row) continue;
    const [ms, rss] = row;
    if (p.cpu && p.cpu.pid === p.pid) {
      p.cpuPct = (100 * (ms - p.cpu.ms)) / Math.max(1, now - p.cpu.at);
    }
    p.cpu = { at: now, ms, pid: p.pid! };
    p.rssMb = rss / 1024;
  }
}

/** CPU time and memory of containers, from `podman stats`. */
export async function containerStats(
  names: string[],
): Promise<Record<string, { cpuMs: number; memMb: number }>> {
  const out = await new Deno.Command("podman", {
    args: ["stats", "--no-stream", "--format", "json", ...names],
    stdout: "piped",
    stderr: "null",
  }).output();
  const got: Record<string, { cpuMs: number; memMb: number }> = {};
  try {
    for (
      const s of JSON.parse(new TextDecoder().decode(out.stdout)) as {
        name: string;
        cpu_time: string;
        mem_usage: string;
      }[]
    ) {
      const mem = s.mem_usage.split("/")[0].trim();
      const n = parseFloat(mem);
      const unit = mem.replace(/[\d.\s]/g, "").toLowerCase();
      const mb = unit.startsWith("g")
        ? n * 1024
        : unit.startsWith("k")
        ? n / 1024
        : n;
      let ms = 0;
      for (const [, v, u] of s.cpu_time.matchAll(/([\d.]+)(h|ms|m|s)/g)) {
        ms += Number(v) *
          ({ h: 3_600_000, m: 60_000, s: 1000, ms: 1 } as Record<
            string,
            number
          >)[u];
      }
      got[s.name] = { cpuMs: ms, memMb: mb };
    }
  } catch { /* none */ }
  return got;
}
