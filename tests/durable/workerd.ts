/**
 * Run `tests/durable/worker.ts` in `workerd`, the runtime Cloudflare
 * Workers and Durable Objects run on, with SQLite-backed Durable Objects
 * on a local disk.
 *
 * The binary is the caller's: `B3ND_WORKERD` names it (the `workerd`
 * package, or `wrangler`'s). Nothing here finds or installs one.
 *
 *     const rt = await startWorkerd({
 *       workerd: Deno.env.get("B3ND_WORKERD")!,
 *       entry: fromFileUrl(new URL("./worker.ts", import.meta.url)),
 *       compatibilityDate: "2026-06-01",
 *     });
 *     const report = await rt.post("/conformance/search", { seed: 1, prefixes: [] });
 *     await rt.stop();
 *
 * `restart()` stops the process and starts it again over the same disk:
 * every object is evicted, and wakes on its next request from what its
 * database holds.
 */

import { fromFileUrl } from "@std/path";

export interface Workerd {
  /** POST JSON to the Worker; answers its JSON. */
  post(path: string, body: unknown): Promise<unknown>;
  /** The running process's id. */
  pid(): number;
  /** Milliseconds from spawning the process to its socket answering. */
  startMs(): number;
  /** Stop and start again over the same disk. */
  restart(): Promise<void>;
  /** Stop, and remove the bundle and the disk. */
  stop(): Promise<void>;
}

export interface WorkerdOptions {
  /** Path of the `workerd` binary. */
  workerd: string;
  /**
   * Path of the Worker's main module: `tests/durable/worker.ts`, or a
   * module that re-exports its objects and its default handler.
   */
  entry: string;
  /** Workers compatibility date. */
  compatibilityDate: string;
}

const HERE = fromFileUrl(new URL(".", import.meta.url));

/** The Worker as one module, by `deno bundle`; the runtime's own left out. */
async function bundle(entry: string, out: string): Promise<void> {
  const { code, stderr } = await new Deno.Command(Deno.execPath(), {
    args: [
      "bundle",
      "--quiet",
      "--config",
      `${HERE}../../deno.json`,
      "--platform",
      "browser",
      "--external",
      "cloudflare:*",
      "-o",
      out,
      entry,
    ],
    stdout: "null",
    stderr: "piped",
  }).output();
  if (code !== 0) {
    throw new Error(`deno bundle failed: ${new TextDecoder().decode(stderr)}`);
  }
}

function freePort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = listener.addr as Deno.NetAddr;
  listener.close();
  return port;
}

function config(port: number, date: string): string {
  const ns = (name: string, cls: string) =>
    `(className = "${cls}", uniqueKey = "b3nd-durable-${name}", enableSql = true)`;
  return `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [ (name = "main", worker = .w), (name = "disk", disk = (path = "store", writable = true)) ],
  sockets = [ (name = "http", address = "127.0.0.1:${port}", http = (), service = "main") ],
);
const w :Workerd.Worker = (
  modules = [ (name = "worker.js", esModule = embed "worker.js") ],
  compatibilityDate = "${date}",
  bindings = [
    (name = "CONFORMANCE", durableObjectNamespace = "Conformance"),
    (name = "NODE", durableObjectNamespace = "Node"),
    (name = "BENCH", durableObjectNamespace = "Bench"),
  ],
  durableObjectNamespaces = [
    ${ns("conformance", "Conformance")},
    ${ns("node", "Node")},
    ${ns("bench", "Bench")},
  ],
  durableObjectStorage = (localDisk = "disk"),
);
`;
}

export async function startWorkerd(
  options: WorkerdOptions,
): Promise<Workerd> {
  if (!options?.workerd) throw new Error("startWorkerd: workerd is required");
  if (!options.entry) throw new Error("startWorkerd: entry is required");
  if (!options.compatibilityDate) {
    throw new Error("startWorkerd: compatibilityDate is required");
  }
  const dir = await Deno.makeTempDir({ prefix: "b3nd-workerd-" });
  await Deno.mkdir(`${dir}/store`);
  await bundle(options.entry, `${dir}/worker.js`);
  const port = freePort();
  await Deno.writeTextFile(
    `${dir}/config.capnp`,
    config(port, options.compatibilityDate),
  );
  const base = `http://127.0.0.1:${port}`;
  let child: Deno.ChildProcess | null = null;
  let drained: Promise<string> = Promise.resolve("");
  let started = 0;

  async function start(): Promise<void> {
    const t0 = performance.now();
    child = new Deno.Command(options.workerd, {
      args: [
        "serve",
        `${dir}/config.capnp`,
        `--directory-path=disk=${dir}/store`,
      ],
      cwd: dir,
      stdout: "null",
      stderr: "piped",
    }).spawn();
    // Drained as it runs, so a long log never fills the pipe; the tail is
    // kept for a crash.
    drained = (async (stderr: ReadableStream<Uint8Array>) => {
      let tail = "";
      const decoder = new TextDecoder();
      for await (const chunk of stderr) {
        tail = (tail + decoder.decode(chunk, { stream: true })).slice(-8000);
      }
      return tail;
    })(child.stderr);
    for (let i = 0; i < 400; i++) {
      try {
        const res = await fetch(`${base}/`);
        await res.body?.cancel();
        started = performance.now() - t0;
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    const c = child as Deno.ChildProcess | null;
    child = null;
    try {
      c?.kill("SIGTERM");
    } catch {
      // Already gone.
    }
    await c?.status;
    throw new Error(`workerd did not answer within 10 s: ${await drained}`);
  }

  async function halt(): Promise<void> {
    if (child === null) return;
    const c: Deno.ChildProcess = child;
    child = null;
    try {
      c.kill("SIGTERM");
    } catch {
      // Already gone.
    }
    // A request in flight holds it past SIGTERM; then it is killed.
    const killer = setTimeout(() => {
      try {
        c.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }, 5_000);
    await c.status;
    clearTimeout(killer);
    const err = await drained;
    if (/uncaught|fatal/i.test(err)) console.error(err.slice(0, 4000));
  }

  try {
    await start();
  } catch (e) {
    await Deno.remove(dir, { recursive: true });
    throw e;
  }
  return {
    async post(path, body) {
      const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const value = await res.json();
      if (!res.ok) {
        throw new Error(`${path}: ${res.status} ${JSON.stringify(value)}`);
      }
      return value;
    },
    pid: () => child!.pid,
    startMs: () => started,
    async restart() {
      await halt();
      await start();
    },
    async stop() {
      await halt();
      await Deno.remove(dir, { recursive: true });
    },
  };
}
