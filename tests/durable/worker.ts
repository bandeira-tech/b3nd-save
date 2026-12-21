/**
 * The Worker `tests/durable/workerd.ts` runs in `workerd`: SQLite-backed
 * Durable Objects holding `durableSearchNode`, and the checks and measures
 * that drive them. Bundled by esbuild; `cloudflare:workers` is the
 * runtime's own. Not type-checked by Deno (it imports the runtime).
 *
 * Routes (POST, JSON in and out):
 *
 *   - `/conformance/search` `{ seed, prefixes, mode, times }`:
 *     `searchConformance` in a Durable Object, over the node's `receive`
 *     and `read`. `mode` is how the index is kept: `inline`, a write found
 *     by the next read, or `follow`, each read once the follower is caught
 *     up. With `times` the node is given the check's `timeOf` and must
 *     answer `x-order=recent`; without, it has none and must refuse it.
 *   - `/conformance/mount` `{ check, seed, prefixes }`: the checks of
 *     `mount.ts`, an inline index mounted on an operator's own node and
 *     executor (`check`: `node`, `fill`, `conformance`).
 *   - `/conformance/nested` `{}`: what the engine does with a
 *     `transactionSync` inside a `transactionSync`.
 *   - `/conformance/batch` `{ counts, prefixes }`: reads of that many
 *     searches, with the statements the engine refused in each.
 *   - `/conformance/ids` `{ records, prefixes }`: what a read of five
 *     searches by an id of three words costs, with its one-letter word and
 *     without (a measure, not a check).
 *   - `/conformance/observe` `{ seed, rounds, uris, retain }`:
 *     `observeConformance` over the node's journal, in the object.
 *   - `/conformance/cost` `{ prefixes, mode }`: what `cost` is told of
 *     each of a few reads, `x-order=recent` among them, beside what the
 *     object's meter counted during it, with the index kept as `mode`
 *     says.
 *   - `/conformance/rpc` `{ seed, rounds, uris }`: the same check from the
 *     Worker, through the object's RPC stub: `receive`, `read` and
 *     `observe` cross the Durable Object boundary.
 *   - `/long/cap` `{}`: the longest `LIKE` and `GLOB` pattern this SQLite
 *     takes, found by asking.
 *   - `/long/search`, `/long/fill`, `/long/journal`: the checks of
 *     `long.ts` over long addresses, in a Durable Object, each with the
 *     body that check takes.
 *   - `/bench/<name>/<method>` `[...args]`: a method of the `Bench` object
 *     named `<name>` (see `durable-bench.ts`).
 */

// @ts-nocheck: bundled for workerd, which provides `cloudflare:workers`.
import { DurableObject, RpcTarget } from "cloudflare:workers";
import { durableSearchNode } from "../../src/durable/mod.ts";
import { searchConformance } from "../../src/search/conformance.ts";
import { observeConformance } from "../../src/observe/conformance.ts";
import { Bench } from "./durable-bench.ts";
import { longFill, longJournal, longSearch } from "./long.ts";
import { mountCheck, mountConformance, mountFill } from "./mount.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const APP = "mutable://app/";
const JOURNALS = [{
  scope: APP,
  prefix: "mutable://ops/journal/app/",
}];

/** A journal entry as `BYTES_ENTITY` keeps it: the change, as JSON. */
const journalEntry = (change) => ({
  payload: encoder.encode(JSON.stringify({ uri: change.uri, op: change.op })),
});
const changeOf = ([, payload]) => JSON.parse(decoder.decode(payload)).uri;

let made = 0;

/**
 * An object's storage, keeping every statement the engine refuses: at
 * `exec`, or later, when its rows are read. A check hands `refused` back
 * with its report, and the suite asserts it is empty: a statement the
 * engine will not take is never part of how anything here ordinarily
 * runs.
 */
function watched(ctx) {
  const refused = [];
  const fail = (query, e) => {
    refused.push(`${String(e?.message ?? e)}: ${query.slice(0, 120)}`);
    throw e;
  };
  return {
    refused,
    storage: {
      sql: {
        exec(query, ...bindings) {
          let cursor;
          try {
            cursor = ctx.storage.sql.exec(query, ...bindings);
          } catch (e) {
            fail(query, e);
          }
          return {
            toArray() {
              try {
                return cursor.toArray();
              } catch (e) {
                fail(query, e);
              }
            },
            get rowsRead() {
              return cursor.rowsRead;
            },
            get rowsWritten() {
              return cursor.rowsWritten;
            },
          };
        },
      },
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
    },
  };
}

/**
 * A node over fresh tables of `storage`, its index kept as `mode` says:
 * in the write's own transaction (`inline`), or by a follower of the
 * node's journal (`follow`).
 */
function fresh(storage, textOf, timeOf, prefixes, poll, mode) {
  const n = ++made;
  const following = mode === "follow";
  if (!following && mode !== "inline") throw new Error(`no mode: ${mode}`);
  return durableSearchNode({
    storage,
    meter: null,
    cost: null,
    table: `c${n}`,
    index: mode,
    journal: following
      ? {
        journals: JOURNALS,
        entry: journalEntry,
        changeOf,
        retain: 1_000_000,
        limit: 64,
        poll,
      }
      : null,
    search: {
      textOf,
      timeOf,
      scope: [APP],
      table: `c${n}_search`,
      prefixes,
      deadlineMs: 30_000,
    },
    follow: following ? { prefix: APP, batch: 16, retry: 50 } : null,
  });
}

const text = (payload) => decoder.decode(payload);

async function put(node, changes) {
  const results = await node.receive(
    changes.map(([uri, v]) => [uri, v === null ? null : encoder.encode(v)]),
  );
  const refused = results.find((r) => !r.accepted);
  if (refused) throw new Error(`refused: ${refused.error}`);
}

/** Runs the checks inside one object, over its own database. */
export class Conformance extends DurableObject {
  async search({ seed, prefixes, mode, times }) {
    const nodes = [];
    const { storage, refused } = watched(this.ctx);
    try {
      const report = await searchConformance(async (textOf, timeOf) => {
        const d = await fresh(
          storage,
          textOf,
          times ? timeOf : null,
          prefixes,
          5,
          mode,
        );
        nodes.push(d);
        return {
          // The node keeps bytes: values are written as JSON, as the
          // follow tests write them; the suite's `textOf` reads JSON bytes.
          write: async (outputs) => {
            const results = await d.node.receive(
              outputs.map(([uri, payload]) => [
                uri,
                payload === null
                  ? null
                  : encoder.encode(JSON.stringify(payload)),
              ]),
            );
            const refused = results.find((r) => !r.accepted);
            if (refused) throw new Error(`refused: ${refused.error}`);
          },
          // Behind a follower a write is found once it is handed on; in
          // the write's own transaction, by the next read.
          read: async (locators) => {
            await d.follower?.caughtUp();
            return d.node.read(locators);
          },
        };
      }, {
        seed,
        globs: true,
        orders: times ? ["relevance", "recent"] : ["relevance"],
      });
      return { ok: true, ...report, refused };
    } catch (e) {
      return { ok: false, error: String(e?.stack ?? e) };
    } finally {
      for (const d of nodes) await d.stop();
    }
  }

  async observe({ seed, rounds, uris, retain }) {
    let d;
    const { storage, refused } = watched(this.ctx);
    try {
      const report = await observeConformance(async () => {
        const n = ++made;
        d = await durableSearchNode({
          storage,
          meter: null,
          cost: null,
          table: `o${n}`,
          index: "follow",
          journal: {
            journals: JOURNALS,
            entry: journalEntry,
            changeOf,
            retain,
            limit: 8,
            // Only the nudge explains a prompt look.
            poll: 100,
          },
          search: {
            textOf: (_uri, payload) => text(payload),
            timeOf: null,
            scope: [APP],
            table: `o${n}_search`,
            prefixes: [],
            deadlineMs: 30_000,
          },
          follow: { prefix: APP, batch: 16, retry: 50 },
        });
        return {
          node: d.node,
          guarantee: "resumable",
          prefix: APP,
          write: (changes) => put(d.node, changes),
          text,
          // A journal kept whole has no point it lets go of.
          keeps: retain >= 1_000_000 ? undefined : retain,
          stepMs: 10_000,
        };
      }, { seed, rounds, uris });
      return { ok: true, ...report, refused };
    } catch (e) {
      return { ok: false, error: String(e?.stack ?? e) };
    } finally {
      await d?.stop();
    }
  }

  /**
   * What `cost` is told of each read, beside what this object's meter
   * counted while the read ran. One read at a time, nothing else going:
   * then the meter's count is the read's, and the two can be compared.
   * `mode` is how the index is kept (`inline` or `follow`). The index
   * keeps times, and the last reads ask `x-order=recent`: with a limit
   * (the engine's side and the walk of the time index), and without (the
   * engine's side alone).
   */
  async cost({ prefixes, mode }) {
    const following = mode === "follow";
    if (!following && mode !== "inline") throw new Error(`no mode: ${mode}`);
    const n = ++made;
    const metered = { rowsRead: 0, rowsWritten: 0, statements: 0 };
    const told = [];
    const { storage, refused } = watched(this.ctx);
    let d;
    try {
      d = await durableSearchNode({
        storage,
        meter: (c) => {
          metered.rowsRead += c.rowsRead;
          metered.rowsWritten += c.rowsWritten;
          metered.statements++;
        },
        cost: (cost) => told.push(cost),
        table: `k${n}`,
        index: mode,
        journal: following
          ? {
            journals: JOURNALS,
            entry: journalEntry,
            changeOf,
            retain: 1_000_000,
            limit: 64,
            poll: 5,
          }
          : null,
        search: {
          textOf: (_uri, payload) => text(payload),
          // The number a record's URI ends with, later for a higher one;
          // every fifth record has no time.
          timeOf: (uri) => {
            const i = Number(uri.slice(uri.lastIndexOf("/") + 1));
            return i % 5 === 4 ? null : 1_000 + i;
          },
          scope: [APP],
          table: `k${n}_search`,
          prefixes,
          deadlineMs: 30_000,
        },
        follow: following ? { prefix: APP, batch: 16, retry: 50 } : null,
      });
      const outputs = [];
      for (const folder of ["a", "b", "c"]) {
        for (let i = 0; i < 40; i++) {
          outputs.push([
            `${APP}cost/${folder}/${String(i).padStart(2, "0")}`,
            i % 3 === 0 ? "ana dentist" : "ana zed",
          ]);
        }
      }
      for (let at = 0; at < outputs.length; at += 20) {
        await put(d.node, outputs.slice(at, at + 20));
      }
      await d.follower?.caughtUp();
      const at = (folder, query) => `${APP}cost/${folder}/{id}?search=${query}`;
      const reads = [
        [at("a", "dent&limit=5"), at("b", "dent&limit=5"), at("c", "an")],
        [
          at("a", "dent&limit=5&format=records"),
          at("b", "zed&format=records"),
          at("c", "a&limit=3&format=records"),
        ],
        [
          `${APP}cost/a/00`,
          at("a", "zed&limit=2&format=records"),
          at("b", "q"),
        ],
        [at("a", "ana%20dent&x-order=relevance&limit=4&format=records")],
        // Latest first: a word every record holds, done by the walk of the
        // time index; a rarer one beside it, in the same read.
        [
          at("a", "an&x-order=recent&limit=5&format=records"),
          at("b", "dent&x-order=recent&limit=5"),
        ],
        // No limit: every match, from the engine's side alone.
        [at("c", "zed&x-order=recent&format=records")],
      ];
      const out = [];
      for (const locators of reads) {
        told.length = 0;
        metered.rowsRead = metered.rowsWritten = metered.statements = 0;
        const answers = await d.node.read(locators);
        out.push({
          // The URIs each search answered, in the order it answered them
          // (a page with a limit ends with its cursor slot, left out).
          answered: answers.map(([, slot]) =>
            Array.isArray(slot)
              ? slot.filter((row) =>
                typeof row === "string" || row[1] instanceof Uint8Array
              ).map((row) => typeof row === "string" ? row : row[0])
              : null
          ),
          plain: locators.filter((l) => !l.includes("?")).length,
          meter: { ...metered },
          told: told.length,
          cost: told[0],
        });
      }
      return { ok: true, reads: out, refused };
    } catch (e) {
      return { ok: false, error: String(e?.stack ?? e) };
    } finally {
      await d?.stop();
    }
  }

  /**
   * Searches by an id shaped `c-<8 base-36>-<8 hex>`: three words, one of
   * them a single letter that every record holds. One read of five such
   * searches, `limit=4`, asked with all three words and with the
   * one-letter word left out, over `records` records in twenty places:
   * what each read cost.
   */
  async ids({ records, prefixes }) {
    const n = ++made;
    const { storage, refused } = watched(this.ctx);
    const told = [];
    const d = await durableSearchNode({
      storage,
      meter: null,
      cost: (cost) => told.push(cost),
      table: `i${n}`,
      index: "inline",
      journal: null,
      follow: null,
      search: {
        textOf: (_uri, payload) => text(payload),
        timeOf: null,
        scope: [APP],
        table: `i${n}_search`,
        prefixes,
        deadlineMs: 30_000,
      },
    });
    try {
      let seed = 12345;
      const next = () => {
        seed = (seed + 0x6d2b79f5) >>> 0;
        let t = seed;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return (t ^ (t >>> 14)) >>> 0;
      };
      const id = () =>
        `c-${next().toString(36).padStart(8, "0").slice(-8)}-${
          next().toString(16).padStart(8, "0")
        }`;
      const places = 20;
      const per = records / places;
      const known = [];
      for (let p = 0; p < places; p++) {
        const folder = `${APP}ids/p${String(p).padStart(2, "0")}/`;
        for (let at = 0; at < per; at += 200) {
          const outputs = [];
          for (let i = at; i < Math.min(per, at + 200); i++) {
            const one = id();
            if (i === 7) known.push({ folder, id: one });
            outputs.push([`${folder}${one}`, `${one} item ${i % 97} of ${p}`]);
          }
          await put(d.node, outputs);
        }
      }
      const out = [];
      const ask = async (what, locators) => {
        told.length = 0;
        const answers = await d.node.read(locators);
        const cost = told[0];
        out.push({
          what,
          found: answers.reduce((a, [, slot]) => a + slot.length - 1, 0),
          statements: cost.statements,
          statementsRefused: cost.statementsRefused,
          rounds: cost.rounds,
          rowsRead: cost.rowsRead,
          rowsDrained: cost.rowsDrained,
          recordsRead: cost.recordsRead,
          elapsedMs: cost.elapsedMs,
        });
      };
      const words = (one, drop) =>
        encodeURIComponent(drop ? one.slice(2) : one);
      for (const format of ["", "&format=records"]) {
        for (const drop of [false, true]) {
          const which = drop ? "one-letter word dropped" : "all three words";
          // One id, asked of five places: found in one, absent in four.
          const { id: one } = known[0];
          await ask(
            `one id over five places, ${which}${format}`,
            known.slice(0, 5).map(({ folder }) =>
              `${folder}{id}?search=${words(one, drop)}&limit=4${format}`
            ),
          );
          // Five ids, each asked of its own place: every one found.
          await ask(
            `five ids, each in its place, ${which}${format}`,
            known.slice(5, 10).map(({ folder, id: own }) =>
              `${folder}{id}?search=${words(own, drop)}&limit=4${format}`
            ),
          );
          // Five ids asked of everything at once.
          await ask(
            `five ids over all twenty places, ${which}${format}`,
            known.slice(10, 15).map(({ id: own }) =>
              `${APP}ids/{place}/{id}?search=${
                words(own, drop)
              }&limit=4${format}`
            ),
          );
        }
      }
      return { ok: true, records, prefixes, reads: out, refused };
    } catch (e) {
      return { ok: false, error: String(e?.stack ?? e) };
    } finally {
      await d.stop();
    }
  }

  /**
   * The longest pattern `LIKE` and `GLOB` take here, in bytes, and what
   * the engine says of a longer one.
   */
  cap() {
    const sql = this.ctx.storage.sql;
    const refused = (op, n) => {
      try {
        sql.exec(`SELECT ('x' ${op} ?) AS n`, "a".repeat(n)).toArray();
        return null;
      } catch (e) {
        return String(e?.message ?? e);
      }
    };
    const most = (op) => {
      let n = 1;
      while (n < 1000 && refused(op, n + 1) === null) n++;
      return n;
    };
    const like = most("LIKE");
    // The most terms a compound SELECT may hold.
    const compound = (n) => {
      try {
        sql.exec(
          Array.from({ length: n }, () => "SELECT 1 AS n").join(
            " UNION ALL ",
          ),
        ).toArray();
        return null;
      } catch (e) {
        return String(e?.message ?? e);
      }
    };
    let terms = 1;
    while (terms < 1000 && compound(terms + 1) === null) terms++;
    // A VALUES of many rows, and an IN of many values, are not compounds.
    const many = (text) => {
      try {
        sql.exec(text).toArray();
        return null;
      } catch (e) {
        return String(e?.message ?? e);
      }
    };
    return {
      like,
      glob: most("GLOB"),
      refusal: refused("LIKE", like + 1),
      compound: terms,
      compoundRefusal: compound(terms + 1),
      values: many(
        `SELECT count(*) AS n FROM (VALUES ${
          Array.from({ length: 50 }, (_, i) => `(${i})`).join(", ")
        })`,
      ),
      inList: many(
        `SELECT 1 AS n WHERE 1 IN (${
          Array.from({ length: 90 }, (_, i) => i).join(", ")
        })`,
      ),
    };
  }

  /**
   * Reads of `counts` locators each, one search per folder, and for each
   * what `cost` was told, what the object's meter counted, and every
   * statement the engine refused while it ran.
   */
  async batch({ counts, prefixes }) {
    const n = ++made;
    const { storage, refused: refusedStatements } = watched(this.ctx);
    const metered = { rowsRead: 0, statements: 0 };
    const told = [];
    let d;
    try {
      d = await durableSearchNode({
        storage,
        meter: (c) => {
          metered.rowsRead += c.rowsRead;
          metered.statements++;
        },
        cost: (cost) => told.push(cost),
        table: `b${n}`,
        index: "follow",
        journal: {
          journals: JOURNALS,
          entry: journalEntry,
          changeOf,
          retain: 1_000_000,
          limit: 64,
          poll: 5,
        },
        search: {
          textOf: (_uri, payload) => text(payload),
          timeOf: null,
          scope: [APP],
          table: `b${n}_search`,
          prefixes,
          deadlineMs: 30_000,
        },
        follow: { prefix: APP, batch: 64, retry: 50 },
      });
      const folders = Array.from(
        { length: Math.max(...counts) },
        (_, f) => `${APP}batch/f${String(f).padStart(2, "0")}/`,
      );
      for (const folder of folders) {
        await put(
          d.node,
          Array.from({ length: 30 }, (_, i) => [
            `${folder}${String(i).padStart(2, "0")}`,
            i % 3 === 0 ? "ana dentist" : i % 3 === 1 ? "ana zed" : "kilo",
          ]),
        );
      }
      await d.follower.caughtUp();
      const out = [];
      for (const count of counts) {
        for (const query of ["a", "dent", "ana%20zed"]) {
          for (const format of ["", "&format=records"]) {
            const locators = folders.slice(0, count).map((folder) =>
              `${folder}{id}?search=${query}&limit=5${format}`
            );
            told.length = 0;
            refusedStatements.length = 0;
            metered.rowsRead = metered.statements = 0;
            const answers = await d.node.read(locators);
            out.push({
              count,
              query,
              format,
              answered: answers.filter(([, slot]) => Array.isArray(slot))
                .length,
              refused: [...refusedStatements],
              meter: { ...metered },
              cost: told[0],
            });
          }
        }
      }
      return {
        ok: true,
        reads: out,
        refused: out.flatMap((read) => read.refused),
      };
    } catch (e) {
      return { ok: false, error: String(e?.stack ?? e) };
    } finally {
      await d?.stop();
    }
  }

  /**
   * The checks of `mount.ts`: an inline index mounted on an operator's
   * own node, over an executor of their own whose transaction is this
   * object's `transactionSync` and nothing more.
   */
  async mount({ check, seed, prefixes }) {
    const { storage, refused } = watched(this.ctx);
    try {
      if (check === "node") {
        return { ok: true, ...await mountCheck(storage), refused };
      }
      if (check === "fill") {
        await mountFill(storage);
        return { ok: true, refused };
      }
      const report = await mountConformance(storage, { seed, prefixes });
      return { ok: true, ...report, refused };
    } catch (e) {
      return { ok: false, error: String(e?.stack ?? e) };
    }
  }

  /**
   * What this engine does with a transaction asked for inside one:
   * whether `transactionSync` may be called within `transactionSync`, and
   * whether a throw of the outer one then takes back the inner one's
   * writes.
   */
  nested() {
    const { sql } = this.ctx.storage;
    sql.exec(`CREATE TABLE IF NOT EXISTS nest (a)`);
    let inner = "allowed";
    try {
      this.ctx.storage.transactionSync(() => {
        sql.exec(`INSERT INTO nest (a) VALUES (1)`);
        try {
          this.ctx.storage.transactionSync(() => {
            sql.exec(`INSERT INTO nest (a) VALUES (2)`);
          });
        } catch (e) {
          inner = `refused: ${String(e?.message ?? e)}`;
        }
        throw new Error("undo");
      });
    } catch {
      // The outer transaction was thrown out on purpose.
    }
    const left = sql.exec(`SELECT count(*) AS n FROM nest`).one().n;
    return { inner, left };
  }

  /** A check of `long.ts`, over this object's storage. */
  async long(check, body) {
    try {
      const run = { search: longSearch, fill: longFill, journal: longJournal };
      const { storage, refused } = watched(this.ctx);
      return { ok: true, ...await run[check](storage, body), refused };
    } catch (e) {
      return { ok: false, error: String(e?.stack ?? e) };
    }
  }
}

/** One observe subscription, handed to the caller as an RPC target. */
class Subscription extends RpcTarget {
  #stop = new AbortController();
  #it;
  constructor(node, locators) {
    super();
    this.#it = node.observe(locators, this.#stop.signal)
      [Symbol.asyncIterator]();
  }
  async next() {
    const { done, value } = await this.#it.next();
    return done ? { done: true } : { done: false, value: [...value] };
  }
  close() {
    this.#stop.abort();
    this.#it.return?.();
  }
}

/** The node itself, served over RPC: what a Worker in front would call. */
export class Node extends DurableObject {
  #ready;
  #refused;
  constructor(ctx, env) {
    super(ctx, env);
    const { storage, refused } = watched(ctx);
    this.#refused = refused;
    this.#ready = durableSearchNode({
      storage,
      meter: null,
      cost: null,
      table: "n",
      index: "follow",
      journal: {
        journals: JOURNALS,
        entry: journalEntry,
        changeOf,
        retain: 1_000_000,
        limit: 8,
        poll: 100,
      },
      search: {
        textOf: (_uri, payload) => text(payload),
        timeOf: null,
        scope: [APP],
        table: "n_search",
        prefixes: [],
        deadlineMs: 30_000,
      },
      follow: { prefix: APP, batch: 16, retry: 50 },
    });
  }
  async receive(outputs) {
    return (await this.#ready).node.receive(outputs);
  }
  async read(locators) {
    return (await this.#ready).node.read(locators);
  }
  async status() {
    return (await this.#ready).node.status();
  }
  async observe(locators) {
    return new Subscription((await this.#ready).node, locators);
  }
  async caughtUp() {
    await (await this.#ready).follower.caughtUp();
  }
  /** Every statement the engine has refused this object. */
  refused() {
    return [...this.#refused];
  }
}

/** A node over RPC to `stub`, as a client holds it. */
function remote(stub) {
  return {
    receive: (outputs) => stub.receive(outputs),
    read: (locators) => stub.read(locators),
    status: () => stub.status(),
    observe(locators, signal) {
      return {
        async *[Symbol.asyncIterator]() {
          const sub = await stub.observe(locators);
          const closed = new Promise((resolve) =>
            signal?.addEventListener("abort", () => resolve({ done: true }), {
              once: true,
            })
          );
          try {
            while (!signal?.aborted) {
              const step = await Promise.race([sub.next(), closed]);
              if (step.done) return;
              yield step.value;
            }
          } finally {
            try {
              await sub.close();
            } catch {
              // The subscription is gone with its object.
            }
          }
        },
      };
    },
  };
}

export { Bench };

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const body = request.method === "POST" ? await request.json() : {};
    const parts = url.pathname.split("/").filter(Boolean);
    try {
      if (parts[0] === "conformance" && parts[1] === "search") {
        const id = env.CONFORMANCE.idFromName(`search-${crypto.randomUUID()}`);
        return json(await env.CONFORMANCE.get(id).search(body));
      }
      if (parts[0] === "conformance" && parts[1] === "ids") {
        const id = env.CONFORMANCE.idFromName(`ids-${crypto.randomUUID()}`);
        return json(await env.CONFORMANCE.get(id).ids(body));
      }
      if (parts[0] === "conformance" && parts[1] === "mount") {
        const id = env.CONFORMANCE.idFromName(`mount-${crypto.randomUUID()}`);
        return json(await env.CONFORMANCE.get(id).mount(body));
      }
      if (parts[0] === "conformance" && parts[1] === "nested") {
        const id = env.CONFORMANCE.idFromName(`nested-${crypto.randomUUID()}`);
        return json(await env.CONFORMANCE.get(id).nested());
      }
      if (parts[0] === "conformance" && parts[1] === "batch") {
        const id = env.CONFORMANCE.idFromName(`batch-${crypto.randomUUID()}`);
        return json(await env.CONFORMANCE.get(id).batch(body));
      }
      if (parts[0] === "conformance" && parts[1] === "cost") {
        const id = env.CONFORMANCE.idFromName(`cost-${crypto.randomUUID()}`);
        return json(await env.CONFORMANCE.get(id).cost(body));
      }
      if (parts[0] === "conformance" && parts[1] === "observe") {
        const id = env.CONFORMANCE.idFromName(`observe-${crypto.randomUUID()}`);
        return json(await env.CONFORMANCE.get(id).observe(body));
      }
      if (parts[0] === "conformance" && parts[1] === "rpc") {
        const stub = env.NODE.get(
          env.NODE.idFromName(`rpc-${crypto.randomUUID()}`),
        );
        try {
          const report = await observeConformance(async () => ({
            node: remote(stub),
            guarantee: "resumable",
            prefix: APP,
            write: (changes) => put(remote(stub), changes),
            text,
            stepMs: 10_000,
          }), body);
          // The same node answers a search across the boundary.
          await put(remote(stub), [[`${APP}rpc/one`, "dentist on tuesday"]]);
          await stub.caughtUp();
          const [[, found]] = await stub.read([
            `${APP}rpc/{id}?search=dent&limit=5`,
          ]);
          const status = await stub.status();
          return json({
            ok: true,
            ...report,
            found,
            status: status.status,
            refused: await stub.refused(),
          });
        } catch (e) {
          return json({ ok: false, error: String(e?.stack ?? e) });
        }
      }
      if (parts[0] === "long") {
        const id = env.CONFORMANCE.idFromName(`long-${crypto.randomUUID()}`);
        const stub = env.CONFORMANCE.get(id);
        if (parts[1] === "cap") return json(await stub.cap());
        return json(await stub.long(parts[1], body));
      }
      if (parts[0] === "bench" && parts.length === 3) {
        const stub = env.BENCH.get(env.BENCH.idFromName(parts[1]));
        return json(await stub[parts[2]](...(Array.isArray(body) ? body : [])));
      }
      return json({ error: "no such route" }, 404);
    } catch (e) {
      return json({ error: String(e?.stack ?? e) }, 500);
    }
  },
};
