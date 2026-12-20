/**
 * Routing strategies for b3nd search: where each part of the data and its
 * index lives, said only as URI patterns a b3nd rig routes by. In every
 * strategy the client sends one read to the rig, and the rig sends each
 * locator to the node whose patterns accept it (first match), and each
 * write to every node whose patterns accept it.
 *
 *   - `S-shared`: one node holds every record and every index.
 *   - `S-app`: one node per app's URI prefix (`orgs/*\/*\/<app>/**`).
 *   - `S-engine`: one node per engine; each app is placed on one. The
 *     placement sits beside the declaration, not in it: `parseDeclaration`
 *     refuses keys it does not know, so a declaration cannot name its
 *     engine.
 *   - `S-shard2`, `S-shard4`: the places (an account's or a team's root)
 *     spread over N nodes by a hash of the place, one pattern per place
 *     (`orgs/o01/u07/**`). Each node holds its places' records and their
 *     index together, so its follower and its fills see only its range.
 *
 * Every node keeps its index beside its own store: a search node apart
 * from the store it indexes would need a follower that observes another
 * process, and `followStore` only follows writes made through a client in
 * its own process. So in this package a shard of the index is a shard of
 * the data too (co-located).
 */

import { APPS_ROOT, ORGS_ROOT } from "../world.ts";
import type { Arch } from "./omnibar.ts";

export type Engine = "fts5" | "es" | "neo4j";

export interface NodeSpec {
  /** Unique within the strategy. */
  id: string;
  engine: Engine;
  /** The apps whose records it holds; null: every app. */
  apps: string[] | null;
  /** The places whose records it holds; null: every place. */
  places: string[] | null;
  /** What the rig sends it. */
  patterns: string[];
}

export const STRATEGIES = [
  "S-shared",
  "S-app",
  "S-engine",
  "S-shard2",
  "S-shard4",
] as const satisfies readonly Arch[];
export type StrategyArch = typeof STRATEGIES[number];

/** Which engine each app's index is placed on, under S-engine. */
export function placement(neo4j: boolean): Record<string, Engine> {
  return {
    notes: "fts5",
    tasks: "fts5",
    bookmarks: "fts5",
    contacts: "es",
    events: neo4j ? "neo4j" : "es",
  };
}

const appPatterns = (app: string) => [
  `${ORGS_ROOT}*/*/${app}/**`,
  `${APPS_ROOT}${app}/**`,
];

/** FNV-1a, so a place always lands on the same shard. */
export function shardOf(place: string, n: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < place.length; i++) {
    h ^= place.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % n;
}

export function nodesOf(
  arch: StrategyArch,
  apps: string[],
  places: string[],
  neo4j: boolean,
): NodeSpec[] {
  switch (arch) {
    case "S-shared":
      return [{
        id: "all",
        engine: "fts5",
        apps: null,
        places: null,
        patterns: [`${ORGS_ROOT}**`, `${APPS_ROOT}**`],
      }];
    case "S-app":
      return apps.map((app) => ({
        id: app,
        engine: "fts5",
        apps: [app],
        places: null,
        patterns: appPatterns(app),
      }));
    case "S-engine": {
      const where = placement(neo4j);
      const engines = [...new Set(apps.map((a) => where[a]))];
      return engines.map((engine) => {
        const mine = apps.filter((a) => where[a] === engine);
        return {
          id: engine,
          engine,
          apps: mine,
          places: null,
          patterns: mine.flatMap(appPatterns),
        };
      });
    }
    case "S-shard2":
    case "S-shard4": {
      const n = arch === "S-shard2" ? 2 : 4;
      return Array.from({ length: n }, (_, k) => {
        const mine = places.filter((p) => shardOf(p, n) === k);
        return {
          id: `shard${k + 1}`,
          engine: "fts5" as const,
          apps: null,
          places: mine,
          // Declarations go to every shard: each indexes its own range.
          patterns: [
            ...mine.map((p) => `${ORGS_ROOT}${p}/**`),
            `${APPS_ROOT}**`,
          ],
        };
      });
    }
  }
}
