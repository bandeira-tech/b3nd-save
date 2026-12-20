/**
 * The door in front of a b3nd node: it holds no search code. Every
 * locator's literal prefix (`literalScope`) must sit under one of the
 * key's roots, and a search must name an index (`indexAsked`,
 * `parseIndexKey`) the key is granted. Every write must sit under one of
 * the key's write roots.
 */

import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
} from "@bandeira-tech/b3nd-core/types";
import { HttpError } from "@bandeira-tech/b3nd-move/router/errors";
import {
  indexAsked,
  isSearch,
  literalScope,
  parseIndexKey,
} from "../../../src/search/mod.ts";

export interface Grant {
  /** Roots the key reads under. */
  roots: string[];
  /** Indexes the key may search, as `name@version`. */
  indexes: string[];
  /** Roots the key writes under. */
  writes: string[];
}
export type Grants = Record<string, Grant>;

export function door(
  grant: Grant,
  inner: ProtocolInterfaceNode,
): ProtocolInterfaceNode {
  const under = (roots: string[], uri: string) =>
    roots.some((r) => uri.startsWith(r));
  return {
    async receive(outputs: Output[]): Promise<ReceiveResult[]> {
      const ok = outputs.map(([uri]) => under(grant.writes, uri));
      const kept = await inner.receive(outputs.filter((_, i) => ok[i]));
      let k = 0;
      return ok.map((yes) =>
        yes ? kept[k++] : { accepted: false, error: "outside the key's roots" }
      );
    },
    read(locators) {
      for (const locator of locators) {
        if (!under(grant.roots, literalScope(locator))) {
          throw new HttpError(403, `outside the key's roots: ${locator}`);
        }
        if (!isSearch(locator)) continue;
        const asked = indexAsked(locator);
        if (asked === null) {
          throw new HttpError(403, `a search names its index: ${locator}`);
        }
        const { name, version } = parseIndexKey(asked);
        if (!grant.indexes.includes(`${name}@${version}`)) {
          throw new HttpError(403, `index not granted: ${asked}`);
        }
      }
      return inner.read(locators);
    },
    observe: (locators, signal) => inner.observe(locators, signal),
    status: () => inner.status(),
  };
}
