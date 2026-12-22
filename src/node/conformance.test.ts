/**
 * Every backend's node against `NODE_CLAUSES`. What each lacks is pinned
 * both ways: a clause lost fails here, and so does one gained unsaid.
 *
 * The embedded backends run always; a server's runs when its variable is
 * set (`tests/helpers/nodes.ts`).
 */

/// <reference lib="deno.ns" />

import { assert, assertEquals } from "@std/assert";
import type { Output } from "@bandeira-tech/b3nd-core/types";
import { nodeBuilders, servedBackends } from "../../tests/helpers/nodes.ts";
import { toBytes } from "../payload.ts";
import type { StorePayload } from "../types.ts";
import {
  NODE_CLAUSES,
  type NodeClause,
  nodeConformance,
  type NodeSubject,
  unmet,
} from "./conformance.ts";

const ALL = Object.keys(NODE_CLAUSES) as NodeClause[];

/** What is not held, by what the backend is and not by an oversight. */
const LACKS: Record<string, NodeClause[]> = {
  // Nothing under it can fail.
  memory: ["fail.read", "fail.list", "fail.deep", "fail.count"],
  sqlite: [],
  localstorage: [],
  indexeddb: [],
  postgres: [],
  mongo: [],
  s3: [],
  ipfs: [],
  // An `_id` holds 512 bytes; `path.keyword`, mapped as the cluster maps
  // it by default, leaves out paths over 256 characters.
  elasticsearch: ["address.long", "list.long"],
  // A URI is a path, and a file is no directory.
  fs: ["address.nested"],
};

/** Hold or not by the machine or by timing, so not pinned. */
const EITHER: Record<string, NodeClause[]> = {
  // Some filesystems fold case, compose letters or bound a path's length.
  fs: ["address.case", "address.unicode", "address.long", "batch.whole"],
  // A batch read asks once per locator: a write may land between two.
  indexeddb: ["batch.whole"],
  postgres: ["batch.whole"],
  mongo: ["batch.whole"],
  s3: ["batch.whole"],
  ipfs: ["batch.whole"],
  elasticsearch: ["batch.whole"],
};

function subject(
  node: NodeSubject["node"],
  fail: NodeSubject["fail"],
  stepMs: number,
): NodeSubject {
  return {
    node,
    root: "store://app/",
    pack: (b) => b,
    unpack: (p) => toBytes(p as StorePayload),
    stepMs,
    fail,
  };
}

const builders = nodeBuilders();
for (const backend of Object.keys(LACKS)) {
  Deno.test({
    name: `node conformance - ${backend}`,
    ignore: !(backend in builders),
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const { node, fail, close } = await builders[backend]();
      try {
        const report = await nodeConformance(subject(node, fail, 3000), ALL);
        assertEquals(report.length, ALL.length);
        const either = EITHER[backend] ?? [];
        assertEquals(
          unmet(report, ALL).filter((c) => !either.includes(c)).sort(),
          [...LACKS[backend]].sort(),
          JSON.stringify(report.filter((r) => !r.holds), null, 2),
        );
      } finally {
        await close();
      }
    },
  });
}

Deno.test("node conformance - every backend that can be built is pinned", () => {
  for (const b of [...Object.keys(builders), ...servedBackends]) {
    assert(b in LACKS, b);
  }
});

// ── The check itself: a node with one fault fails the clause for it ──

type Node = NodeSubject["node"];

/** `node` with some of its methods replaced. */
const but = (node: Node, change: Partial<Node>): Node => ({
  receive: (m) => node.receive(m),
  read: (u) => node.read(u),
  observe: (u, s) => node.observe(u, s),
  ...change,
});
const answers =
  (change: (url: string, payload: unknown) => unknown) => (node: Node): Node =>
    but(node, {
      read: async (urls: string[]) =>
        (await node.read(urls)).map(([u, p], i) => [
          u,
          change(urls[i], p),
        ]) as never,
    });
const listed = (change: (rows: unknown[], url: string) => unknown[]) =>
  answers((url, p) => Array.isArray(p) ? change(p, url) : p);
const asks = (change: (urls: string[]) => string[]) => (node: Node): Node =>
  but(node, { read: (urls: string[]) => node.read(change(urls)) });
const takes = (change: (msgs: Output[]) => Output[]) => (node: Node): Node =>
  but(node, { receive: (m) => node.receive(change(m as Output[])) });

const FAULTS: [string, NodeClause, (node: Node) => Node][] = [
  ["a miss is null", "point.miss", answers((_, p) => p ?? null)],
  [
    "an empty record reads as a miss",
    "point.empty",
    answers((_, p) => p instanceof Uint8Array && !p.length ? undefined : p),
  ],
  [
    "deletes are dropped",
    "point.delete",
    takes((m) => m.filter(([, p]) => p !== null)),
  ],
  [
    "a read drops repeats",
    "batch.slots",
    asks((urls) => [...new Set(urls)]),
  ],
  ["a batch stops at 100", "batch.many", takes((m) => m.slice(0, 100))],
  ["a batch applies backwards", "batch.order", takes((m) => [...m].reverse())],
  [
    "names are composed",
    "address.unicode",
    takes((m) => m.map(([u, p]) => [u.normalize("NFC"), p])),
  ],
  [
    "fn=ls gives what is deeper",
    "list.shallow",
    asks((urls) => urls.map((u) => u.replace("*?fn=ls", "**?fn=find"))),
  ],
  [
    "a listing is in UTF-16 order",
    "list.order",
    listed((rows, url) => url.includes("desc") ? rows : [...rows].sort()),
  ],
  [
    "a page loses its last row",
    "list.pages",
    listed((rows, url) =>
      url.includes("limit=") && rows.length > 2
        ? [...rows.slice(0, -2), rows[rows.length - 1]]
        : rows
    ),
  ],
  [
    "a page starts where the last was thought to end",
    "list.moving",
    (node) => {
      let page = 1;
      return asks((urls) =>
        urls.map((u) =>
          u.includes("cursor=")
            ? u.replace(/cursor=[^&]*/, () => `page=${++page}`)
            : u
        )
      )(node);
    },
  ],
  [
    "observers hear of everything",
    "observe.scope",
    (node) => but(node, { observe: (_, s) => node.observe(["store://**"], s) }),
  ],
];

for (const [what, clause, fault] of FAULTS) {
  Deno.test(`node conformance - fails a node where ${what}`, async () => {
    const { node, close } = await builders.memory();
    try {
      const at = subject(node, null, 300);
      const [sound] = await nodeConformance(at, [clause]);
      assertEquals(sound.holds, true, sound.against);
      const [faulty] = await nodeConformance({
        ...at,
        root: "store://faulty/",
        node: fault(node),
      }, [clause]);
      assertEquals(faulty.holds, false);
    } finally {
      await close();
    }
  });
}

Deno.test("node conformance - fails a node that answers a failure as nothing", async () => {
  const { node, fail, close } = await builders.sqlite();
  try {
    const swallows = but(node, {
      read: async (urls: string[]) => {
        try {
          return await node.read(urls) as never;
        } catch {
          return urls.map((u) => [
            u,
            u.includes("fn=count") ? 0 : u.includes("fn=") ? [] : undefined,
          ]) as never;
        }
      },
    });
    const fails = ALL.filter((c) => c.startsWith("fail."));
    const report = await nodeConformance(subject(swallows, fail, 200), fails);
    assertEquals(unmet(report, fails), fails);
  } finally {
    await close();
  }
});
