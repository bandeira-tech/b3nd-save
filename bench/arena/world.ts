/**
 * The arena's world: orgs, people, the places each person reaches, and the
 * records each app holds there. Built from one seed, so every process that
 * reads the seed files sees the same world.
 *
 * A place is a space in an org: a person's own (`o01/u07`) or a team's
 * (`o01/t3`). Under architecture B a place is a root,
 * `mutable://arena/orgs/o01/u07/`, and an app's records sit at
 * `<root><app>/<id>`.
 */

import { makeWords, pad, type Words } from "./fixture.ts";
import type { AppModel, Fields } from "./apps/model.ts";

export const ORGS_ROOT = "mutable://arena/orgs/";
export const APPS_ROOT = "mutable://arena/apps/";
/** The leaf at each collection that repeats its children: a listing fold. */
export const FOLD = "_fold";

export const placeRoot = (place: string) => `${ORGS_ROOT}${place}/`;
export const recordUri = (place: string, app: string, id: string) =>
  `${placeRoot(place)}${app}/${id}`;
export const foldUri = (place: string, app: string) =>
  `${placeRoot(place)}${app}/${FOLD}`;

export interface Person {
  /** `o01/u07`. */
  who: string;
  token: string;
  /** Places this person reaches; the first is their own. */
  places: string[];
  /** Set for the people who type in the omnibar. */
  typist?: "typical" | "heavy";
}

export interface SeedSibling {
  suffix: string;
  /** The leaf's JSON, as text: A keeps it in a column, B as bytes. */
  json: string;
}

export interface SeedRecord {
  app: string;
  place: string;
  id: string;
  fields: Fields;
  siblings?: SeedSibling[];
}

export interface Knobs {
  /** Orgs = 2 × scale. Everything else per org is fixed. */
  scale: number;
  seed: number;
}

export type SpaceKind = "tenant" | "member" | "team";

export const USERS_PER_ORG = 40;
export const TEAMS_PER_ORG = 6;

export const idPrefix = (app: string) => app[0];
export const makeId = (app: string, n: number) =>
  `${idPrefix(app)}${pad(n, 6)}`;

export interface World {
  words: Words;
  orgs: string[];
  people: Person[];
  /** Every space, with what kind it is. */
  spaces: { place: string; kind: SpaceKind }[];
}

export function buildWorld(knobs: Knobs): World {
  const words = makeWords(knobs.seed);
  const orgs = Array.from(
    { length: 2 * knobs.scale },
    (_, i) => `o${pad(i + 1, 2)}`,
  );
  const people: Person[] = [];
  const spaces: World["spaces"] = [];
  for (const org of orgs) {
    const teams = Array.from(
      { length: TEAMS_PER_ORG },
      (_, i) => `${org}/t${i + 1}`,
    );
    for (const t of teams) spaces.push({ place: t, kind: "team" });
    for (let u = 1; u <= USERS_PER_ORG; u++) {
      const who = `${org}/u${pad(u, 2)}`;
      spaces.push({ place: who, kind: u === 1 ? "tenant" : "member" });
      let places: string[];
      let typist: Person["typist"];
      if (u === 4) {
        // The heavy reach: own, every team, 13 colleagues: 20 places.
        const colleagues = [1, ...Array.from({ length: 12 }, (_, i) => i + 5)]
          .map((c) => `${org}/u${pad(c, 2)}`);
        places = [who, ...teams, ...colleagues];
        typist = "heavy";
      } else {
        const n = u === 1 ? 3 : u === 2 ? 1 : u === 3 ? 5 : words.int(1, 5);
        const shuffled = [...teams].sort(() => words.rand() - 0.5);
        places = [who, ...shuffled.slice(0, n)];
        typist = u <= 3 ? "typical" : undefined;
      }
      people.push({ who, token: `tk-${org}-u${pad(u, 2)}`, places, typist });
    }
    // The freshness probe writes and searches its own place only.
    const probe = `${org}/probe`;
    spaces.push({ place: probe, kind: "member" });
    people.push({ who: probe, token: `tk-${org}-probe`, places: [probe] });
  }
  return { words, orgs, people, spaces };
}

/** The seed records of one app across every space. */
export function* seedRecords(
  world: World,
  model: AppModel,
  now: number,
): Generator<SeedRecord> {
  const w = world.words;
  for (const { place, kind } of world.spaces) {
    if (place.endsWith("/probe")) continue;
    const n = model.sizes[kind];
    for (let i = 1; i <= n; i++) {
      const id = makeId(model.name, i);
      const fields = model.make(w, now - w.int(0, 90 * 86_400_000));
      const siblings = model.siblings?.(w, id).map((s) => ({
        suffix: s.suffix,
        json: new TextDecoder().decode(s.payload),
      }));
      yield { app: model.name, place, id, fields, siblings };
    }
  }
}
