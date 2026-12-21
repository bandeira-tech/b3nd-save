/**
 * A generic fixture for the Durable Object measure: places, each holding
 * notes, tasks, contacts, events and bookmarks, written as JSON. Seeded and
 * pure, so the object that writes it and the driver that types against it
 * agree on every word without sending the records twice.
 *
 *     mutable://app/places/p07/notes/n000123
 *
 * Words are drawn from a vocabulary of made-up words by a Zipf law, so a
 * few words are in most records and most words in few, as in real text.
 * Names, cities and dates come from lists of their own.
 */

export const ROOT = "mutable://app/places/";

/** Records per place at scale 1, by kind. */
export const PER_PLACE: Record<string, number> = {
  notes: 120,
  tasks: 100,
  contacts: 80,
  events: 60,
  bookmarks: 40,
};

/** Places in every fixture; a typist searches the first 2 to 20. */
export const PLACES = 20;

export function placeRoot(place: number): string {
  return `${ROOT}p${String(place).padStart(2, "0")}/`;
}

function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ONSETS = [
  "b",
  "br",
  "c",
  "ch",
  "d",
  "f",
  "g",
  "gr",
  "h",
  "j",
  "k",
  "l",
  "m",
  "n",
  "p",
  "pl",
  "r",
  "s",
  "st",
  "t",
  "tr",
  "v",
  "w",
  "z",
];
const NUCLEI = ["a", "e", "i", "o", "u", "ai", "ou", "ea"];
const CODAS = ["", "", "n", "r", "s", "l", "m", "t", "nd", "rk"];

/** The vocabulary: made-up words, most frequent first. */
export const VOCABULARY: string[] = (() => {
  const r = prng(7);
  const out = new Set<string>();
  while (out.size < 6000) {
    const syllables = 1 + Math.floor(r() * 3);
    let w = "";
    for (let i = 0; i < syllables; i++) {
      w += ONSETS[Math.floor(r() * ONSETS.length)] +
        NUCLEI[Math.floor(r() * NUCLEI.length)] +
        CODAS[Math.floor(r() * CODAS.length)];
    }
    if (w.length >= 3) out.add(w);
  }
  return [...out];
})();

const FIRST = Array.from(
  { length: 240 },
  (_, i) => cap(VOCABULARY[3000 + i * 3]),
);
const LAST = Array.from(
  { length: 360 },
  (_, i) => cap(VOCABULARY[3001 + i * 7]),
);
const CITIES = Array.from(
  { length: 60 },
  (_, i) => cap(VOCABULARY[5000 + i * 11]),
);
const STATUS = ["open", "doing", "blocked", "done"];

function cap(w: string): string {
  return w[0].toUpperCase() + w.slice(1);
}

/** Cumulative Zipf weights over the vocabulary (s = 1.05). */
const ZIPF: Float64Array = (() => {
  const c = new Float64Array(VOCABULARY.length);
  let sum = 0;
  for (let i = 0; i < c.length; i++) {
    sum += 1 / Math.pow(i + 1, 1.05);
    c[i] = sum;
  }
  for (let i = 0; i < c.length; i++) c[i] /= sum;
  return c;
})();

function zipf(r: () => number): string {
  const x = r();
  let lo = 0;
  let hi = ZIPF.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ZIPF[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return VOCABULARY[lo];
}

function sentence(r: () => number, n: number): string {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(zipf(r));
  return out.join(" ");
}

function pick<T>(r: () => number, list: readonly T[]): T {
  return list[Math.floor(r() * list.length)];
}

function date(r: () => number): string {
  const y = r() < 0.6 ? 2026 : 2025;
  const m = 1 + Math.floor(r() * 12);
  const d = 1 + Math.floor(r() * 28);
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function person(r: () => number): string {
  return `${pick(r, FIRST)} ${pick(r, LAST)}`;
}

function record(kind: string, r: () => number): Record<string, unknown> {
  switch (kind) {
    case "notes":
      return {
        title: sentence(r, 3 + Math.floor(r() * 4)),
        body: sentence(r, 20 + Math.floor(r() * 60)) + " " + person(r),
        updated: date(r),
      };
    case "tasks":
      return {
        title: sentence(r, 3 + Math.floor(r() * 5)),
        status: pick(r, STATUS),
        due: date(r),
        owner: person(r),
        notes: sentence(r, Math.floor(r() * 15)),
      };
    case "contacts": {
      const first = pick(r, FIRST);
      const last = pick(r, LAST);
      return {
        name: `${first} ${last}`,
        email: `${first}.${last}@example.com`.toLowerCase(),
        phone: `+1 555 ${1000 + Math.floor(r() * 9000)}`,
        company: cap(zipf(r)) + " " + cap(zipf(r)),
        city: pick(r, CITIES),
        notes: sentence(r, Math.floor(r() * 12)),
      };
    }
    case "events":
      return {
        title: sentence(r, 2 + Math.floor(r() * 4)),
        date: date(r),
        location: pick(r, CITIES),
        attendees: Array.from(
          { length: 1 + Math.floor(r() * 4) },
          () => person(r),
        ),
        notes: sentence(r, Math.floor(r() * 20)),
      };
    default:
      return {
        title: sentence(r, 2 + Math.floor(r() * 6)),
        url: `https://example.com/${zipf(r)}/${zipf(r)}`,
        tags: Array.from({ length: Math.floor(r() * 4) }, () => zipf(r)),
      };
  }
}

/** One record of the fixture: its URI and its JSON. */
export interface FixtureRecord {
  uri: string;
  value: Record<string, unknown>;
}

/** Records of one place, at `scale`: the same every time for one seed. */
export function placeRecords(
  place: number,
  scale: number,
  seed: number,
): FixtureRecord[] {
  const r = prng(seed * 1000 + place);
  const out: FixtureRecord[] = [];
  for (const [kind, n] of Object.entries(PER_PLACE)) {
    for (let i = 0; i < n * scale; i++) {
      out.push({
        uri: `${placeRoot(place)}${kind}/${kind[0]}${
          String(i).padStart(6, "0")
        }`,
        value: record(kind, r),
      });
    }
  }
  return out;
}

/**
 * A token that is one record's alone, as an id written into its text is:
 * 20 letters and digits, one word to a search, from the record's URI.
 */
export function idToken(uri: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < uri.length; i++) {
    const ch = uri.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  const part = (h: number) => (h >>> 0).toString(36).padStart(7, "0");
  const a = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  const b = Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  return (part(h1) + part(h2) + part(a ^ b)).slice(0, 20);
}

/**
 * What a typist types, in four roles: a person's last name, a dense word
 * (in most notes), a rarer word, and two words (a topic, then a name).
 */
export function queries(): Record<string, string> {
  return {
    name: LAST[17],
    dense: VOCABULARY[2],
    rare: VOCABULARY[1800],
    two: `${VOCABULARY[40]} ${LAST[5]}`,
  };
}
