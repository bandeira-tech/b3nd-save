/**
 * @module
 * A node that serves index declarations: each search names the contract it
 * expects, and is answered under that contract or refused.
 *
 *     const node = declaredSearch(records, {
 *       declarations: [notesA, notesB],
 *       decoders: {},
 *       unnamed: "refuse",
 *       layer: (below, d) =>
 *         ftsSearch(below, { executor, textOf: d.textOf, scope, table: tableFor(d.key) }),
 *     });
 *     await node.read([
 *       "mutable://app/accounts/ana/notes/{id}?search=dent&x-search.index=app-a.notes@1",
 *     ]);
 *
 * `layer` builds one search node per declaration, from the declaration's
 * `TextOf` (and `TimeOf`), in front of the one below it: the first in front
 * of `records`, the next in front of that, and so on. Any strategy that
 * stands in front of a node (`searchable`, `ftsSearch`) fits as it is, and
 * each keeps an index of its own (a table, an Elasticsearch index), named
 * by the operator from `key`. So a write reaches `records` once and every
 * index after it, and two versions of one declaration are two indexes side
 * by side.
 *
 * Reads:
 *
 *   - a search with `x-search.index=name@version` that is served is sent,
 *     without that param, to its own layer; the cursor slot of the answer
 *     names the index again, so the next page is asked under the same
 *     contract;
 *   - one that is not served is refused with `SearchError`, naming what is;
 *   - one with no `x-search.index` is what `unnamed` says, which has no
 *     default;
 *   - `x-search.index` on a locator that is not a search is refused;
 *   - every other locator goes to `records`.
 *
 * Nothing here judges who may read what. That is the door's, in front.
 */

import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import {
  type Decoder,
  type IndexDeclaration,
  interpret,
  type Interpreted,
  parseIndexKey,
} from "./declaration.ts";
import { INDEX_PARAM, isSearch } from "./locator.ts";
import { SearchError } from "./text.ts";

/**
 * What a search that names no index means. Required: a node that picked
 * one on its own would answer under a contract the reader never chose.
 *
 *   - `"refuse"`: it is refused, naming the indexes served.
 *   - `"pass"`: it goes to `records` untouched, which answers it under its
 *     own text if it is a search node, or refuses it if it is a store.
 *   - `{ as: "name@version" }`: it is answered under that index, and the
 *     cursor slot names it, so the reader learns which.
 */
export type Unnamed = "refuse" | "pass" | { as: string };

export interface DeclaredSearchOptions {
  /** The declarations served, read from the data layer. One per key. */
  declarations: IndexDeclaration[];
  /** The decoders declarations may name. Required; may be empty. */
  decoders: Record<string, Decoder>;
  /** A search node for one declaration, in front of `below`. */
  layer: (
    below: ProtocolInterfaceNode,
    declared: Interpreted,
  ) => ProtocolInterfaceNode;
  unnamed: Unnamed;
}

/** The value of `x-search.index` on a locator, or null. */
export function indexAsked(locator: string): string | null {
  const mark = locator.indexOf("?");
  if (mark < 0) return null;
  const params = new URLSearchParams(locator.slice(mark + 1));
  const all = params.getAll(INDEX_PARAM);
  if (all.length > 1) {
    throw new SearchError(`${locator} names ${INDEX_PARAM} twice`);
  }
  return all[0] ?? null;
}

/** A locator with `x-search.index` set to `key`, or taken out (null). */
export function withIndex(locator: string, key: string | null): string {
  const mark = locator.indexOf("?");
  const path = mark < 0 ? locator : locator.slice(0, mark);
  const params = new URLSearchParams(mark < 0 ? "" : locator.slice(mark + 1));
  if (key === null) params.delete(INDEX_PARAM);
  else params.set(INDEX_PARAM, key);
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

/** Put the index back into the cursor slot a paged answer ends in. */
function named(answer: unknown, asked: string, key: string): unknown {
  const mark = asked.indexOf("?");
  const paged = new URLSearchParams(asked.slice(mark + 1)).has("limit");
  if (!paged || !Array.isArray(answer) || answer.length === 0) return answer;
  const slot = answer[answer.length - 1];
  if (!Array.isArray(slot) || typeof slot[0] !== "string") return answer;
  return [...answer.slice(0, -1), [withIndex(slot[0], key), slot[1]]];
}

/** Wrap `records` so it answers searches under the declarations served. */
export function declaredSearch(
  records: ProtocolInterfaceNode,
  options: DeclaredSearchOptions,
): ProtocolInterfaceNode {
  const who = "declaredSearch";
  const { declarations, decoders, layer, unnamed } = options ?? {};
  if (!Array.isArray(declarations) || declarations.length === 0) {
    throw new Error(`${who}: declarations must name at least one`);
  }
  if (decoders === undefined || decoders === null) {
    throw new Error(`${who}: decoders is required (it may be empty)`);
  }
  if (typeof layer !== "function") throw new Error(`${who}: layer is required`);

  const served = new Map<string, ProtocolInterfaceNode>();
  let top = records;
  for (const declaration of declarations) {
    const declared = interpret(declaration, { decoders });
    if (served.has(declared.key)) {
      throw new Error(`${who}: ${declared.key} is declared twice`);
    }
    top = layer(top, declared);
    served.set(declared.key, top);
  }
  const keys = [...served.keys()];

  if (unnamed !== "refuse" && unnamed !== "pass") {
    if (
      unnamed === null || typeof unnamed !== "object" ||
      typeof unnamed.as !== "string"
    ) {
      throw new Error(
        `${who}: unnamed is "refuse", "pass" or { as: "name@version" }`,
      );
    }
    if (!served.has(unnamed.as)) {
      throw new Error(`${who}: unnamed answers as ${unnamed.as}, not served`);
    }
  }

  /** Where a locator goes, and what it is sent as. */
  function route(
    locator: string,
  ): { node: ProtocolInterfaceNode; send: string; key: string | null } {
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
            keys.join(" or ")
          })`,
        );
      }
      if (unnamed === "pass") {
        return { node: records, send: locator, key: null };
      }
      return { node: served.get(unnamed.as)!, send: locator, key: unnamed.as };
    }
    const { name, version } = parseIndexKey(asked);
    const key = `${name}@${version}`;
    const node = served.get(key);
    if (node === undefined) {
      throw new SearchError(
        `This node does not serve the index ${asked}; it serves ${
          keys.join(", ")
        }. It refuses rather than answer under another contract`,
      );
    }
    return { node, send: withIndex(locator, null), key };
  }

  return {
    receive: (outputs) => top.receive(outputs),

    async read<T = unknown>(locators: string[]): Promise<Output<T>[]> {
      // A refused locator refuses the whole read, before anything is sent.
      const routes = locators.map(route);
      // One read per node, every locator bound for it together.
      const groups = new Map<ProtocolInterfaceNode, number[]>();
      routes.forEach((r, i) => {
        const group = groups.get(r.node);
        if (group) group.push(i);
        else groups.set(r.node, [i]);
      });
      const out = new Array<Output<T>>(locators.length);
      await Promise.all(
        [...groups].map(async ([node, indexes]) => {
          const answers = await node.read<T>(
            indexes.map((i) => routes[i].send),
          );
          indexes.forEach((i, j) => {
            const { key, send } = routes[i];
            const answer = answers[j]?.[1];
            out[i] = [
              locators[i],
              (key === null ? answer : named(answer, send, key)) as T,
            ];
          });
        }),
      );
      return out;
    },

    observe: (locators, signal) => records.observe(locators, signal),

    async status() {
      const status = await top.status();
      return {
        ...status,
        details: {
          ...(status.details ?? {}),
          search: `read takes ?search= with ${INDEX_PARAM}=${
            keys.join(" or ")
          }; one with no ${INDEX_PARAM} is ${
            unnamed === "refuse"
              ? "refused"
              : unnamed === "pass"
              ? "passed to the node behind"
              : `answered as ${unnamed.as}`
          }`,
          indexes: keys,
        },
      };
    },
  };
}
