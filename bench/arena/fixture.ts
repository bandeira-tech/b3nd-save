/**
 * Words, names, dates and the people of the arena: one seeded generator
 * that the driver uses to build the corpus and the typists' queries.
 * Neutral shapes only: syllable words, made-up names, 2026 dates.
 */

export type Rand = () => number;

export function prng(seed: number): Rand {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ONSETS = ["", "b", "c", "d", "f", "g", "l", "m", "n", "p", "r", "s"]
  .concat(["t", "v", "br", "tr", "pl", "st", "ch"]);
const VOWELS = ["a", "e", "i", "o", "u", "ai", "ou"];
const CODAS = ["", "", "", "n", "r", "s", "l", "m"];

/** Accented spellings some names take, so folding is exercised. */
const ACCENTS: Record<string, string> = { a: "á", e: "é", o: "ô", u: "ü" };

export interface Words {
  rand: Rand;
  topic(): string;
  person(): string;
  sentence(n: number): string;
  date(): string;
  start(): string;
  names: string[];
  topics: string[];
  pick<T>(xs: T[]): T;
  int(lo: number, hi: number): number;
}

function zipf(list: string[], exponent: number, rand: Rand): () => string {
  const cumulative: number[] = [];
  list.map((_, i) => 1 / Math.pow(i + 1, exponent))
    .reduce((sum, w, i) => (cumulative[i] = sum + w), 0);
  const total = cumulative[cumulative.length - 1];
  return () => {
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

const pad = (n: number, width: number) => String(n).padStart(width, "0");

export function makeWords(seed: number): Words {
  const rand = prng(seed);
  const syllables = (n: number) => {
    let word = "";
    for (let i = 0; i < n; i++) {
      word += ONSETS[Math.floor(rand() * ONSETS.length)] +
        VOWELS[Math.floor(rand() * VOWELS.length)] +
        CODAS[Math.floor(rand() * CODAS.length)];
    }
    return word;
  };
  const topicSet = new Set<string>();
  while (topicSet.size < 20_000) {
    const word = syllables(1 + Math.floor(rand() * 4));
    if (word.length >= 2) topicSet.add(word);
  }
  const nameSet = new Set<string>();
  while (nameSet.size < 400) {
    let name = syllables(2 + Math.floor(rand() * 2));
    if (name.length < 4) continue;
    // One name in eight carries an accent on its last vowel.
    if (rand() < 0.125) {
      const i = Math.max(
        ...Object.keys(ACCENTS).map((v) => name.lastIndexOf(v)),
      );
      if (i > 0) name = name.slice(0, i) + ACCENTS[name[i]] + name.slice(i + 1);
    }
    nameSet.add(name[0].toUpperCase() + name.slice(1));
  }
  const topics = [...topicSet];
  const names = [...nameSet];
  const topic = zipf(topics, 1.05, rand);
  const person = zipf(names, 0.9, rand);
  return {
    rand,
    topics,
    names,
    topic,
    person,
    sentence: (n) => Array.from({ length: n }, topic).join(" "),
    date: () =>
      `2026-${pad(1 + Math.floor(rand() * 12), 2)}-${
        pad(1 + Math.floor(rand() * 28), 2)
      }`,
    start: () =>
      `${pad(7 + Math.floor(rand() * 12), 2)}:${
        pad(Math.floor(rand() * 4) * 15, 2)
      }`,
    pick: (xs) => xs[Math.floor(rand() * xs.length)],
    int: (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1)),
  };
}

export { pad };
