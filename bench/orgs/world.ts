/**
 * The orgs of the bench: how many records each holds, and the records
 * themselves, generated the same way wherever they are asked for (the host
 * that seeds a node, the driver that checks what a node holds).
 *
 * Skew, by tier (the share of orgs, and the records of each, jittered
 * uniformly from 0.5x to 1.5x):
 *
 *   large   1 %  (at least one org)  20,000 records
 *   medium  4 %                       2,000
 *   small  20 %                         200
 *   tiny   75 %                          20
 *
 * A mean of about 335 records per org: 100 orgs hold about 34 thousand,
 * 1,000 about 335 thousand, 5,000 about 1.7 million; the large 1 % hold
 * 60 % of every record. Records spread over five generic apps (notes,
 * tasks, contacts, events, bookmarks), JSON with syllable words and
 * made-up names from the arena's generator.
 */

import { makeWords, pad, prng, type Rand } from "../arena/fixture.ts";

export const ORGS = "mutable://orgs/";
export const APPS = [
  "notes",
  "tasks",
  "contacts",
  "events",
  "bookmarks",
] as const;

export type Tier = "large" | "medium" | "small" | "tiny";
export const TIERS: { tier: Tier; share: number; records: number }[] = [
  { tier: "large", share: 0.01, records: 20_000 },
  { tier: "medium", share: 0.04, records: 2_000 },
  { tier: "small", share: 0.20, records: 200 },
  { tier: "tiny", share: 0.75, records: 20 },
];

export interface Org {
  id: string;
  tier: Tier;
  /** Records it is seeded with. */
  records: number;
  seed: number;
}

export const orgId = (i: number) => `o${pad(i, 5)}`;
export const scopeOf = (org: string) => `${ORGS}${org}/`;

/** FNV-1a, 32 bits: the hash every layout routes by. */
export function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** `n` orgs with the skew above, the same for the same `n` and `seed`. */
export function orgsOf(n: number, seed = 7): Org[] {
  const rand = prng(seed * 7919 + n);
  const tiers: Tier[] = [];
  let left = n;
  for (const t of TIERS.slice(0, -1)) {
    const k = Math.max(t.tier === "large" ? 1 : 0, Math.round(t.share * n));
    for (let i = 0; i < k && left > 0; i++, left--) tiers.push(t.tier);
  }
  while (left-- > 0) tiers.push("tiny");
  // Shuffle, so a large org is not always first.
  for (let i = tiers.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [tiers[i], tiers[j]] = [tiers[j], tiers[i]];
  }
  return tiers.map((tier, i) => {
    const base = TIERS.find((t) => t.tier === tier)!.records;
    return {
      id: orgId(i + 1),
      tier,
      records: Math.max(1, Math.round(base * (0.5 + rand()))),
      seed: 1 + Math.floor(rand() * 2 ** 30),
    };
  });
}

// ── records ──────────────────────────────────────────────────────────

const WORDS = makeWords(1);

function zipfOver(list: string[], exponent: number) {
  const cumulative: number[] = [];
  list.map((_, i) => 1 / Math.pow(i + 1, exponent))
    .reduce((sum, w, i) => (cumulative[i] = sum + w), 0);
  const total = cumulative[cumulative.length - 1];
  return (rand: Rand) => {
    const x = rand() * total;
    let lo = 0;
    let hi = cumulative.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumulative[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    return list[lo];
  };
}
const topic = zipfOver(WORDS.topics, 1.05);
const person = zipfOver(WORDS.names, 0.9);
const sentence = (rand: Rand, n: number) =>
  Array.from({ length: n }, () => topic(rand)).join(" ");
const date = (rand: Rand) =>
  `2026-${pad(1 + Math.floor(rand() * 12), 2)}-${
    pad(1 + Math.floor(rand() * 28), 2)
  }`;

/** The URI of an org's record `k`. */
export function uriOf(org: string, k: number): string {
  return `${ORGS}${org}/${APPS[k % APPS.length]}/r${pad(k, 6)}`;
}

/** Record `k` of an org, as JSON. `extra` is added to its text. */
export function recordOf(
  org: { id: string; seed: number },
  k: number,
  extra = "",
): unknown {
  const rand = prng(org.seed * 31 + k);
  const app = APPS[k % APPS.length];
  const tail = extra ? ` ${extra}` : "";
  switch (app) {
    case "notes":
      return { title: sentence(rand, 3) + tail, body: sentence(rand, 12) };
    case "tasks":
      return {
        title: sentence(rand, 4) + tail,
        due: date(rand),
        done: rand() < 0.4,
      };
    case "contacts":
      return {
        name: `${person(rand)} ${person(rand)}`,
        note: sentence(rand, 3) + tail,
      };
    case "events":
      return {
        title: sentence(rand, 3) + tail,
        date: date(rand),
        with: person(rand),
      };
    case "bookmarks":
      return {
        title: sentence(rand, 4) + tail,
        url: `https://example.test/${topic(rand)}`,
      };
  }
}

const encoder = new TextEncoder();
export const bytesOf = (value: unknown) =>
  encoder.encode(JSON.stringify(value));

/** Records `from` to `to` (exclusive) of an org, as outputs. */
export function outputsOf(
  org: { id: string; seed: number },
  from: number,
  to: number,
): [string, Uint8Array][] {
  const out: [string, Uint8Array][] = [];
  for (let k = from; k < to; k++) {
    out.push([uriOf(org.id, k), bytesOf(recordOf(org, k))]);
  }
  return out;
}

/** A search word as a reader types it: a common topic, a name, a prefix. */
export function queryWord(rand: Rand): string {
  const x = rand();
  if (x < 0.15) return person(rand).toLowerCase();
  const w = topic(rand);
  if (x < 0.35 && w.length > 4) return w.slice(0, 3);
  return w;
}

/** A search for `word` under one org's scope, rows answered. */
export const searchOf = (org: string, word: string, limit = 10) =>
  `${scopeOf(org)}**?fn=find&search=${encodeURIComponent(word)}&limit=${limit}`;
