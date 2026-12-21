/**
 * Run `tests/durable/worker.ts` in `workerd`, the runtime Cloudflare
 * Workers and Durable Objects run on, with SQLite-backed Durable Objects
 * on a local disk.
 *
 * The binary is the caller's: `B3ND_WORKERD` names it. Nothing here finds
 * or installs one. It must be the `workerd` binary itself, the file an
 * `@cloudflare/workerd-<os>-<arch>` package holds at `bin/workerd`, and
 * not a script that starts it: `node_modules/.bin/workerd` is a Node
 * script that runs the binary as a child, and driven through it the first
 * request was never answered. A path that names a script is refused before
 * anything is started, and every request has a bound (`requestMs`), so a
 * runtime that stops answering fails the test that asked instead of
 * holding it.
 *
 *     const rt = await startWorkerd({
 *       workerd: Deno.env.get("B3ND_WORKERD")!,
 *       entry: fromFileUrl(new URL("./worker.ts", import.meta.url)),
 *       compatibilityDate: "2026-06-01",
 *       requestMs: 120_000,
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
  /**
   * The most milliseconds one request may take before `post` fails,
   * saying so. Required: how long the slowest request of a run may take
   * is the caller's to say.
   */
  requestMs: number;
}

/** What to pass as the binary, for an error that has to say it. */
const WHAT_TO_PASS =
  "B3ND_WORKERD must name the workerd binary itself, the file at bin/workerd of the @cloudflare/workerd-<os>-<arch> package (under node_modules), not a script that starts it such as node_modules/.bin/workerd";

/**
 * Refuse a path that is not a binary to run: no file, or a script (it
 * begins with `#!`). The Node script the `workerd` package installs as
 * `node_modules/.bin/workerd` runs the binary as a child of its own, and
 * through it a request was accepted and never answered.
 */
export async function checkBinary(path: string): Promise<void> {
  let head: Uint8Array;
  try {
    const file = await Deno.open(path, { read: true });
    try {
      head = new Uint8Array(2);
      await file.read(head);
    } finally {
      file.close();
    }
  } catch (e) {
    throw new Error(
      `startWorkerd: cannot read ${path} (${
        e instanceof Error ? e.message : String(e)
      }). ${WHAT_TO_PASS}.`,
    );
  }
  if (head[0] === 0x23 && head[1] === 0x21) {
    throw new Error(
      `startWorkerd: ${path} is a script (it begins with "#!"), not the workerd binary. ${WHAT_TO_PASS}.`,
    );
  }
}

/**
 * POST JSON to `url` and answer its JSON, within `ms`. Past that the
 * request is dropped and the error says what was waited for; `tail` adds
 * what the runtime last wrote, when it is known.
 */
export async function boundedPost(
  url: string,
  body: unknown,
  ms: number,
  tail: () => string,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms),
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "TimeoutError") {
      const said = tail();
      throw new Error(
        `workerd did not answer POST ${
          new URL(url).pathname
        } within ${ms} ms, and the request was dropped. If no request is ever answered: ${WHAT_TO_PASS}.${
          said ? ` It last wrote: ${said}` : ""
        }`,
      );
    }
    throw e;
  }
  const value = await res.json();
  if (!res.ok) {
    throw new Error(
      `${new URL(url).pathname}: ${res.status} ${JSON.stringify(value)}`,
    );
  }
  return value;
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
  if (
    typeof options.requestMs !== "number" || !(options.requestMs > 0) ||
    !Number.isFinite(options.requestMs)
  ) {
    throw new Error(
      `startWorkerd: requestMs is required: the most milliseconds a request may take; got ${
        String(options.requestMs)
      }`,
    );
  }
  await checkBinary(options.workerd);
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
  /** What the runtime has written to stderr so far, its last part. */
  let tail = "";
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
    tail = "";
    drained = (async (stderr: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const chunk of stderr) {
        tail = (tail + decoder.decode(chunk, { stream: true })).slice(-8000);
      }
      return tail;
    })(child.stderr);
    // Each look is bounded too: a socket that takes the connection and
    // never answers would otherwise hold the first look for good.
    const until = t0 + 10_000;
    while (performance.now() < until) {
      try {
        const res = await fetch(`${base}/`, {
          signal: AbortSignal.timeout(1_000),
        });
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
    throw new Error(
      `workerd did not answer within 10 s of being started. ${WHAT_TO_PASS}. It wrote: ${await drained}`,
    );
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
    post: (path, body) =>
      boundedPost(
        `${base}${path}`,
        body,
        options.requestMs,
        () => tail.slice(-600),
      ),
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
