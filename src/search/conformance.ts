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
 *
 * Ranked orders (`rank.ts`) are an extension a subject declares in
 * `orders`. Every order it does not declare must be refused, never
 * answered in URI order. For the orders it declares, some searches ask
 * with `x-order=…` instead, and then:
 *
 *   - the rows across pages are the floor's rows, each once, in any order
 *     for `relevance`, and for `recent` in the order of the protocol's time
 *     (the `TimeOf` handed to `make`: latest first, none last, ties by URI);
 *   - some pagings write between pages (new records, rewrites, deletes, in
 *     scope and out of it), and then every steady row (it matched before the
 *     first page and nothing wrote its URI until the last) is answered
 *     exactly once, every other row answered was written during the paging,
 *     and none is answered more often than once plus the writes to it. For
 *     `recent` the steady rows also keep their order.
 *
 * Records then carry a time (`at`) that `TimeOf` reads and `TextOf` leaves
 * out; the draws for ranking come from a stream of their own, so a run
 * without `orders` asks exactly what it asked before.
 *
 * ## The cursor slot
 *
 * Every page of a search asked with a `limit` ends with a cursor slot,
 * `[locator, { next }]`, and its locator is the search itself, to be read
 * again for the next page. Whatever else it carries (`cursor`, `x-after`),
 * it keeps, on every page, the last one too:
 *
 *   - the path as it was asked: the template or the glob, hole for hole,
 *     never the literal prefix it was resolved to;
 *   - `search`, as it was asked;
 *   - `x-search.index`, the index the page was answered under: the one
 *     the reader named; or, when the reader named none and the subject
 *     answered under a default index (`ConformanceOptions.index`), that
 *     index's name, so the reader learns the contract and the next page
 *     is asked under it. A subject with no default names none.
 */

import type { Output } from "@bandeira-tech/b3nd-core/types";
import {
  AFTER_PARAM,
  INDEX_PARAM,
  ORDER_PARAM,
  SEARCH_ORDERS,
  type SearchOrder,
} from "./locator.ts";
import {
  jsonText,
  matches,
  parseSearch,
  type TextOf,
  type TimeOf,
} from "./text.ts";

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
  /**
   * The ranked orders the subject answers (`x-order`). Each one not named
   * here must be refused. Default: none, the floor only.
   */
  orders?: SearchOrder[];
  /**
   * Reads of several searches at once, as an omnibar asks: each holds 2 to
   * 7 locators (most often the same words under different scopes, at times
   * one locator twice), each paged with its own limit, the next read
   * holding the next page of each still paging. Every locator must answer
   * what it answers alone. Default 12; drawn from a stream of their own,
   * so the searches above ask what they asked before.
   */
  batches?: number;
  /**
   * The index the subject answers a search under when the search names
   * none (`declaredSearch` with `unnamed: { as }`, say): every cursor slot
   * must then name it in `x-search.index`. Default: none, and the cursor
   * slot of a search that named no index must name none either.
   */
  index?: string;
}

/** The template every record of the corpus is written under. */
export const CORPUS_TEMPLATE = "mutable://app/orgs/{org}/{account}/notes/{id}";

// Words that share starts, carry accents and change case, so that prefix,
// folding and "every word" are all exercised. Exported for the tests that
// pin how each folds (`light.test.ts`).
export const VOCABULARY = [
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

/**
 * Check a cursor slot's locator against the search it answers: see "The
 * cursor slot". `unnamed` is the index a search naming none is answered
 * under, or null.
 */
function checkCursor(
  asked: string,
  cursor: string,
  unnamed: string | null,
): void {
  const [askedPath, askedQuery = ""] = asked.split("?");
  const [path, query = ""] = cursor.split("?");
  const was = new URLSearchParams(askedQuery);
  if (!was.has("search")) return;
  const is = new URLSearchParams(query);
  if (path !== askedPath) {
    throw new Error(
      `${asked} answered a cursor slot that does not keep the path it was asked with: ${cursor}`,
    );
  }
  if (is.get("search") !== was.get("search")) {
    throw new Error(
      `${asked} answered a cursor slot that does not keep its search: ${cursor}`,
    );
  }
  const index = was.get(INDEX_PARAM) ?? unnamed;
  if (is.get(INDEX_PARAM) !== index || is.getAll(INDEX_PARAM).length > 1) {
    throw new Error(
      `${asked} answered a cursor slot that names ${
        is.getAll(INDEX_PARAM).join(" and ") || "no index"
      } in ${INDEX_PARAM}, where the page was answered under ${
        index ?? "none"
      }: ${cursor}`,
    );
  }
}

/** The URIs of a listing answer: URIs, or `[uri, payload]` rows. */
function urisOf(
  answer: unknown,
  locator: string,
  rows: "uris" | "records",
  unnamed: string | null,
): {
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
    checkCursor(locator, slot[0], unnamed);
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

const decoder = new TextDecoder();

/** A payload as the value it holds: JSON bytes are read. */
function valueOf(payload: unknown): unknown {
  if (!(payload instanceof Uint8Array)) return payload;
  try {
    return JSON.parse(decoder.decode(payload));
  } catch {
    return undefined;
  }
}

/** The time a corpus record carries in `at`, or null. */
const corpusTime: TimeOf = (_uri, payload) => {
  const value = valueOf(payload) as { at?: unknown } | null | undefined;
  return typeof value?.at === "number" ? value.at : null;
};

/** Times drawn for records: few, so that ties are common. */
const TIMES = [-5, 0, 1.5, 7, 7, 30, 1_700_000_000_000, 1e21];

/** Run the check. Throws on the first wrong answer. */
export async function searchConformance(
  make: (textOf: TextOf, timeOf: TimeOf) => Promise<SearchSubject>,
  options: ConformanceOptions = {},
): Promise<{ searches: number; found: number }> {
  const seed = options.seed ?? 1;
  const random = prng(seed);
  const pick = <T>(list: readonly T[]): T =>
    list[Math.floor(random() * list.length)];
  // Draws for ranked orders: their own stream, so the floor's do not move.
  const orders = options.orders ?? [];
  const ranking = prng(seed ^ 0x5bd1e995);
  const fail = (message: string): never => {
    throw new Error(`search conformance (seed ${seed}): ${message}`);
  };
  for (const order of orders) {
    if (!SEARCH_ORDERS.includes(order)) fail(`${order} is not an order`);
  }
  const unnamed = options.index ?? null;

  // A sealed record has no text, whatever its payload holds. The time a
  // record carries is not its text.
  const textOf: TextOf = (uri, payload) => {
    if (uri.endsWith("-sealed")) return null;
    const value = valueOf(payload);
    if (
      value !== null && typeof value === "object" && !Array.isArray(value) &&
      "at" in value
    ) {
      const { at: _at, ...rest } = value as Record<string, unknown>;
      return jsonText(uri, rest);
    }
    return jsonText(uri, payload);
  };
  const timeOf = corpusTime;
  const subject = await make(textOf, timeOf);
  /** A payload with a time when ranked orders are checked. */
  const timed = (payload: Record<string, unknown>) => {
    if (orders.length === 0 || ranking() < 0.15) return payload;
    return { ...payload, at: TIMES[Math.floor(ranking() * TIMES.length)] };
  };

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
    const payload = timed(
      random() < 0.2
        ? { title: sentence(), n: Math.floor(random() * 3000) }
        : { title: sentence(), body: sentence(), tags: [pick(VOCABULARY)] },
    );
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
        const payload = timed({ title: sentence() });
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

  /**
   * Writes landing between two pages of a search: a few new records, a few
   * rewritten, a few deleted, anywhere in the corpus. The URIs written.
   */
  const writeAmid = async (): Promise<string[]> => {
    const draw = <T>(list: readonly T[]): T =>
      list[Math.floor(ranking() * list.length)];
    const say = () =>
      Array.from(
        { length: 1 + Math.floor(ranking() * 4) },
        () => draw(VOCABULARY),
      ).join(" ");
    const batch = new Map<string, unknown>();
    for (let i = Math.floor(ranking() * 3); i > 0; i--) {
      const uri = `mutable://app/orgs/${draw(orgs)}/${draw(accounts)}/notes/w${
        Math.floor(ranking() * 1000)
      }`;
      batch.set(uri, timed({ title: say() }));
    }
    const held = [...truth.keys()];
    for (let i = Math.floor(ranking() * 3); i > 0 && held.length > 0; i--) {
      batch.set(draw(held), timed({ title: say() }));
    }
    for (let i = Math.floor(ranking() * 2); i > 0 && held.length > 0; i--) {
      batch.set(draw(held), null);
    }
    const outputs: Output[] = [...batch.entries()];
    if (outputs.length === 0) return [];
    await subject.write(outputs);
    for (const [uri, payload] of outputs) {
      if (payload === null) truth.delete(uri);
      else truth.set(uri, payload);
    }
    return outputs.map(([uri]) => uri);
  };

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
    // A ranked order, at times, from the stream of its own.
    const order: SearchOrder | null = orders.length > 0 && ranking() < 0.5
      ? orders[Math.floor(ranking() * orders.length)]
      : null;
    const amid = order !== null && limit !== undefined && ranking() < 0.5;
    const asking = order === null
      ? locator
      : `${locator}&${ORDER_PARAM}=${order}`;
    /** How many times each URI was written while this search paged. */
    const touched = new Map<string, number>();
    const got: string[] = [];
    let at: string | null = asking;
    for (let page = 0; at !== null; page++) {
      if (page > expected.length + touched.size + 2) {
        fail(`${asking} does not stop paging`);
      }
      if (page > 0 && amid) {
        for (const uri of await writeAmid()) {
          touched.set(uri, (touched.get(uri) ?? 0) + 1);
        }
      }
      const [[, answer]] = await subject.read([at]);
      let shaped: ReturnType<typeof urisOf>;
      try {
        shaped = urisOf(answer, at, rows, unnamed);
      } catch (e) {
        return fail((e as Error).message);
      }
      const { uris, next } = shaped;
      if (limit !== undefined && uris.length > limit) {
        fail(`${at} answered ${uris.length} rows for limit=${limit}`);
      }
      if (order !== null && next !== null && next !== undefined) {
        const query = new URLSearchParams(next.split("?")[1] ?? "");
        if (
          query.get(ORDER_PARAM) !== order || !query.has(AFTER_PARAM) ||
          query.get("cursor") !== uris[uris.length - 1]
        ) {
          fail(`${at} answered a cursor that is not its last row: ${next}`);
        }
      }
      got.push(...uris);
      at = limit === undefined ? null : (next ?? null);
    }
    const steady = expected.filter((uri) => !touched.has(uri));
    const missing = steady.filter((uri) => !got.includes(uri));
    const extra = got.filter((uri) =>
      !expected.includes(uri) && !touched.has(uri)
    );
    const twice = got.filter((uri, i) =>
      got.indexOf(uri) !== i &&
      got.filter((u) => u === uri).length > 1 + (touched.get(uri) ?? 0)
    );
    if (missing.length || extra.length || twice.length) {
      fail(
        `${asking}\n  missing ${JSON.stringify(missing)}\n  extra ${
          JSON.stringify(extra)
        }\n  twice ${JSON.stringify(twice)}${
          touched.size > 0
            ? `\n  written while paging ${JSON.stringify([...touched.keys()])}`
            : ""
        }`,
      );
    }
    if (order !== "relevance") {
      // URI order, or the protocol's time; among steady rows when writes
      // landed between pages.
      const shown = got.filter((uri) => !touched.has(uri));
      const time = (uri: string) => timeOf(uri, truth.get(uri));
      for (let i = 1; i < shown.length; i++) {
        const [a, b] = [shown[i - 1], shown[i]];
        const before = order === null ? compare(a, b) < 0 : (() => {
          const [x, y] = [time(a), time(b)];
          if (x !== y) return y === null || (x !== null && x > y);
          return compare(a, b) < 0;
        })();
        if (!before) {
          fail(`${asking} answered out of order at ${JSON.stringify(b)}`);
        }
      }
    }
    found += got.length;
  }

  // Batches: several searches in one read, each paged on its own.
  const batching = prng(seed ^ 0x2545f491);
  const draw = <T>(list: readonly T[]): T =>
    list[Math.floor(batching() * list.length)];
  const askWords = () =>
    Array.from({ length: 1 + Math.floor(batching() * 2) }, () => {
      const word = draw(VOCABULARY);
      return word.slice(0, 1 + Math.floor(batching() * word.length));
    }).join(" ");
  for (let b = 0; b < (options.batches ?? 12); b++) {
    const shared = batching() < 0.7 ? askWords() : null;
    const asks: {
      first: string;
      rows: "uris" | "records";
      expected: string[];
      got: string[];
    }[] = [];
    for (let k = 2 + Math.floor(batching() * 6); k > 0; k--) {
      if (asks.length > 0 && batching() < 0.1) {
        const again = asks[Math.floor(batching() * asks.length)];
        asks.push({ ...again, got: [] });
        continue;
      }
      const search = shared ?? askWords();
      const org = batching() < 0.8 ? draw(orgs) : undefined;
      const account = batching() < 0.6 ? draw(accounts) : undefined;
      const glob = options.globs && org !== undefined && batching() < 0.2;
      const base = glob
        ? `mutable://app/orgs/${org}/**?fn=find&format=uris`
        : CORPUS_TEMPLATE.replace("{org}", org ?? "{org}").replace(
          "{account}",
          account ?? "{account}",
        ) + "?fn=find";
      const inScope = (uri: string) => {
        if (glob) return uri.startsWith(`mutable://app/orgs/${org}/`);
        const m = /^mutable:\/\/app\/orgs\/([^/]+)\/([^/]+)\/notes\/([^/]+)$/
          .exec(uri);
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
      const rows = batching() < 0.3 ? "records" : "uris";
      const shaped = glob
        ? (rows === "uris" ? base : base.replace("&format=uris", ""))
        : (rows === "uris" ? base : `${base}&format=records`);
      asks.push({
        first: `${shaped}&search=${encodeURIComponent(search)}&limit=${
          1 + Math.floor(batching() * 4)
        }`,
        rows,
        expected,
        got: [],
      });
    }
    let next: (string | null)[] = asks.map((a) => a.first);
    for (let round = 0; next.some((at) => at !== null); round++) {
      if (round > 200) fail(`a batch does not stop paging: ${asks[0].first}`);
      const at = next.flatMap((locator, i) =>
        locator === null ? [] : [{ locator, i }]
      );
      const answers = await subject.read(at.map((a) => a.locator));
      next = asks.map(() => null);
      at.forEach(({ locator, i }, j) => {
        if (!Array.isArray(answers[j])) {
          fail(`a batch answered nothing in the place of ${locator}`);
        }
        let shaped: ReturnType<typeof urisOf>;
        try {
          shaped = urisOf(answers[j][1], locator, asks[i].rows, unnamed);
        } catch (e) {
          return fail(`in a batch: ${(e as Error).message}`);
        }
        asks[i].got.push(...shaped.uris);
        next[i] = shaped.next ?? null;
      });
    }
    for (const { first, expected, got } of asks) {
      if (got.join("\n") !== expected.join("\n")) {
        fail(
          `${first}, in a batch of ${asks.length}:\n  answered ${
            JSON.stringify(got)
          }\n  expected ${JSON.stringify(expected)}`,
        );
      }
      found += got.length;
    }
  }

  // Refusals: a search with no words, and one with too many; an order no
  // search knows, and each order the subject does not declare.
  const refusals = [
    "search=",
    "search=%20%20%2C%2C%20",
    `search=${encodeURIComponent("a b c d e f g h i")}`,
    `search=ana&${ORDER_PARAM}=nearest`,
    ...SEARCH_ORDERS.filter((order) => !orders.includes(order)).map(
      (order) => `search=ana&${ORDER_PARAM}=${order}`,
    ),
  ];
  for (const query of refusals) {
    const locator = `${
      CORPUS_TEMPLATE.replace("{org}", "acme")
    }?fn=find&${query}`;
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
