/**
 * Writes the world to disk for every process to read: one seed file per
 * app (records and their leaves), the membership list A's apps load into
 * their own tables, and the grants B's door holds. Returns what was
 * written, which the driver keeps as the truth.
 */

import type { AppEntry } from "../apps/registry.ts";
import {
  APPS_ROOT,
  ORGS_ROOT,
  placeRoot,
  type SeedRecord,
  seedRecords,
  type World,
} from "../world.ts";
import type { Grants } from "../b/door.ts";

export async function writeSeed(
  dir: string,
  world: World,
  apps: AppEntry[],
  now: number,
  file = (app: string) => `seed-${app}.jsonl`,
): Promise<SeedRecord[]> {
  const all: SeedRecord[] = [];
  for (const e of apps) {
    const lines: string[] = [];
    for (const r of seedRecords(world, e.model, now)) {
      all.push(r);
      lines.push(JSON.stringify(r));
    }
    await Deno.writeTextFile(
      `${dir}/${file(e.model.name)}`,
      lines.join("\n") + "\n",
    );
  }
  return all;
}

export async function writeMembers(dir: string, world: World): Promise<string> {
  const path = `${dir}/members.json`;
  await Deno.writeTextFile(
    path,
    JSON.stringify(
      world.people.map((p) => ({ token: p.token, places: p.places })),
    ),
  );
  return path;
}

/** Each person reads and writes their places, and searches every app's index. */
export async function writeGrants(
  dir: string,
  world: World,
  apps: AppEntry[],
): Promise<string> {
  const indexes = apps.map((e) =>
    `${e.declaration.name}@${e.declaration.version}`
  );
  const grants: Grants = {};
  for (const p of world.people) {
    const roots = p.places.map(placeRoot);
    grants[p.token] = { roots, indexes, writes: roots };
  }
  // Each app's own key writes its declarations.
  for (const e of apps) {
    grants[`tk-app-${e.model.name}`] = {
      roots: [`${APPS_ROOT}${e.model.name}/`],
      indexes: [],
      writes: [`${APPS_ROOT}${e.model.name}/`],
    };
  }
  // B-routed's rig reaches each app's node with a key of its own.
  grants["tk-rig"] = {
    roots: [ORGS_ROOT, APPS_ROOT],
    indexes,
    writes: [ORGS_ROOT, APPS_ROOT],
  };
  // The apps' fold writer rewrites listing folds in every place.
  grants["tk-folder"] = { roots: [], indexes: [], writes: [ORGS_ROOT] };
  const path = `${dir}/grants.json`;
  await Deno.writeTextFile(path, JSON.stringify(grants));
  return path;
}
