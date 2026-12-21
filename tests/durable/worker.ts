/**
 * The Worker `tests/durable/workerd.ts` runs in `workerd`: SQLite-backed
 * Durable Objects holding `durableSearchNode`, and the checks and measures
 * that drive them. Bundled by esbuild; `cloudflare:workers` is the
 * runtime's own. Not type-checked by Deno (it imports the runtime).
 *
 * Routes (POST, JSON in and out):
 *
 *   - `/conformance/search` `{ seed, prefixes }`: `searchConformance` in a
 *     Durable Object, over the node's `receive` and `read`, each read once
 *     the follower is caught up.
 *   - `/conformance/observe` `{ seed, rounds, uris, retain }`:
 *     `observeConformance` over the node's journal, in the object.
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

/** A node over fresh tables of this object's database. */
function fresh(ctx, textOf, prefixes, poll) {
  const n = ++made;
  return durableSearchNode({
    storage: ctx.storage,
    meter: null,
    table: `c${n}`,
    journal: {
      journals: JOURNALS,
      entry: journalEntry,
      changeOf,
      retain: 1_000_000,
      limit: 64,
      poll,
    },
    search: {
      textOf,
      scope: [APP],
      table: `c${n}_search`,
      prefixes,
      deadlineMs: 30_000,
    },
    follow: { prefix: APP, batch: 16, retry: 50 },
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
  async search({ seed, prefixes }) {
    const nodes = [];
    try {
      const report = await searchConformance(async (textOf) => {
        const d = await fresh(this.ctx, textOf, prefixes, 5);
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
          read: async (locators) => {
            await d.follower.caughtUp();
            return d.node.read(locators);
          },
        };
      }, { seed, globs: true, orders: ["relevance"] });
      return { ok: true, ...report };
    } catch (e) {
      return { ok: false, error: String(e?.stack ?? e) };
    } finally {
      for (const d of nodes) await d.stop();
    }
  }

  async observe({ seed, rounds, uris, retain }) {
    let d;
    try {
      const report = await observeConformance(async () => {
        const n = ++made;
        d = await durableSearchNode({
          storage: this.ctx.storage,
          meter: null,
          table: `o${n}`,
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
      return { ok: true, ...report };
    } catch (e) {
      return { ok: false, error: String(e?.stack ?? e) };
    } finally {
      await d?.stop();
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
    return { like, glob: most("GLOB"), refusal: refused("LIKE", like + 1) };
  }

  /** A check of `long.ts`, over this object's storage. */
  async long(check, body) {
    try {
      const run = { search: longSearch, fill: longFill, journal: longJournal };
      return { ok: true, ...await run[check](this.ctx.storage, body) };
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
  constructor(ctx, env) {
    super(ctx, env);
    this.#ready = durableSearchNode({
      storage: ctx.storage,
      meter: null,
      table: "n",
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
          return json({ ok: true, ...report, found, status: status.status });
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
