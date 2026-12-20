/**
 * @module
 * One check every way of answering `?search=` must pass: a random corpus,
 * written, partly rewritten and partly deleted, then random searches under random
 * templates, paged with random limits, each compared with what `matches`
 * says the answer is. The answer must be exact: nothing missing, nothing
 * extra, nothing twice, in ascending code-point order of URI.
 *
 *     await searchConformance(async (textOf) => {
 *       const node = makeMyNode(textOf);
 *       return { write: (o) => node.receive(o).then(() => {}), read: (l) => node.read(l) };
 *     });
 *
 * A failure throws with the seed, the locator and the difference, so it can
 * be replayed with `{ seed }`.
 */

import type { Output } from "@bandeira-tech/b3nd-core/types";
import { jsonText, matches, parseSearch, type TextOf } from "./text.ts";

/** What the check needs from the thing under test. */
export interface SearchSubject {
  /** Store these records, and whatever the subject keeps to find them. */
  write(outputs: Output[]): Promise<void>;
  /** Read locators, `?search=` ones among them. */
  read(locators: string[]): Promise<Output[]>;
}

export interface ConformanceOptions {
  /** Seed of the run; a failure names it. */
  seed?: number;
  /** Records in the corpus. */
  records?: number;
  /** Searches asked. */
  searches?: number;
  /** Also ask `**?fn=find&format=uris` glob locators, not only templates. */
  globs?: boolean;
  /** Rewrite part of the corpus with new text before searching. */
  rewrite?: boolean;
  /**
   * Delete part of the corpus before searching, by writing `[uri, null]`,
   * the delete of `receive`. What was deleted must stop being found.
   */
  deletes?: boolean;
}

/** The template every record of the corpus is written under. */
export const CORPUS_TEMPLATE = "mutable://app/orgs/{org}/{account}/notes/{id}";

// Words that share starts, carry accents and change case, so that prefix,
// folding and "every word" are all exercised.
const VOCABULARY = [
  "Ana",
  "anais",
  "Anatomia",
  "José",
  "jose",
  "JOSEFINA",
  "dentist",
  "dente",
  "dental",
  "Tuesday",
  "terça",
  "Terra",
  "café",
  "cafeteria",
  "São",
  "Paulo",
  "paula",
  "2026",
  "20",
  "ﬁle",
  "file",
  "naïve",
  "Ünïcödé",
  "x",
  "receipt",
  "recibo",
];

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

/** The URIs of a listing answer: URIs, or `[uri, payload]` rows. */
function urisOf(answer: unknown, locator: string, rows: "uris" | "records"): {
  uris: string[];
  next: string | null | undefined;
} {
  if (!Array.isArray(answer)) {
    throw new Error(`${locator} was not answered with a list`);
  }
  const paged = new URLSearchParams(locator.split("?")[1] ?? "").has("limit");
  let next: string | null | undefined = undefined;
  let found = answer;
  if (paged) {
    const slot = answer[answer.length - 1];
    if (
      !Array.isArray(slot) || typeof slot[0] !== "string" ||
      slot[1] === null || typeof slot[1] !== "object" ||
      !("next" in slot[1])
    ) {
      throw new Error(`${locator} asked for a page and has no cursor slot`);
    }
    next = slot[1].next === null ? null : slot[0];
    found = answer.slice(0, -1);
  }
  // A search changes which rows come back, never their shape.
  const uris = found.map((row) => {
    if (rows === "uris" && typeof row === "string") return row;
    if (
      rows === "records" && Array.isArray(row) && row.length === 2 &&
      typeof row[0] === "string"
    ) return row[0];
    throw new Error(
      `${locator} answered ${JSON.stringify(row)} where it asked for ${rows}`,
    );
  });
  return { uris, next };
}

function compare(a: string, b: string): number {
  // Code-point order, which is not JavaScript's UTF-16 order.
  const x = Array.from(a);
  const y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/** Run the check. Throws on the first wrong answer. */
export async function searchConformance(
  make: (textOf: TextOf) => Promise<SearchSubject>,
  options: ConformanceOptions = {},
): Promise<{ searches: number; found: number }> {
  const seed = options.seed ?? 1;
  const random = prng(seed);
  const pick = <T>(list: readonly T[]): T =>
    list[Math.floor(random() * list.length)];
  const fail = (message: string): never => {
    throw new Error(`search conformance (seed ${seed}): ${message}`);
  };

  // A sealed record has no text, whatever its payload holds.
  const textOf: TextOf = (uri, payload) =>
    uri.endsWith("-sealed") ? null : jsonText(uri, payload);
  const subject = await make(textOf);

  const orgs = ["acme", "beta", "c"];
  const accounts = ["u1", "u2", "u10", "u_9"];
  const sentence = () =>
    Array.from({ length: 1 + Math.floor(random() * 6) }, () => pick(VOCABULARY))
      .join(pick([" ", ", ", "-", ". ", "/"]));
  const truth = new Map<string, unknown>();
  const records: Output[] = [];
  const count = options.records ?? 160;
  for (let i = 0; i < count; i++) {
    const id = `${Math.floor(random() * 1000)}${
      random() < 0.05 ? "-sealed" : ""
    }`;
    const uri = `mutable://app/orgs/${pick(orgs)}/${
      pick(accounts)
    }/notes/${id}`;
    const payload = random() < 0.2
      ? { title: sentence(), n: Math.floor(random() * 3000) }
      : { title: sentence(), body: sentence(), tags: [pick(VOCABULARY)] };
    records.push([uri, payload]);
    truth.set(uri, payload);
  }
  // Near the corpus but outside every template asked: must never be found.
  const outside: Output[] = [
    ["mutable://app/orgs/acme/u1/notes", { title: "Ana dentist" }],
    ["mutable://app/orgs/acme/u1/notesx/1", { title: "Ana dentist" }],
    ["mutable://app/orgs/acme/u1/notes/1/deeper", { title: "Ana dentist" }],
    ["mutable://app/orgsx/acme/u1/notes/1", { title: "Ana dentist" }],
  ];
  await subject.write([...records, ...outside]);

  if (options.rewrite ?? true) {
    // New text for a third of what was written: what it said before must
    // stop finding it, and what it says now must find it.
    const again: Output[] = [];
    for (const uri of truth.keys()) {
      if (random() < 0.33) {
        const payload = { title: sentence() };
        again.push([uri, payload]);
        truth.set(uri, payload);
      }
    }
    await subject.write(again);
  }

  if (options.deletes ?? true) {
    const gone: Output[] = [];
    for (const uri of [...truth.keys()]) {
      if (random() < 0.1) {
        gone.push([uri, null]);
        truth.delete(uri);
      }
    }
    await subject.write(gone);
  }

  let found = 0;
  const asked = options.searches ?? 120;
  for (let n = 0; n < asked; n++) {
    const words = Array.from(
      { length: 1 + Math.floor(random() * 3) },
      () => {
        const word = pick(VOCABULARY);
        // Ask with a start of a word, written in another case at times.
        const cut = word.slice(0, 1 + Math.floor(random() * word.length));
        return random() < 0.3 ? cut.toUpperCase() : cut;
      },
    );
    const search = words.join(" ");
    const org = random() < 0.5 ? pick(orgs) : undefined;
    const account = random() < 0.4 ? pick(accounts) : undefined;
    const glob = options.globs && random() < 0.3 && org !== undefined;
    const base = glob
      ? `mutable://app/orgs/${org}/**?fn=find&format=uris`
      : CORPUS_TEMPLATE.replace("{org}", org ?? "{org}").replace(
        "{account}",
        account ?? "{account}",
      ) + "?fn=find";
    const inScope = (uri: string) => {
      const m = /^mutable:\/\/app\/orgs\/([^/]+)\/([^/]+)\/notes\/([^/]+)$/
        .exec(uri);
      if (glob) {
        return uri.startsWith(`mutable://app/orgs/${org}/`);
      }
      return m !== null && (org === undefined || m[1] === org) &&
        (account === undefined || m[2] === account);
    };
    const parsed = parseSearch(search);
    const expected = [...truth.entries(), ...outside]
      .filter(([uri, payload]) => {
        if (!inScope(uri)) return false;
        const text = textOf(uri, payload);
        return text !== null && matches(text, parsed);
      })
      .map(([uri]) => uri)
      .sort(compare);

    // Ask for records at times: a template with format=records, a glob
    // listing without format=uris.
    const rows = random() < 0.25 ? "records" : "uris";
    const shaped = glob
      ? (rows === "uris" ? base : base.replace("&format=uris", ""))
      : (rows === "uris" ? base : `${base}&format=records`);
    const limit = random() < 0.5 ? undefined : 1 + Math.floor(random() * 7);
    const locator = `${shaped}&search=${encodeURIComponent(search)}${
      limit === undefined ? "" : `&limit=${limit}`
    }`;
    const got: string[] = [];
    let at: string | null = locator;
    for (let page = 0; at !== null; page++) {
      if (page > expected.length + 2) fail(`${locator} does not stop paging`);
      const [[, answer]] = await subject.read([at]);
      let shaped: ReturnType<typeof urisOf>;
      try {
        shaped = urisOf(answer, at, rows);
      } catch (e) {
        return fail((e as Error).message);
      }
      const { uris, next } = shaped;
      if (limit !== undefined && uris.length > limit) {
        fail(`${at} answered ${uris.length} rows for limit=${limit}`);
      }
      got.push(...uris);
      at = limit === undefined ? null : (next ?? null);
    }
    const missing = expected.filter((uri) => !got.includes(uri));
    const extra = got.filter((uri) => !expected.includes(uri));
    const twice = got.filter((uri, i) => got.indexOf(uri) !== i);
    if (missing.length || extra.length || twice.length) {
      fail(
        `${locator}\n  missing ${JSON.stringify(missing)}\n  extra ${
          JSON.stringify(extra)
        }\n  twice ${JSON.stringify(twice)}`,
      );
    }
    for (let i = 1; i < got.length; i++) {
      if (compare(got[i - 1], got[i]) >= 0) {
        fail(`${locator} answered out of order at ${JSON.stringify(got[i])}`);
      }
    }
    found += got.length;
  }

  // Refusals: a search with no words, and one with too many.
  for (const bad of ["", "  ,, ", "a b c d e f g h i"]) {
    const locator = `${
      CORPUS_TEMPLATE.replace("{org}", "acme")
    }?fn=find&search=${encodeURIComponent(bad)}`;
    let refused = false;
    try {
      await subject.read([locator]);
    } catch {
      refused = true;
    }
    if (!refused) fail(`${locator} was answered; it must be refused`);
  }
  return { searches: asked, found };
}
