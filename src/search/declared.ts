/**
 * @module
 * A node that serves index declarations: each search names the contract it
 * expects, and is answered under that contract or refused. Declarations
 * are taken at mount and while the node runs.
 *
 *     const node = await declaredSearch(records, {
 *       declarations: [notesA],        // served from the start; may be []
 *       decoders: {},
 *       unnamed: "refuse",
 *       ledger,                        // where content hashes are kept
 *       cost: null,                    // or a function told what each read cost
 *       layer: (below, d, cost) =>
 *         ftsSearch(below, { executor, textOf: d.textOf, timeOf: d.timeOf, scope, table: tableFor(d.key), receive: "index", deadlineMs: 2_000, batch: 40, cost }),
 *     });
 *
 *     // An app is installed: its declaration gets an index of its own,
 *     // filling until a fill run says the scope is done.
 *     const d = await node.declare(notesB);
 *     let state;
 *     do {
 *       state = await node.fill(d.key, (from) =>
 *         backfillFts(records, { executor, textOf: d.textOf, timeOf: d.timeOf, scope, table: tableFor(d.key), deadlineMs: 2_000 },
 *           { from, budget: 500 }));
 *     } while (state.state === "filling");
 *
 *     // The app is removed: its index stops being served at once.
 *     await node.retire(d.key);
 *
 * `layer` builds one search node per declaration, from the declaration's
 * `TextOf` (and `TimeOf`), in front of the node below it: the first in
 * front of `records`, the next in front of that, and so on. A declaration
 * added while running goes on top; a retired one is taken out of the stack,
 * and the one above it is joined to the one below. Any strategy that stands
 * in front of a node (`searchable`, `ftsSearch`) fits as it is, and each
 * keeps an index of its own (a table, an Elasticsearch index), named by the
 * operator from `key`. So a write reaches `records` once and every index
 * after it, and two versions of one declaration are two indexes side by
 * side.
 *
 * An index is `filling`, then `serving`, then `retired`:
 *
 *   - `declare` adds one, filling. Writes reach its index from then on;
 *     what the store held before is brought in by `fill`, a run at a time.
 *     A run is the strategy's backfill, bound by the operator. While a run
 *     goes, writes to URIs the declaration covers wait for it, and it waits
 *     for writes already going, so a run never reads a record a write is
 *     changing under it.
 *   - The run that answers `mark: null` finishes the fill: the content hash
 *     is checked against the ledger, recorded there if it is the first time
 *     this `name@version` is served, and the index is served.
 *   - `retire` takes it out. A reader still naming it is refused, and the
 *     refusal says it is retired and what is served.
 *
 * Reads:
 *
 *   - a search with `x-search.index=name@version` that is served is sent,
 *     without that param, to its own layer; the cursor slot of the answer
 *     names the index again, so the next page is asked under the same
 *     contract;
 *   - one naming an index that is filling is refused, and the refusal says
 *     how far the fill stands. It is never answered from a part-filled
 *     index;
 *   - one naming an index that is retired, or that this node never served,
 *     is refused with `SearchError`, naming what is served;
 *   - one with no `x-search.index` is what `unnamed` says, which has no
 *     default;
 *   - `x-search.index` on a locator that is not a search is refused;
 *   - every other locator goes to `records`.
 *
 * ## What a read cost
 *
 * `cost` is told once per read, as `ftsSearch`'s is (`./cost.ts`), with
 * the array the read was given. A read is answered by one layer per index
 * it names, and each layer counts its own statements; `layer` is handed
 * the listener to give its strategy (`ftsSearch`'s `cost`), and what the
 * layers of one read report is summed into the one report: statements,
 * rounds, rows drained, read and written, records read. The slots are
 * this node's own count of what each search was answered or refused with,
 * its own refusals (`unserved`, `filling`) among them. A layer whose
 * strategy reports nothing (a scan, a search node beside the store) adds
 * nothing to the sums, and `rowsRead` and `rowsWritten` are then `null`:
 * the read ran statements nobody counted.
 *
 * ## A time, and `x-order=recent`
 *
 * A declaration that names a `time` is served with `x-order=recent`, and
 * one that names none refuses it: the declaration says which, never the
 * index it happens to be mounted on. So when a declaration with a time is
 * taken (at mount, and by `declare`), its layer is asked once, as a
 * reader would ask it: one search under the declaration's first cover,
 * latest first, one row. A layer that refuses the order (an `ftsSearch`
 * over an index made without times, a strategy handed no `timeOf`) is a
 * disagreement, and the mount or the `declare` throws, saying what to
 * do; it used to be found read by read. Anything else passes: a page, a
 * refusal in the slot, or the refusal of something else about that one
 * search (a scope it starts outside of), none of which says the order is
 * not served. The one search costs what such a read costs the strategy:
 * a few rows of an FTS5 index, the region of a scan.
 *
 * Nothing here judges who may read what, or who may declare. That is the
 * door's, and the install flow's, in front.
 */

import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import {
  declarationHash,
  type Decoder,
  type IndexDeclaration,
  interpret,
  type Interpreted,
  parseIndexKey,
} from "./declaration.ts";
import {
  checkCost,
  costOf,
  emptyTally,
  type SearchCost,
  type SearchCostSink,
  slotCost,
  tell,
} from "./cost.ts";
import type { FollowBackfillResult } from "./follow.ts";
import { indexAsked, literalScope, withIndex } from "./door.ts";
import { INDEX_PARAM, isSearch, ORDER_PARAM } from "./locator.ts";
import { refusesOrder } from "./rank.ts";
import { SearchError } from "./text.ts";
import {
  describeError,
  isSearchRefusal,
  type SearchRefusal,
  searchRefusal,
} from "./refusal.ts";

/**
 * What a search that names no index means. Required: a node that picked
 * one on its own would answer under a contract the reader never chose.
 *
 *   - `"refuse"`: it is refused, naming the indexes served.
 *   - `"pass"`: it goes to `records` untouched, which answers it under its
 *     own text if it is a search node, or refuses it if it is a store.
 *   - `{ as: "name@version" }`: it is answered under that index, and the
 *     cursor slot names it, so the reader learns which. Refused, as a
 *     named search would be, while that index is not served.
 */
export type Unnamed = "refuse" | "pass" | { as: string };

/**
 * Where content hashes are kept, one per `name@version`, from the first
 * time the key is served. Required: without it a node restarted, or a
 * second node, would take a rewritten version as new. Over the data layer
 * it is a record per key under a prefix the operator owns; a ledger shared
 * by several nodes should refuse to overwrite a key (`record` throws).
 */
export interface DeclarationLedger {
  /** The hash recorded for `key`; null when it was never served. */
  recorded(key: string): Promise<string | null>;
  /** Record `hash` for `key`. Called once per key, when first served. */
  record(key: string, hash: string): Promise<void>;
}

export interface DeclaredSearchOptions {
  /**
   * The declarations served from the start, read from the data layer. One
   * per key; may be empty. The operator vouches their indexes are filled.
   */
  declarations: IndexDeclaration[];
  /** The decoders declarations may name. Required; may be empty. */
  decoders: Record<string, Decoder>;
  /**
   * A search node for one declaration, in front of `below`. `cost` is
   * what to give the strategy as its own `cost`, so that the layer's part
   * of each read is counted into this node's report; null when this node
   * tells nobody. A strategy that takes no `cost` leaves it.
   */
  layer: (
    below: ProtocolInterfaceNode,
    declared: Interpreted,
    cost: SearchCostSink,
  ) => ProtocolInterfaceNode;
  unnamed: Unnamed;
  /** Where the content hash of each version served is kept. */
  ledger: DeclarationLedger;
  /**
   * Told what each read cost, summed over the layers it asked
   * (`./cost.ts`). Required: `null` tells nobody.
   */
  cost: SearchCostSink;
}

/** Where an index stands. */
export type IndexState = "filling" | "serving" | "retired";

/** One index, as `indexes()` and `status()` report it. */
export interface IndexStatus {
  /** `name@version`. */
  key: string;
  state: IndexState;
  /** The declaration's content hash (`declarationHash`). */
  hash: string;
  /** Filling: the mark the last fill run returned; null: at the head. */
  mark: string | null;
  /** Filling: records the fill runs have listed so far. */
  records: number;
}

/**
 * One fill run: the strategy's backfill, bound to its store and options,
 * from where the last run stopped (`undefined`: the head).
 */
export type FillRun = (
  from: string | undefined,
) => Promise<FollowBackfillResult>;

/** A search node that takes declarations while it runs. */
export interface DeclaredSearch extends ProtocolInterfaceNode {
  /**
   * Add a declaration while running. Its index is built by `layer`, put on
   * top, and filling: writes reach it from now on, searches naming it are
   * refused until `fill` finishes. Refused when the key is declared here
   * already, or when the ledger holds another hash for it.
   */
  declare(declaration: IndexDeclaration): Promise<Interpreted>;
  /**
   * Run one fill step of a filling index. `run` is handed where the last
   * step stopped; the mark it answers is kept, and `null` serves the index
   * (after its hash is checked and, the first time, recorded). Writes to
   * URIs the declaration covers wait while a step runs.
   */
  fill(key: string, run: FillRun): Promise<IndexStatus>;
  /**
   * Stop serving a declaration, filling or served. Resolves once nothing
   * that began before is still reading or writing through its index, so
   * the operator may then drop it. A retired key may be declared again
   * (under the hash it was served with, if it ever was) and fills again.
   */
  retire(key: string): Promise<void>;
  /** Every index this node knows: filling, serving and retired. */
  indexes(): IndexStatus[];
}

// Reading and setting the index a locator names lives in `door.ts`.
export { indexAsked, withIndex } from "./door.ts";

/** Put the index back into the cursor slot a paged answer ends in. */
function named(answer: unknown, asked: string, key: string): unknown {
  const mark = asked.indexOf("?");
  const paged = new URLSearchParams(asked.slice(mark + 1)).has("limit");
  if (!paged || !Array.isArray(answer) || answer.length === 0) return answer;
  const slot = answer[answer.length - 1];
  if (!Array.isArray(slot) || typeof slot[0] !== "string") return answer;
  return [...answer.slice(0, -1), [withIndex(slot[0], key), slot[1]]];
}

/**
 * The node a layer stands on. It forwards to whatever is below it now, so
 * a layer taken out of the stack is stepped over without rebuilding the
 * layers above it.
 */
class Link implements ProtocolInterfaceNode {
  constructor(public to: ProtocolInterfaceNode) {}
  receive: ProtocolInterfaceNode["receive"] = (outputs) =>
    this.to.receive(outputs);
  read: ProtocolInterfaceNode["read"] = (locators) => this.to.read(locators);
  observe: ProtocolInterfaceNode["observe"] = (locators, signal) =>
    this.to.observe(locators, signal);
  status: ProtocolInterfaceNode["status"] = () => this.to.status();
}

/** Where a locator is sent. */
interface Route {
  node: ProtocolInterfaceNode;
  send: string;
  key: string | null;
}

/** A thrown value that says the caller's locator is wrong (a 4xx). */
function callersMistake(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "INVALID_URI";
}

/** A declaration this node holds an index for. */
interface Entry {
  declared: Interpreted;
  hash: string;
  state: "filling" | "serving";
  /** Its layer. */
  node: ProtocolInterfaceNode;
  /** What its layer stands on. */
  below: Link;
  mark: string | null;
  records: number;
}

/** A fill step under way: writes it covers wait for `done`. */
interface Running {
  covers: (uri: string) => boolean;
  done: Promise<void>;
}

/**
 * Wrap `records` so it answers searches under the declarations served, and
 * takes declarations while it runs.
 */
export async function declaredSearch(
  records: ProtocolInterfaceNode,
  options: DeclaredSearchOptions,
): Promise<DeclaredSearch> {
  const who = "declaredSearch";
  const { declarations, decoders, layer, unnamed, ledger } = options ?? {};
  const cost = checkCost(options?.cost, who);
  /**
   * What the layers asked by a read in flight have reported, by the array
   * each was asked with. A layer tells its listener before its read
   * settles, so a report is here by the time the read is gathered.
   */
  const reported = new WeakMap<readonly string[], SearchCost[]>();
  const gather: SearchCostSink = cost === null
    ? null
    : (part, asked) => void reported.get(asked)?.push(part);
  if (!Array.isArray(declarations)) {
    throw new Error(`${who}: declarations is required (it may be empty)`);
  }
  if (decoders === undefined || decoders === null) {
    throw new Error(`${who}: decoders is required (it may be empty)`);
  }
  if (typeof layer !== "function") throw new Error(`${who}: layer is required`);
  if (
    ledger === undefined || ledger === null ||
    typeof ledger.recorded !== "function" ||
    typeof ledger.record !== "function"
  ) {
    throw new Error(`${who}: ledger is required, with recorded and record`);
  }
  if (unnamed !== "refuse" && unnamed !== "pass") {
    if (
      unnamed === null || typeof unnamed !== "object" ||
      typeof unnamed.as !== "string"
    ) {
      throw new Error(
        `${who}: unnamed is "refuse", "pass" or { as: "name@version" }`,
      );
    }
  }

  /** Bottom to top: the order of the stack. */
  const entries = new Map<string, Entry>();
  /** Retired here, with the hash each was served under. */
  const retired = new Map<string, string>();
  /** Keys a `declare` is working on. */
  const reserved = new Set<string>();
  const running = new Map<string, Running>();
  const receiving = new Set<Promise<unknown>>();
  const reading = new Set<Promise<unknown>>();
  let top: ProtocolInterfaceNode = records;

  /** Join each layer to the one below it, and find the top. */
  function relink(): void {
    let below: ProtocolInterfaceNode = records;
    for (const entry of entries.values()) {
      entry.below.to = below;
      below = entry.node;
    }
    top = below;
  }

  function newer(key: string): string {
    const { name, version } = parseIndexKey(key);
    return `${name}@${version + 1}`;
  }

  /** Refuse `hash` when the ledger holds another for `key`. */
  async function checkHash(key: string, hash: string): Promise<boolean> {
    const recorded = await ledger.recorded(key);
    if (recorded !== null && recorded !== hash) {
      throw new Error(
        `${key} was first served as ${recorded}; this declaration hashes ${hash}. A version is never rewritten: declare ${
          newer(key)
        }`,
      );
    }
    return recorded !== null;
  }

  /** Check the hash, and record it the first time the key is served. */
  async function recordServed(key: string, hash: string): Promise<void> {
    if (!await checkHash(key, hash)) await ledger.record(key, hash);
  }

  function serving(): string[] {
    return [...entries.values()]
      .filter((e) => e.state === "serving")
      .map((e) => e.declared.key);
  }

  function servedList(): string {
    const keys = serving();
    return keys.length === 0 ? "none" : keys.join(", ");
  }

  function statusOf(entry: Entry): IndexStatus {
    return {
      key: entry.declared.key,
      state: entry.state,
      hash: entry.hash,
      mark: entry.mark,
      records: entry.records,
    };
  }

  /**
   * Refuse a layer that does not answer `x-order=recent` for a declaration
   * that names a time (see "A time, and `x-order=recent`"). The layer is
   * asked once, for one URI and no rows: the search starts at the literal
   * prefix of the declaration's first cover.
   */
  async function agreed(
    declared: Interpreted,
    node: ProtocolInterfaceNode,
  ): Promise<void> {
    if (declared.timeOf === null) return;
    const literal = literalScope(declared.declaration.covers[0]);
    const probe = `${
      literal.slice(0, literal.lastIndexOf("/") + 1)
    }**?fn=find&format=uris&search=a&${ORDER_PARAM}=recent&limit=1`;
    try {
      await node.read([probe]);
    } catch (e) {
      if (!refusesOrder(e, "recent")) return;
      throw new Error(
        `${who}: ${declared.key} names a time, so it is served with x-order=recent, and its layer refuses that order (${
          describeError(e)
        }). Give the layer the declaration's timeOf and an index that keeps times: with ftsSearch, timeOf: declared.timeOf over tables made by provisionFtsSearch(…, { times: true }); an index made without times is dropped, provisioned again and filled with backfillFts. Or declare a version that names no time, which refuses x-order=recent`,
      );
    }
  }

  // The declarations served from the start.
  for (const declaration of declarations) {
    const declared = interpret(declaration, { decoders });
    if (entries.has(declared.key)) {
      throw new Error(`${who}: ${declared.key} is declared twice`);
    }
    const hash = await declarationHash(declared.declaration);
    await checkHash(declared.key, hash);
    const below = new Link(top);
    const node = layer(below, declared, gather);
    await agreed(declared, node);
    entries.set(declared.key, {
      declared,
      hash,
      state: "serving",
      node,
      below,
      mark: null,
      records: 0,
    });
    top = node;
  }
  if (typeof unnamed === "object" && !entries.has(unnamed.as)) {
    throw new Error(`${who}: unnamed answers as ${unnamed.as}, not served`);
  }
  // Served from now on: recorded once every check above has passed.
  for (const entry of entries.values()) {
    await recordServed(entry.declared.key, entry.hash);
  }

  /**
   * The entry a search naming `key` is answered by, or its refusal: an
   * index filling, or one not served (never here, or retired). Both are the
   * node's state, which changes as apps are installed and removed, so they
   * are refused in the search's own slot, not for the whole read.
   */
  function served(asked: string, key: string): Entry | SearchRefusal {
    const entry = entries.get(key);
    if (entry?.state === "serving") return entry;
    if (entry?.state === "filling") {
      return searchRefusal(
        "filling",
        `This node does not serve the index ${asked} yet: it is filling (${entry.records} records listed, at ${
          entry.mark ?? "the head"
        }), and is answered once its fill completes, never part-filled; it serves ${servedList()}`,
      );
    }
    return searchRefusal(
      "unserved",
      `This node does not serve the index ${asked}${
        retired.has(key) ? ", which is retired" : ""
      }; it serves ${servedList()}. It refuses rather than answer under another contract`,
    );
  }

  /** Where a locator goes, and what it is sent as; or its refusal. */
  function route(locator: string): Route | SearchRefusal {
    const asked = indexAsked(locator);
    if (!isSearch(locator)) {
      if (asked !== null) {
        throw new SearchError(
          `${INDEX_PARAM} names the index a search is answered from; ${locator} is not a search`,
        );
      }
      return { node: records, send: locator, key: null };
    }
    if (asked === null) {
      if (unnamed === "refuse") {
        throw new SearchError(
          `${locator} names no index; this node answers a search only under the one it names (${INDEX_PARAM}=${
            serving().join(" or ") || "none served"
          })`,
        );
      }
      if (unnamed === "pass") {
        return { node: records, send: locator, key: null };
      }
      const entry = served(unnamed.as, unnamed.as);
      if (isSearchRefusal(entry)) return entry;
      return { node: entry.node, send: locator, key: unnamed.as };
    }
    // A malformed key is the caller's grammar: it throws.
    const { name, version } = parseIndexKey(asked);
    const key = `${name}@${version}`;
    const entry = served(asked, key);
    if (isSearchRefusal(entry)) return entry;
    return { node: entry.node, send: withIndex(locator, null), key };
  }

  /** Track an operation until it settles. */
  function track<T>(set: Set<Promise<unknown>>, p: Promise<T>): Promise<T> {
    set.add(p);
    p.then(() => set.delete(p), () => set.delete(p));
    return p;
  }

  return {
    async receive(outputs) {
      // Wait out every fill step that covers one of these URIs.
      for (;;) {
        const waits: Promise<void>[] = [];
        for (const r of running.values()) {
          if (
            outputs.some(([uri]) => typeof uri === "string" && r.covers(uri))
          ) {
            waits.push(r.done);
          }
        }
        if (waits.length === 0) break;
        await Promise.all(waits);
      }
      // No await between the check above and here: a fill step that
      // starts after this sees this write among those going.
      const to = top;
      return await track(receiving, (async () => await to.receive(outputs))());
    },

    read<T = unknown>(locators: string[]): Promise<Output<T>[]> {
      const began = performance.now();
      const searches = cost === null ? [] : locators.flatMap((
        locator,
        i,
      ) => isSearch(locator) ? [i] : []);
      /** Tell `cost` of this read: `out` is its answer, or null: it threw. */
      const account = (
        out: Output<T>[] | null,
        parts: SearchCost[][],
        counted: boolean,
      ) => {
        if (cost === null) return;
        const tally = emptyTally();
        for (const part of parts.flat()) {
          tally.statements += part.statements;
          tally.statementsRefused += part.statementsRefused;
          tally.rounds += part.rounds;
          tally.rowsDrained += part.rowsDrained;
          tally.recordsRead += part.recordsRead;
          tally.rowsRead = tally.rowsRead === null || part.rowsRead === null
            ? null
            : tally.rowsRead + part.rowsRead;
          tally.rowsWritten =
            tally.rowsWritten === null || part.rowsWritten === null
              ? null
              : tally.rowsWritten + part.rowsWritten;
        }
        // A layer that reported nothing ran statements nobody counted.
        if (!counted) tally.rowsRead = tally.rowsWritten = null;
        tell(
          cost,
          costOf(
            locators.length,
            tally,
            out === null
              ? null
              : searches.map((i) => slotCost(i, locators[i], out[i]?.[1])),
            searches.length,
            performance.now() - began,
          ),
          locators,
        );
      };
      // A locator the caller got wrong refuses the whole read, before
      // anything is sent. An index not served refuses its own slot.
      let routes: (Route | SearchRefusal)[];
      try {
        routes = locators.map(route);
      } catch (e) {
        account(null, [], true);
        return Promise.reject(e);
      }
      return track(
        reading,
        (async () => {
          const out = new Array<Output<T>>(locators.length);
          // One read per node, every locator bound for it together; the
          // searches sent to `records` apart from its plain reads, so that
          // a failure of one is not the other's.
          const groups = new Map<
            string,
            { node: ProtocolInterfaceNode; search: boolean; at: number[] }
          >();
          const ids = new Map<ProtocolInterfaceNode, number>();
          routes.forEach((r, i) => {
            if (isSearchRefusal(r)) {
              out[i] = [locators[i], r as T];
              return;
            }
            const search = isSearch(locators[i]);
            if (!ids.has(r.node)) ids.set(r.node, ids.size);
            const id = `${ids.get(r.node)}:${search}`;
            const group = groups.get(id);
            if (group) group.at.push(i);
            else groups.set(id, { node: r.node, search, at: [i] });
          });
          const list = [...groups.values()];
          // What each group is sent, and what its layer reports of it.
          const sent = list.map(({ at }) =>
            at.map((i) => (routes[i] as Route).send)
          );
          const parts = sent.map((asked) => {
            const part: SearchCost[] = [];
            if (cost !== null) reported.set(asked, part);
            return part;
          });
          const settled = await Promise.allSettled(
            list.map(({ node }, g) => node.read<T>(sent[g])),
          );
          const counted = list.every(({ search }, g) =>
            !search || parts[g].length > 0
          );
          // A plain read's failure, and a locator a layer finds wrong, throw
          // as they would alone. A layer failing any other way refuses its
          // own searches, and leaves the other layers' answers as they are.
          let thrown: { error: unknown } | null = null;
          list.forEach(({ search, at }, g) => {
            const result = settled[g];
            if (result.status === "rejected") {
              if (!search || callersMistake(result.reason)) {
                thrown ??= { error: result.reason };
                return;
              }
              const refusal = searchRefusal(
                "engine",
                `declaredSearch: the index layer failed: ${
                  describeError(result.reason)
                }`,
                "the index layer",
              );
              for (const i of at) out[i] = [locators[i], refusal as T];
              return;
            }
            at.forEach((i, j) => {
              const { key, send } = routes[i] as Route;
              const answer = result.value[j]?.[1];
              out[i] = [
                locators[i],
                (key === null ? answer : named(answer, send, key)) as T,
              ];
            });
          });
          account(thrown === null ? out : null, parts, counted);
          if (thrown !== null) throw (thrown as { error: unknown }).error;
          return out;
        })(),
      );
    },

    observe: (locators, signal) => records.observe(locators, signal),

    async status() {
      const status = await top.status();
      const filling: Record<string, { mark: string | null; records: number }> =
        {};
      for (const entry of entries.values()) {
        if (entry.state === "filling") {
          filling[entry.declared.key] = {
            mark: entry.mark,
            records: entry.records,
          };
        }
      }
      const keys = serving();
      return {
        ...status,
        details: {
          ...(status.details ?? {}),
          search: `read takes ?search= with ${INDEX_PARAM}=${
            keys.join(" or ") || "(none served)"
          }; one with no ${INDEX_PARAM} is ${
            unnamed === "refuse"
              ? "refused"
              : unnamed === "pass"
              ? "passed to the node behind"
              : `answered as ${unnamed.as}`
          }; an index filling or retired is refused`,
          indexes: keys,
          filling,
          retired: [...retired.keys()],
        },
      };
    },

    async declare(declaration) {
      const declared = interpret(declaration, { decoders });
      const { key } = declared;
      const had = entries.get(key);
      if (had !== undefined || reserved.has(key)) {
        throw new Error(
          `${who}: ${key} is already declared here (${
            had?.state ?? "being declared"
          })`,
        );
      }
      reserved.add(key);
      try {
        const hash = await declarationHash(declared.declaration);
        await checkHash(key, hash);
        const below = new Link(top);
        const node = layer(below, declared, gather);
        await agreed(declared, node);
        entries.set(key, {
          declared,
          hash,
          state: "filling",
          node,
          below,
          mark: null,
          records: 0,
        });
        retired.delete(key);
        relink();
        return declared;
      } finally {
        reserved.delete(key);
      }
    },

    async fill(key, run) {
      if (typeof run !== "function") {
        throw new Error(`${who}: fill takes a run, the strategy's backfill`);
      }
      const entry = entries.get(key);
      if (entry === undefined || entry.state !== "filling") {
        throw new Error(
          `${who}: ${key} is not filling here (${
            entry?.state ?? (retired.has(key) ? "retired" : "not declared")
          })`,
        );
      }
      if (running.has(key)) {
        throw new Error(`${who}: a fill run of ${key} is already going`);
      }
      let release!: () => void;
      const done = new Promise<void>((resolve) => release = resolve);
      running.set(key, { covers: entry.declared.covers, done });
      const gone = () =>
        new Error(`${who}: ${key} was retired while its fill ran`);
      try {
        // Writes already going finish first; new ones it covers wait.
        await Promise.allSettled([...receiving]);
        if (entries.get(key) !== entry) throw gone();
        const result = await run(entry.mark ?? undefined);
        if (
          result === null || typeof result !== "object" ||
          (result.mark !== null && typeof result.mark !== "string") ||
          typeof result.records !== "number" || !(result.records >= 0)
        ) {
          throw new Error(
            `${who}: a fill run answered ${
              JSON.stringify(result)
            }, not { mark, records }`,
          );
        }
        if (entries.get(key) !== entry) throw gone();
        entry.records += result.records;
        if (result.mark !== null) {
          entry.mark = result.mark;
          return statusOf(entry);
        }
        await recordServed(key, entry.hash);
        if (entries.get(key) !== entry) throw gone();
        entry.state = "serving";
        entry.mark = null;
        return statusOf(entry);
      } finally {
        running.delete(key);
        release();
      }
    },

    async retire(key) {
      const entry = entries.get(key);
      if (entry === undefined) {
        throw new Error(
          `${who}: ${key} is not declared here${
            retired.has(key) ? " (already retired)" : ""
          }`,
        );
      }
      entries.delete(key);
      retired.set(key, entry.hash);
      relink();
      const fillRun = running.get(key);
      await Promise.allSettled([
        ...receiving,
        ...reading,
        ...(fillRun ? [fillRun.done] : []),
      ]);
    },

    indexes() {
      return [
        ...[...entries.values()].map(statusOf),
        ...[...retired].map(([key, hash]): IndexStatus => ({
          key,
          state: "retired",
          hash,
          mark: null,
          records: 0,
        })),
      ];
    },
  };
}
