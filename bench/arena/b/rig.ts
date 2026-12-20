/**
 * A b3nd rig in front of search nodes that each own a part of the data.
 * It holds no store. b3nd-core's `Rig` routes each locator and each write
 * by URI pattern to the node that owns it, over HTTP, with a key of its
 * own; the same door as a single node checks the person's key first. The
 * patterns are the whole routing rule: per app
 * (`mutable://arena/orgs/*\/*\/notes/**`), per place for a shard
 * (`mutable://arena/orgs/o01/u07/**`), or everything for one shared node.
 *
 *     deno run -A b/rig.ts --port= --grants= --routes=<file> --move=
 *
 * `--routes` names a JSON file `[{ "id", "url", "patterns": [...] }]`,
 * first match wins for reads and every match takes a write;
 * `POST /arena/routes` reads it again (an app installed while running).
 * Each answer says in `x-arena-fanout` how many nodes the read reached.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { connection, Rig } from "@bandeira-tech/b3nd-core";
import type { ProtocolInterfaceNode } from "@bandeira-tech/b3nd-core/types";
import { httpApi, HttpClient, httpOutputsFrame } from "../move.ts";
import { door, type Grants } from "./door.ts";

const flag = (name: string) => {
  const hit = Deno.args.find((a) => a.startsWith(`--${name}=`));
  if (!hit) throw new Error(`--${name}= is required`);
  return hit.slice(name.length + 3);
};
const PORT = Number(flag("port"));
const GRANTS = flag("grants");
const ROUTES = flag("routes");
/** The rig's own key at the app nodes. */
const RIG_KEY = "tk-rig";

const codec = httpOutputsFrame();
let rig: ProtocolInterfaceNode;
let rigOf: Rig;
let apps: string[] = [];

interface Route {
  id: string;
  url: string;
  patterns: string[];
}
let connections: ReturnType<typeof connection<ProtocolInterfaceNode>>[] = [];

async function route(): Promise<void> {
  const routes = JSON.parse(await Deno.readTextFile(ROUTES)) as Route[];
  connections = routes.map((r) =>
    connection(
      new HttpClient({
        url: r.url,
        codec,
        timeout: 10_000,
        headers: { authorization: `Bearer ${RIG_KEY}` },
      }) as unknown as ProtocolInterfaceNode,
      r.patterns,
      { id: r.id },
    )
  );
  rigOf = new Rig({
    routes: { receive: connections, read: connections, observe: connections },
  });
  rig = rigOf as unknown as ProtocolInterfaceNode;
  apps = routes.map((r) => r.id);
}
/** Per HTTP request: the nodes its read reached. */
const fanout = new AsyncLocalStorage<{ nodes: Set<string> }>();
await route();

/**
 * `await rig.receive(...)` is an unsettled ack, by design in b3nd-core: it
 * resolves at the pipeline stage, and the routes to the nodes settle in the
 * background, reported as events on the operation handle. Taken as is, a
 * write to a dead node would be acknowledged and lost. So this waits for
 * `op.settled`, collects `route:error` from the handle, and refuses what a
 * route refused, and the writer tries again.
 */
async function receive(
  outputs: Parameters<ProtocolInterfaceNode["receive"]>[0],
) {
  const op = (rigOf as Rig).receive(outputs);
  const refused = new Map<string, string>();
  op.on("route:error", (e) => {
    refused.set(e.emission[0], e.error ?? `${e.connectionId} refused`);
  });
  const results = await op;
  await op.settled;
  return results.map((r, i) => {
    const error = refused.get(outputs[i][0]);
    return error === undefined ? r : { accepted: false, error };
  });
}

const pin: ProtocolInterfaceNode = {
  receive,
  read: (locators) => {
    const here = fanout.getStore();
    for (const l of locators) {
      const c = connections.find((x) => x.accepts(l));
      if (c && here) here.nodes.add(c.id);
    }
    return rig.read(locators);
  },
  observe: (locators, signal) => rig.observe(locators, signal),
  status: () => rig.status(),
};

let grants: Grants = JSON.parse(await Deno.readTextFile(GRANTS));
const handlers = new Map<string, (req: Request) => Promise<Response>>();
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });

Deno.serve(
  { hostname: "127.0.0.1", port: PORT, onListen: () => {} },
  async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/arena/lag") return json({ ready: true, apps });
    if (url.pathname === "/arena/routes" && req.method === "POST") {
      await route();
      return json({ apps });
    }
    if (url.pathname === "/arena/grants" && req.method === "POST") {
      grants = JSON.parse(await Deno.readTextFile(GRANTS));
      handlers.clear();
      return json({ ok: true });
    }
    const token = req.headers.get("authorization")?.replace(/^Bearer /, "");
    if (!token || !grants[token]) {
      return new Response("no key", { status: 401 });
    }
    let handler = handlers.get(token);
    if (!handler) {
      handler = httpApi(door(grants[token], pin), { codec });
      handlers.set(token, handler);
    }
    const t = performance.now();
    const reached = { nodes: new Set<string>() };
    const res = await fanout.run(reached, () => handler!(req));
    const body = new Uint8Array(await res.arrayBuffer());
    const headers = new Headers(res.headers);
    headers.set("x-arena-fanout", String(reached.nodes.size));
    headers.set(
      "server-timing",
      `node;dur=${(performance.now() - t).toFixed(2)}`,
    );
    return new Response(body, { status: res.status, headers });
  },
);
console.log(`rig on ${PORT}: routes ${apps.join(", ")}`);
