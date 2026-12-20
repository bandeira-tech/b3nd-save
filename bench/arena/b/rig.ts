/**
 * B-routed: a b3nd rig in front of one search node per app. It holds no
 * store. b3nd-core's `Rig` routes each locator and each write by URI to
 * the app's own node (`mutable://arena/orgs/*\/*\/<app>/**`, and the app's
 * declarations under `mutable://arena/apps/<app>/**`), over HTTP, with a
 * key of its own. The same door as a single node checks the person's key
 * first.
 *
 *     deno run -A b/rig.ts --port= --grants= --routes=<file> --move=
 *
 * `--routes` names a JSON file `{ "<app>": "http://127.0.0.1:<port>" }`;
 * `POST /arena/routes` reads it again (an app installed while running).
 */

import { connection, Rig } from "@bandeira-tech/b3nd-core";
import type { ProtocolInterfaceNode } from "@bandeira-tech/b3nd-core/types";
import { httpApi, HttpClient, httpOutputsFrame } from "../move.ts";
import { APPS_ROOT, ORGS_ROOT } from "../world.ts";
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

async function route(): Promise<void> {
  const routes = JSON.parse(await Deno.readTextFile(ROUTES)) as Record<
    string,
    string
  >;
  const connections = Object.entries(routes).map(([app, url]) =>
    connection(
      new HttpClient({
        url,
        codec,
        timeout: 10_000,
        headers: { authorization: `Bearer ${RIG_KEY}` },
      }) as unknown as ProtocolInterfaceNode,
      [`${ORGS_ROOT}*/*/${app}/**`, `${APPS_ROOT}${app}/**`],
      { id: app },
    )
  );
  rigOf = new Rig({
    routes: { receive: connections, read: connections, observe: connections },
  });
  rig = rigOf as unknown as ProtocolInterfaceNode;
  apps = Object.keys(routes);
}
await route();

/**
 * A `Rig`'s `receive` answers at the pipeline stage: the write to the app's
 * node goes on in the background, and a node that is down only fires a
 * `route:error`. Answered as is, a write to a dead node would be lost and
 * acknowledged. So the rig waits for `settled` and refuses what a route
 * refused, and the writer tries again.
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
  read: (locators) => rig.read(locators),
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
    const res = await handler(req);
    const body = new Uint8Array(await res.arrayBuffer());
    const headers = new Headers(res.headers);
    headers.set(
      "server-timing",
      `node;dur=${(performance.now() - t).toFixed(2)}`,
    );
    return new Response(body, { status: res.status, headers });
  },
);
console.log(`rig on ${PORT}: routes ${apps.join(", ")}`);
