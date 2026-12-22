/**
 * @module
 * What an app may count on from any node, whatever it is built on.
 *
 * An app that moves from one backend to another keeps its URIs, its
 * payloads and its workflows; what it needs is that the node behind them
 * behaves the same. This check asks a node, through `receive`, `read` and
 * `observe` alone, one **clause** at a time, and reports which hold. It
 * never looks below the node, so it reads the same over a store in this
 * process, a rig, or a client of a node elsewhere.
 *
 * It reports and does not judge: a node is free not to hold a clause (a
 * filesystem cannot keep a value at a directory's own name). An app names
 * the clauses it needs and `unmet` says which of them this node lacks.
 *
 * `receive` promises nothing about settlement, so nothing here is read
 * from what it returns: every write is confirmed by reading, for up to
 * `stepMs`. A node that settles late holds the clause; one that never
 * does fails it.
 */

import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { compareCodePoints } from "../order.ts";

/** A node to check. */
export interface NodeSubject {
  node: Pick<ProtocolInterfaceNode, "receive" | "read" | "observe">;
  /** Everything is written below this; ends in "/". Nothing else may be. */
  root: string;
  /** The payload the node takes for these bytes. */
  pack(bytes: Uint8Array): unknown;
  /** The bytes of a payload the node answered. */
  unpack(payload: unknown): Uint8Array | Promise<Uint8Array>;
  /** How long a clause waits for what it wrote to be there to read. */
  stepMs: number;
  /**
   * Make what the node is built on fail from now on, for good; null when
   * the subject cannot, and then the `fail.*` clauses do not hold.
   */
  fail: (() => void) | null;
}

/** Each clause, and what it says. */
export const NODE_CLAUSES = {
  "point.write": "a written record is read back, byte for byte",
  "point.miss": "a URI nothing was written to answers undefined",
  "point.rewrite": "writing a URI again replaces its record",
  "point.delete": "null deletes; deleting what is not there harms nothing",
  "point.empty": "an empty payload is a record, not a miss",
  "point.large": "a record of 1 MiB is read back whole",
  "point.own": "changing the bytes handed in or out changes no record",
  "batch.slots":
    "a read answers one slot per locator, in order, misses and repeats too",
  "batch.many": "300 records in one receive, and in one read",
  "batch.order": "outputs of one receive on one URI apply in order",
  "batch.apart": "an output the node refuses leaves its neighbours to land",
  "batch.together": "40 receives at once all land",
  "batch.whole": "no read sees part of what one receive wrote",
  "address.marks": "spaces and punctuation in a URI are part of its name",
  "address.case": "URIs that differ in case are different records",
  "address.unicode": "a URI is its code points: nothing is normalized",
  "address.long": "a URI of 1,000 characters",
  "address.nested": "a record and a record below its own URI both exist",
  "list.shallow": "fn=ls lists the records directly under a prefix only",
  "list.deep": "fn=find lists every record under a prefix",
  "list.count": "fn=count counts what fn=ls lists",
  "list.long": "listings under a prefix of 300 characters",
  "list.none": "a prefix with nothing under it lists nothing",
  "list.literal": "a prefix is literal: _ and % match themselves only",
  "list.order": "sortBy=uri is code point order, both ways",
  "list.pages": "pages followed by their slots give every record once",
  "list.moving":
    "records deleted and added behind a page neither hide nor repeat others",
  "fail.read": "a record that cannot be read is not answered as a miss",
  "fail.list": "fn=ls that cannot be done is not answered as an empty list",
  "fail.deep": "fn=find that cannot be done is not answered as an empty list",
  "fail.count": "fn=count that cannot be done is not answered as 0",
  "observe.write": "a write is named to an observer of its prefix",
  "observe.delete": "a deletion is named to an observer of its prefix",
  "observe.scope": "an observer is told of nothing outside its pattern",
  "observe.stop": "aborting ends the observation",
} as const;

export type NodeClause = keyof typeof NODE_CLAUSES;

export interface ClauseReport {
  clause: NodeClause;
  holds: boolean;
  /** What went against it; absent when it holds. */
  against?: string;
  ms: number;
}

/** The clauses of `needs` that `report` does not show to hold. */
export function unmet(
  report: readonly ClauseReport[],
  needs: readonly NodeClause[],
): NodeClause[] {
  const held = new Set(report.filter((r) => r.holds).map((r) => r.clause));
  return needs.filter((n) => !held.has(n));
}

const utf8 = new TextEncoder();
const short = (uri: string) =>
  uri.length > 80 ? `${uri.slice(0, 60)}… (${uri.length})` : uri;
const show = (uris: readonly string[]) =>
  `[${uris.slice(0, 6).map(short).join(", ")}${
    uris.length > 6 ? `, … ${uris.length} in all` : ""
  }]`;

function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** One clause's own corner of the node. */
class Place {
  constructor(private readonly s: NodeSubject, readonly at: string) {}

  uri(tail: string): string {
    return this.at + tail;
  }

  send(changes: readonly (readonly [string, Uint8Array | null])[]) {
    return this.s.node.receive(
      changes.map(([uri, bytes]) =>
        [uri, bytes === null ? null : this.s.pack(bytes)] as Output
      ),
    );
  }

  /** Records whose text is their own URI. */
  sendAll(uris: readonly string[]) {
    return this.send(uris.map((u) => [u, utf8.encode(u)] as const));
  }

  async get(uris: readonly string[]): Promise<(Uint8Array | undefined)[]> {
    const rows = await this.s.node.read([...uris]);
    if (rows.length !== uris.length) {
      throw new Error(`${uris.length} locators, ${rows.length} slots`);
    }
    const out: (Uint8Array | undefined)[] = [];
    for (let i = 0; i < rows.length; i++) {
      if (rows[i][0] !== uris[i]) {
        throw new Error(
          `slot ${i} is ${short(rows[i][0])}, not ${short(uris[i])}`,
        );
      }
      const payload = rows[i][1];
      out.push(
        payload === undefined ? undefined : await this.s.unpack(payload),
      );
    }
    return out;
  }

  /** Try `look` until it does not throw, for up to `stepMs`. */
  async settles<T>(look: () => Promise<T>): Promise<T> {
    const until = Date.now() + this.s.stepMs;
    for (let wait = 5;; wait = Math.min(wait * 2, 250)) {
      try {
        return await look();
      } catch (e) {
        if (Date.now() + wait > until) throw e;
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  /** Each URI holds exactly these bytes (undefined: nothing). */
  holds(
    want: readonly (readonly [string, Uint8Array | undefined])[],
  ): Promise<void> {
    return this.settles(async () => {
      const got = await this.get(want.map(([u]) => u));
      want.forEach(([uri, bytes], i) => {
        const g = got[i];
        if (bytes === undefined ? g === undefined : g && same(g, bytes)) return;
        const said = (b?: Uint8Array) =>
          b
            ? `"${short(new TextDecoder().decode(b.slice(0, 200)))}"`
            : "nothing";
        throw new Error(
          `${short(uri)} holds ${said(g)}, not ${said(bytes)}`,
        );
      });
    });
  }

  holdsAll(uris: readonly string[]): Promise<void> {
    return this.holds(uris.map((u) => [u, utf8.encode(u)] as const));
  }

  /** The rows of one listing, and the locator of its next page. */
  async page(
    locator: string,
  ): Promise<{ uris: string[]; next: string | null }> {
    const [slot] = await this.s.node.read([locator]);
    const answer = slot?.[1];
    if (!Array.isArray(answer)) {
      throw new Error(`${short(locator)} answered no list`);
    }
    if (!locator.includes("limit=")) {
      return { uris: answer as string[], next: null };
    }
    const last = answer[answer.length - 1] as [string, { next?: unknown }];
    if (!Array.isArray(last) || typeof last[0] !== "string") {
      throw new Error(`a page of ${short(locator)} ends in no cursor slot`);
    }
    return {
      uris: answer.slice(0, -1) as string[],
      next: last[1]?.next === null ? null : last[0],
    };
  }

  async count(locator: string): Promise<unknown> {
    return (await this.s.node.read([locator]))[0]?.[1];
  }

  /** A listing gives exactly `want`; in this order when `ordered`. */
  lists(
    locator: string,
    want: readonly string[],
    ordered = false,
  ): Promise<void> {
    return this.settles(async () => {
      const { uris } = await this.page(locator);
      const by = (l: readonly string[]) =>
        ordered ? [...l] : [...l].sort(compareCodePoints);
      const got = by(uris), exp = by(want);
      if (got.length === exp.length && got.every((u, i) => u === exp[i])) {
        return;
      }
      throw new Error(
        `${short(locator)} gave ${show(got)}, not ${show(exp)}`,
      );
    });
  }

  watch(pattern: string): Watch {
    return new Watch(this.s, pattern);
  }
}

/** An observer, and every URI it has been told of. */
class Watch {
  readonly told = new Set<string>();
  readonly stop = new AbortController();
  readonly done: Promise<void>;
  failure: unknown = null;
  constructor(s: NodeSubject, pattern: string) {
    this.done = (async () => {
      try {
        for await (
          const batch of s.node.observe([pattern], this.stop.signal)
        ) {
          for (const uri of batch) this.told.add(uri);
        }
      } catch (e) {
        if (!this.stop.signal.aborted) this.failure = e;
      }
    })();
  }

  check(uri: string): void {
    if (this.failure !== null) throw this.failure;
    if (!this.told.has(uri)) {
      throw new Error(`the observer was not told of ${short(uri)}`);
    }
  }

  /** Listening: what is written from here on should be named. */
  async ready(p: Place, uri: string): Promise<void> {
    await p.settles(async () => {
      await p.sendAll([uri]);
      await new Promise((r) => setTimeout(r, 5));
      this.check(uri);
    });
  }
}

const TREE = ["a", "b", "c/1", "c/2", "c/d/e/f", "z"];
const PAGED = Array.from(
  { length: 37 },
  (_, i) => `${i % 3 === 0 ? `deep/${i % 4}/` : ""}r${i}`,
);
/** In code point order; UTF-16 order puts the last before the one before. */
const ORDERED = ["-", "10", "2", "Z", "_", "a", "é", "～", "😀"];

/** Follow a listing's slots to its end. */
async function follow(
  p: Place,
  locator: string,
  between: (page: number, uris: string[]) => Promise<void>,
): Promise<string[]> {
  const got: string[] = [];
  let next: string | null = locator;
  for (let n = 0; next !== null; n++) {
    if (n > 40) throw new Error(`${short(locator)}: the pages do not end`);
    const page: { uris: string[]; next: string | null } = await p.page(next);
    got.push(...page.uris);
    next = page.next;
    if (next !== null) await between(n, page.uris);
  }
  return got;
}

function once(got: readonly string[], want: readonly string[]): void {
  const missing = want.filter((u) => !got.includes(u));
  const twice = got.filter((u, i) => got.indexOf(u) !== i);
  if (missing.length > 0) throw new Error(`pages skipped ${show(missing)}`);
  if (twice.length > 0) throw new Error(`pages repeated ${show(twice)}`);
}

type FailClause = Extract<NodeClause, `fail.${string}`>;

/** Asked once the medium fails; `r` was there to read before it did. */
const FAILS: Record<FailClause, (at: string, r: string) => string> = {
  "fail.read": (_at, r) => r,
  "fail.list": (at) => `${at}*?fn=ls&format=uris`,
  "fail.deep": (at) => `${at}**?fn=find&format=uris`,
  "fail.count": (at) => `${at}*?fn=count`,
};

/** Throws when a node whose medium fails answers as if nothing were there. */
async function saysSo(s: NodeSubject, locator: string): Promise<void> {
  let answer: unknown;
  try {
    const [slot] = await s.node.read([locator]);
    answer = slot?.[1];
  } catch {
    return;
  }
  if (
    answer === undefined || answer === null || answer === 0 ||
    (Array.isArray(answer) && answer.length === 0)
  ) {
    throw new Error(
      `${short(locator)} answered ${
        JSON.stringify(answer) ?? "undefined"
      } while its medium was failing`,
    );
  }
}

const CHECKS: Record<
  Exclude<NodeClause, FailClause>,
  (p: Place) => Promise<void>
> = {
  "point.write": async (p) => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    await p.send([[p.uri("r"), all]]);
    await p.holds([[p.uri("r"), all]]);
  },
  "point.miss": (p) => p.holds([[p.uri("nothing"), undefined]]),
  "point.rewrite": async (p) => {
    const r = p.uri("r");
    await p.send([[r, utf8.encode("a longer first text")]]);
    await p.holds([[r, utf8.encode("a longer first text")]]);
    await p.send([[r, utf8.encode("second")]]);
    await p.holds([[r, utf8.encode("second")]]);
  },
  "point.delete": async (p) => {
    const [a, b, c] = ["a", "b", "c"].map((t) => p.uri(t));
    await p.sendAll([a, b]);
    await p.holdsAll([a, b]);
    await p.send([[a, null], [c, null]]);
    await p.holds([[a, undefined], [b, utf8.encode(b)], [c, undefined]]);
    await p.lists(`${p.at}*?fn=ls&format=uris`, [b]);
  },
  "point.empty": async (p) => {
    await p.send([[p.uri("r"), new Uint8Array(0)]]);
    await p.holds([[p.uri("r"), new Uint8Array(0)]]);
  },
  "point.large": async (p) => {
    const big = Uint8Array.from({ length: 1 << 20 }, (_, i) => (i * 31) >> 3);
    await p.send([[p.uri("r"), big]]);
    await p.holds([[p.uri("r"), big]]);
  },
  "point.own": async (p) => {
    const mine = utf8.encode("as written");
    const r = p.uri("r");
    await p.send([[r, mine]]);
    await p.holds([[r, utf8.encode("as written")]]);
    mine.fill(0);
    await p.holds([[r, utf8.encode("as written")]]);
    (await p.get([r]))[0]?.fill(0);
    await p.holds([[r, utf8.encode("as written")]]);
  },
  "batch.slots": async (p) => {
    const [a, b, no] = ["a", "b", "no"].map((t) => p.uri(t));
    await p.sendAll([a, b]);
    const it = (u: string) => [u, utf8.encode(u)] as const;
    await p.holds([it(b), [no, undefined], it(a), it(b), [no, undefined]]);
  },
  "batch.many": async (p) => {
    const uris = Array.from({ length: 300 }, (_, i) => p.uri(`r${i}`));
    await p.sendAll(uris);
    await p.holdsAll(uris);
  },
  "batch.order": async (p) => {
    const [a, b, c] = ["a", "b", "c"].map((t) => p.uri(t));
    const [one, two] = [utf8.encode("one"), utf8.encode("two")];
    await p.send([[b, one], [c, one]]);
    await p.holds([[b, one], [c, one]]);
    await p.send([[a, one], [a, two], [b, null], [b, two], [c, two], [
      c,
      null,
    ]]);
    await p.holds([[a, two], [b, two], [c, undefined]]);
  },
  "batch.apart": async (p) => {
    const r = p.uri("r");
    await p.send([["", utf8.encode("no URI")], [r, utf8.encode(r)]]);
    await p.holdsAll([r]);
  },
  "batch.together": async (p) => {
    const uris = Array.from({ length: 40 }, (_, i) => p.uri(`r${i}`));
    await Promise.all(uris.map((u) => p.sendAll([u])));
    await p.holdsAll(uris);
  },
  "batch.whole": async (p) => {
    const uris = Array.from({ length: 8 }, (_, i) => p.uri(`r${i}`));
    const at = (n: number) => uris.map((u) => [u, Uint8Array.of(n)] as const);
    await p.send(at(0));
    await p.holds(at(0));
    let writing = true;
    const writes = (async () => {
      for (let n = 1; n <= 25; n++) await p.send(at(n));
    })().finally(() => writing = false);
    try {
      do {
        const got = (await p.get(uris)).map((b) => b?.[0]);
        if (new Set(got).size > 1) {
          throw new Error(`one read saw writes ${[...new Set(got)]} mixed`);
        }
        await new Promise((r) => setTimeout(r, 0));
      } while (writing);
    } finally {
      await writes;
    }
    await p.holds(at(25));
  },
  "address.marks": async (p) => {
    const uris = [
      "a b",
      "100%",
      "a%2Fb",
      "a+b",
      "a#b",
      "a&b=c",
      "it's",
      'q"q',
      "a\\b",
      "[x]",
      "{y}",
      "~t",
      "a:b",
      "a@b",
      "a;b,c",
      "<k>",
      "$1",
    ].map((t) => p.uri(t));
    await p.sendAll(uris);
    await p.holdsAll(uris);
    await p.lists(`${p.at}*?fn=ls&format=uris`, uris);
  },
  "address.case": async (p) => {
    const uris = ["Ana", "ana", "ANA"].map((t) => p.uri(t));
    await p.sendAll(uris);
    await p.holdsAll(uris);
    await p.lists(`${p.at}*?fn=ls&format=uris`, uris);
  },
  "address.unicode": async (p) => {
    // The same letter composed and not, a mark, a letter off the BMP.
    const uris = ["caf\u00e9", "cafe\u0301", "日本", "😀"].map((t) => p.uri(t));
    await p.sendAll(uris);
    await p.holdsAll(uris);
    await p.lists(`${p.at}*?fn=ls&format=uris`, uris);
  },
  "address.long": async (p) => {
    // In segments of 100, so no one name is long.
    const uri = p.uri(`${"s".repeat(99)}/`.repeat(10)).slice(0, 999) + "r";
    await p.sendAll([uri]);
    await p.holdsAll([uri]);
    await p.lists(`${p.at}**?fn=find&format=uris`, [uri]);
  },
  "address.nested": async (p) => {
    const uris = ["r", "r/below", "r/below/that"].map((t) => p.uri(t));
    await p.sendAll(uris);
    await p.holdsAll(uris);
  },
  "list.shallow": async (p) => {
    const uris = TREE.map((t) => p.uri(t));
    await p.sendAll(uris);
    await p.holdsAll(uris);
    await p.lists(
      `${p.at}*?fn=ls&format=uris`,
      ["a", "b", "z"].map((t) => p.uri(t)),
    );
    await p.lists(
      `${p.at}c/*?fn=ls&format=uris`,
      ["c/1", "c/2"].map((t) => p.uri(t)),
    );
  },
  "list.deep": async (p) => {
    const uris = TREE.map((t) => p.uri(t));
    await p.sendAll(uris);
    await p.lists(`${p.at}**?fn=find&format=uris`, uris);
    await p.lists(
      `${p.at}c/**?fn=find&format=uris`,
      uris.filter((u) => u.startsWith(p.uri("c/"))),
    );
  },
  "list.count": async (p) => {
    await p.sendAll(TREE.map((t) => p.uri(t)));
    await p.settles(async () => {
      const got = await p.count(`${p.at}*?fn=count`);
      if (got !== 3) throw new Error(`counted ${got}, not 3`);
    });
  },
  "list.long": async (p) => {
    const dir = p.uri(`${"s".repeat(49)}/`.repeat(6));
    const uris = [`${dir}a`, `${dir}b`, `${dir}c/d`];
    await p.sendAll([...uris, p.uri("elsewhere")]);
    await p.holdsAll(uris);
    await p.lists(`${dir}*?fn=ls&format=uris`, uris.slice(0, 2));
    await p.lists(`${dir}**?fn=find&format=uris`, uris);
    const got = await p.count(`${dir}*?fn=count`);
    if (got !== 2) throw new Error(`counted ${got}, not 2`);
  },
  "list.none": async (p) => {
    await p.lists(`${p.at}*?fn=ls&format=uris`, []);
    await p.lists(`${p.at}**?fn=find&format=uris`, []);
  },
  "list.literal": async (p) => {
    const uris = ["a_b/1", "aXb/1", "a%b/1", "aYYb/1", "a_bc/1", "a.b/1"]
      .map((t) => p.uri(t));
    await p.sendAll(uris);
    await p.holdsAll(uris);
    for (const dir of ["a_b/", "a%b/", "a.b/"]) {
      const want = [p.uri(`${dir}1`)];
      await p.lists(`${p.uri(dir)}*?fn=ls&format=uris`, want);
      await p.lists(`${p.uri(dir)}**?fn=find&format=uris`, want);
    }
  },
  "list.order": async (p) => {
    const uris = ORDERED.map((t) => p.uri(t));
    await p.sendAll([...uris].reverse());
    const at = `${p.at}**?fn=find&format=uris&sortBy=uri`;
    await p.lists(at, uris, true);
    await p.lists(`${at}&sortOrder=desc`, [...uris].reverse(), true);
  },
  "list.pages": async (p) => {
    const uris = PAGED.map((t) => p.uri(t));
    await p.sendAll(uris);
    await p.holdsAll(uris);
    const at = `${p.at}**?fn=find&format=uris&sortBy=uri`;
    await p.lists(at, uris);
    const got = await follow(p, `${at}&limit=5`, async () => {});
    once(got, uris);
  },
  "list.moving": async (p) => {
    const uris = PAGED.map((t) => p.uri(t));
    await p.sendAll(uris);
    await p.holdsAll(uris);
    const at = `${p.at}**?fn=find&format=uris&sortBy=uri`;
    await p.lists(at, uris);
    const got = await follow(p, `${at}&limit=5`, async (n, page) => {
      // The record the cursor names goes, and the one before it; one that
      // sorts first comes. Uneven, so a page found by counting is off.
      const gone = page.slice(-2);
      const come = p.uri(`-${n}`);
      await p.send([
        ...gone.map((u) => [u, null] as const),
        [come, utf8.encode(come)],
      ]);
      await p.holds([
        ...gone.map((u) => [u, undefined] as const),
        [come, utf8.encode(come)],
      ]);
    });
    once(got, uris);
  },
  "observe.write": async (p) => {
    const w = p.watch(`${p.at}**`);
    try {
      await w.ready(p, p.uri("ready"));
      const uris = ["r", "below/r"].map((t) => p.uri(t));
      await p.sendAll(uris);
      await p.settles(async () => uris.forEach((u) => w.check(u)));
    } finally {
      w.stop.abort();
    }
  },
  "observe.delete": async (p) => {
    const r = p.uri("r");
    await p.sendAll([r]);
    await p.holdsAll([r]);
    const w = p.watch(`${p.at}**`);
    try {
      await w.ready(p, p.uri("ready"));
      w.told.delete(r);
      await p.send([[r, null]]);
      await p.settles(async () => w.check(r));
    } finally {
      w.stop.abort();
    }
  },
  "observe.scope": async (p) => {
    const w = p.watch(`${p.at}in/**`);
    try {
      await w.ready(p, p.uri("in/ready"));
      await p.sendAll([p.uri("out/r"), p.uri("inner/r"), p.uri("in/r")]);
      await p.settles(async () => w.check(p.uri("in/r")));
      const out = [p.uri("out/r"), p.uri("inner/r")]
        .filter((u) => w.told.has(u));
      if (out.length > 0) throw new Error(`told of ${show(out)}`);
    } finally {
      w.stop.abort();
    }
  },
  "observe.stop": async (p) => {
    const w = p.watch(`${p.at}**`);
    await w.ready(p, p.uri("ready"));
    w.stop.abort();
    let ended = false;
    w.done.then(() => ended = true);
    await p.settles(async () => {
      if (!ended) throw new Error("the observation outlived its signal");
    });
  },
};

/**
 * Check each clause of `clauses`, each below a prefix of its own, so they
 * run at once and one that fails spoils no other. The `fail.*` clauses
 * come last, and leave the node of no further use.
 */
export async function nodeConformance(
  subject: NodeSubject,
  clauses: readonly NodeClause[],
): Promise<ClauseReport[]> {
  const report = async (
    clause: NodeClause,
    check: () => Promise<void>,
  ): Promise<ClauseReport> => {
    const t = performance.now();
    try {
      await check();
      return { clause, holds: true, ms: performance.now() - t };
    } catch (e) {
      const against = e instanceof Error ? e.message : String(e);
      return { clause, holds: false, against, ms: performance.now() - t };
    }
  };
  const isFail = (c: NodeClause): c is FailClause => c in FAILS;
  const out = await Promise.all(
    clauses.filter((c) => !isFail(c)).map((clause) =>
      report(clause, () =>
        CHECKS[clause as keyof typeof CHECKS](
          new Place(subject, `${subject.root}${clause}/`),
        ))
    ),
  );
  const fails = clauses.filter(isFail);
  if (fails.length === 0) return out;
  const place = new Place(subject, `${subject.root}fail/`);
  const r = place.uri("r");
  const cannot = subject.fail === null
    ? "the subject cannot make its medium fail"
    : await place.sendAll([r]).then(() => place.holdsAll([r]))
      .then(() => null, (e) => `nothing to fail on: ${e}`);
  if (cannot === null) subject.fail!();
  for (const clause of fails) {
    out.push(
      await report(clause, async () => {
        if (cannot !== null) throw new Error(cannot);
        await saysSo(subject, FAILS[clause](place.at, r));
      }),
    );
  }
  return out;
}
