/**
 * Print which clauses of `NODE_CLAUSES` each backend's node holds.
 *
 *     deno run -A tests/node-profile.ts [backend …]
 *
 * One process a backend is the honest way to time them.
 */

import {
  NODE_CLAUSES,
  type NodeClause,
  nodeConformance,
} from "../src/node/conformance.ts";
import { toBytes } from "../src/payload.ts";
import type { StorePayload } from "../src/types.ts";
import { nodeBuilders } from "./helpers/nodes.ts";

const builders = nodeBuilders();
for (
  const backend of Deno.args.length > 0 ? Deno.args : Object.keys(builders)
) {
  const { node, fail, close } = await builders[backend]();
  const t = performance.now();
  try {
    const report = await nodeConformance({
      node,
      root: "store://app/",
      pack: (b) => b,
      unpack: (p) => toBytes(p as StorePayload),
      stepMs: 4000,
      fail,
    }, Object.keys(NODE_CLAUSES) as NodeClause[]);
    const lacks = report.filter((r) => !r.holds);
    console.log(
      `${backend}: ${report.length - lacks.length}/${report.length} in ${
        (performance.now() - t).toFixed(0)
      } ms`,
    );
    for (const l of lacks) console.log(`  ${l.clause}: ${l.against}`);
  } finally {
    await close();
  }
}
Deno.exit(0);
