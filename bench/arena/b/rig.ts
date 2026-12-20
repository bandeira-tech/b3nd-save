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
await route();

/**
 * `receive` is fire-and-forget, the intended contract: `await
 * rig.receive(...)` resolves at the pipeline stage and promises nothing
 * about settlement; the routes to the nodes settle in the background,
 * reported as events on the operation handle. A sender that needs to know
 * confirms with `read` or `observe`. The arena's writers keep one shortcut:
 * this front waits for the handle's events and answers a route's refusal
 * as a refusal, so a writer sends again to a node that was down. That is
 * the arena's choice, not something `receive` owes; the resharding drill
 * proves its writes by reading the destination back.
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

/** The rig as a node, counting into `reached` the nodes its reads reach. */
const pinFor = (reached: Set<string>): ProtocolInterfaceNode => ({
  receive,
  read: (locators) => {
    for (const l of locators) {
      const c = connections.find((x) => x.accepts(l));
      if (c) reached.add(c.id);
    }
    return rig.read(locators);
  },
  observe: (locators, signal) => rig.observe(locators, signal),
  status: () => rig.status(),
});

let grants: Grants = JSON.parse(await Deno.readTextFile(GRANTS));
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
      return json({ ok: true });
    }
    const token = req.headers.get("authorization")?.replace(/^Bearer /, "");
    if (!token || !grants[token]) {
      return new Response("no key", { status: 401 });
    }
    // One handler per request, so its read counts its own fan-out.
    const t = performance.now();
    const reached = new Set<string>();
    const res = await httpApi(door(grants[token], pinFor(reached)), { codec })(
      req,
    );
    const body = new Uint8Array(await res.arrayBuffer());
    const headers = new Headers(res.headers);
    headers.set("x-arena-fanout", String(reached.size));
    headers.set(
      "server-timing",
      `node;dur=${(performance.now() - t).toFixed(2)}`,
    );
    return new Response(body, { status: res.status, headers });
  },
);
console.log(`rig on ${PORT}: routes ${apps.join(", ")}`);
