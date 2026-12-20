/**
 * What the apps wrote to the b3nd node before the run: their records as
 * the bytes each app encodes, the leaves beside them, a listing fold at
 * each collection that repeats its children, and each app's declaration.
 */
import type { Output } from "@bandeira-tech/b3nd-core/types";
import { APPS, LATE_APPS } from "../apps/registry.ts";
import type { AppEntry } from "../apps/registry.ts";
import type { Fields } from "../apps/model.ts";
import { APPS_ROOT, foldUri, recordUri, type SeedRecord } from "../world.ts";

const enc = new TextEncoder();

export const declarationUri = (e: AppEntry) =>
  `${APPS_ROOT}${e.model.name}/indexes/${e.declaration.name}/${e.declaration.version}`;

export const declarationOutput = (e: AppEntry): Output => [
  declarationUri(e),
  enc.encode(JSON.stringify(e.declaration)),
];

/** The outputs one seed record makes. */
export function recordOutputs(e: AppEntry, r: SeedRecord): Output[] {
  const uri = recordUri(r.place, r.app, r.id);
  const out: Output[] = [[uri, e.model.encode(r.fields)]];
  for (const s of r.siblings ?? []) {
    out.push([uri + s.suffix, enc.encode(s.json)]);
  }
  return out;
}

/** A listing fold: every child of a collection, again, in one leaf. */
export const foldOutput = (
  place: string,
  app: string,
  children: [string, Fields][],
): Output => [
  foldUri(place, app),
  enc.encode(JSON.stringify({ children: Object.fromEntries(children) })),
];

export async function* seedOutputs(
  dir: string,
  size: number,
  only: string[] | null,
  places: Set<string> | null,
): AsyncGenerator<Output[]> {
  let batch: Output[] = [];
  for (const e of [...APPS, ...LATE_APPS]) {
    if (only !== null && !only.includes(e.model.name)) continue;
    const path = `${dir}/seed-${e.model.name}.jsonl`;
    const text = await Deno.readTextFile(path).catch(() => null);
    if (text === null) continue;
    batch.push(declarationOutput(e));
    const folds = new Map<string, [string, Fields][]>();
    for (const line of text.split("\n")) {
      if (!line) continue;
      const r = JSON.parse(line) as SeedRecord;
      if (places !== null && !places.has(r.place)) continue;
      batch.push(...recordOutputs(e, r));
      const f = folds.get(r.place) ?? [];
      f.push([r.id, r.fields]);
      folds.set(r.place, f);
      if (batch.length >= size) {
        yield batch;
        batch = [];
      }
    }
    for (const [place, children] of folds) {
      batch.push(foldOutput(place, e.model.name, children));
    }
  }
  if (batch.length) yield batch;
}
