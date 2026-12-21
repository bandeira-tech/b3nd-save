/**
 * The driver's side of the hosts: start them, send them jobs, read what
 * they cost (memory, open files, CPU), and a b3nd-core `Rig` in front of
 * their nodes, one connection per node, routed by the org in the URI.
 */

import { connection, Rig } from "@bandeira-tech/b3nd-core";
import type { ProtocolInterfaceNode } from "@bandeira-tech/b3nd-core/types";
import { HttpClient } from "b3nd-move/http/client.ts";
import { httpOutputsFrame } from "b3nd-move/codecs/http/mod.ts";
import { scopeOf } from "./world.ts";

const decoder = new TextDecoder();

export interface Host {
  index: number;
  port: number;
  url: string;
  pid: number;
  dir: string;
  job(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  stats(): Promise<HostStats>;
  done: Promise<Deno.CommandStatus>;
}

export interface HostStats {
  pid: number;
  open: number;
  opened: number;
  evicted: number;
  tails: number;
  pending: number;
  sweeping: number;
  inStep: number;
  errors: number;
  memory: { rss: number; heapUsed: number; heapTotal: number };
}

export async function startHost(
  index: number,
  port: number,
  dir: string,
  knobs: { poll: number; deadlineMs: number; maxOpen: number },
): Promise<Host> {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "-A",
      "host.ts",
      `--port=${port}`,
      `--dir=${dir}`,
      `--poll=${knobs.poll}`,
      `--deadline-ms=${knobs.deadlineMs}`,
      `--max-open=${knobs.maxOpen}`,
    ],
    cwd: new URL(".", import.meta.url).pathname,
    stdin: "piped",
    stdout: "piped",
    stderr: "inherit",
  }).spawn();
  const writer = child.stdin.getWriter();
  const waiting = new Map<number, (v: Record<string, unknown>) => void>();
  let ready!: (pid: number) => void;
  const readyP = new Promise<number>((r) => (ready = r));
  (async () => {
    let buffered = "";
    for await (const chunk of child.stdout) {
      buffered += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        if (line.startsWith("HOST-ACK ")) {
          const ack = JSON.parse(line.slice(9));
          waiting.get(ack.id)?.(ack);
          waiting.delete(ack.id);
        } else if (line.startsWith("HOST-READY ")) {
          ready(JSON.parse(line.slice(11)).pid);
        } else if (line.trim()) console.log(`[host ${index}] ${line}`);
      }
    }
  })();
  let next = 1;
  const url = `http://127.0.0.1:${port}`;
  const pid = await readyP;
  return {
    index,
    port,
    url,
    pid,
    dir,
    done: child.status,
    async job(body) {
      const id = next++;
      const p = new Promise<Record<string, unknown>>((r) => waiting.set(id, r));
      await writer.write(
        new TextEncoder().encode(JSON.stringify({ id, ...body }) + "\n"),
      );
      const ack = await p;
      if (!ack.ok) throw new Error(`host ${index} ${body.op}: ${ack.error}`);
      return ack;
    },
    async stats() {
      const res = await fetch(`${url}/host/stats`);
      return await res.json() as HostStats;
    },
  };
}

/** Open file descriptors of a process (lsof, less its header line). */
export async function fdsOf(pid: number): Promise<number> {
  const out = await new Deno.Command("lsof", {
    args: ["-n", "-P", "-p", String(pid)],
    stdout: "piped",
    stderr: "null",
  }).output();
  const lines = decoder.decode(out.stdout).split("\n").filter((l) => l);
  return Math.max(0, lines.length - 1);
}

/** CPU seconds a process has used (ps `time`). */
export async function cpuOf(pid: number): Promise<number> {
  const out = await new Deno.Command("ps", {
    args: ["-o", "time=", "-p", String(pid)],
    stdout: "piped",
  }).output();
  const t = decoder.decode(out.stdout).trim();
  // [[hh:]mm:]ss.ss
  return t.split(":").reduce((acc, part) => acc * 60 + Number(part), 0);
}

/**
 * Memory in bytes: the process's physical footprint (`footprint`), which
 * counts pages the system has compressed; `ps rss` does not, and on a
 * machine under memory pressure it reads low.
 */
export async function rssOf(pid: number): Promise<number> {
  const out = await new Deno.Command("footprint", {
    args: ["-p", String(pid)],
    stdout: "piped",
    stderr: "null",
  }).output();
  const m = /Footprint:\s+([\d.]+)\s+(B|KB|MB|GB)/.exec(
    decoder.decode(out.stdout),
  );
  if (!m) return NaN;
  const unit = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }[m[2]]!;
  return Number(m[1]) * unit;
}

export async function uptime(): Promise<string> {
  const out = await new Deno.Command("uptime", { stdout: "piped" }).output();
  return decoder.decode(out.stdout).trim();
}

/** The 1-minute load average. */
export const load1 = () => Deno.loadavg()[0];

// ── the rig ─────────────────────────────────────────────────────────

const codec = httpOutputsFrame();

/** One node, where it lives, and the orgs routed to it. */
export interface Placement {
  node: string;
  host: number;
  orgs: string[];
}

/**
 * Most locators one HTTP read carries. b3nd-move's binding packs a read's
 * locators into the URL (`?u=<b64>`), and past about 64 KB the client
 * refuses the URL ("Invalid URL"): with these locators (~70 bytes) a
 * read of 800 crossed and one of 1,000 did not. A read of more is split
 * into reads of at most this many, sent at once, answered in order.
 */
export const CHUNK = 500;
export function chunked(node: ProtocolInterfaceNode): ProtocolInterfaceNode {
  return {
    receive: (outputs) => node.receive(outputs),
    async read<T = unknown>(locators: string[]) {
      if (locators.length <= CHUNK) return node.read<T>(locators);
      const parts: string[][] = [];
      for (let i = 0; i < locators.length; i += CHUNK) {
        parts.push(locators.slice(i, i + CHUNK));
      }
      return (await Promise.all(parts.map((p) => node.read<T>(p)))).flat();
    },
    observe: (locators, signal) => node.observe(locators, signal),
    status: () => node.status(),
  };
}

export function clientOf(host: Host, node: string): ProtocolInterfaceNode {
  return chunked(
    new HttpClient({
      url: host.url,
      codec,
      timeout: 10_000,
      headers: { "x-node": node },
    }) as unknown as ProtocolInterfaceNode,
  );
}

/** The host itself as a node: it routes each locator to its org's node. */
export function hostClientOf(host: Host): ProtocolInterfaceNode {
  return chunked(
    new HttpClient({
      url: host.url,
      codec,
      timeout: 10_000,
      headers: { "x-route": "org" },
    }) as unknown as ProtocolInterfaceNode,
  );
}

export type Conn = ReturnType<typeof connection<ProtocolInterfaceNode>>;

/** A connection per node, its patterns one per org it holds. */
export function connectionsOf(
  placements: Placement[],
  clients: Map<string, ProtocolInterfaceNode>,
): Conn[] {
  return placements.filter((p) => p.orgs.length > 0).map((p) =>
    connection(
      clients.get(p.node)!,
      p.orgs.map((o) => `${scopeOf(o)}**`),
      { id: p.node },
    )
  );
}

/** What a failed route's slot holds: a refusal, as a search's would be. */
export const ROUTE_FAILED = "route";
export const failed = (payload: unknown) =>
  !!payload && typeof payload === "object" && "refused" in payload;

export function rigOf(
  reads: Conn[],
  receives: Conn[],
  deadlineMs?: number,
): Rig {
  return new Rig({
    routes: { receive: receives, read: reads, observe: reads },
    readFailure: (_locator, error, route) => ({
      refused: {
        code: ROUTE_FAILED,
        message: String(error),
        waitingOn: route.connectionId,
      },
    }),
    ...(deadlineMs === undefined ? {} : { readDeadlineMs: deadlineMs }),
  });
}

/** Send through the rig and wait for every route to settle (writers' shortcut). */
export async function put(
  rig: Rig,
  outputs: [string, Uint8Array | null][],
): Promise<void> {
  for (let attempt = 1;; attempt++) {
    const op = rig.receive(outputs);
    let refused: string | null = null;
    op.on("route:error", (e) => {
      refused = e.error ?? `${e.connectionId} refused`;
    });
    await op;
    await op.settled;
    if (refused === null) return;
    if (attempt >= 5) throw new Error(`write refused: ${refused}`);
    await new Promise((r) => setTimeout(r, 100 * attempt));
  }
}

export function percentile(xs: number[], p: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

export const summary = (xs: number[]) => ({
  n: xs.length,
  p50: percentile(xs, 50),
  p95: percentile(xs, 95),
  max: xs.length ? Math.max(...xs) : null,
});
