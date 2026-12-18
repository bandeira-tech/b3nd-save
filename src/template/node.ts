/**
 * @module
 * A node that answers template locators, placed in front of any node that
 * answers the glob grammar of `src/url.ts`.
 *
 *     const node = templates(new SaveClient(mapToBytes, BYTES_ENTITY, store));
 *     await node.read(["mutable://app/users/alice/notes/{id}"]);
 *     // → [[locator, ["mutable://app/users/alice/notes/1", …]]]
 *
 * It changes nothing behind it. A locator with a variable left in it is
 * lowered onto the glob grammar (`toGlobLocator`), read from the inner
 * node, and filtered with the template's own matcher, so the answer is
 * exact whatever the store pushed down. Every other locator, and every
 * `receive`, passes through untouched.
 *
 * What a template locator may ask for:
 *
 *   - nothing after the path, or `?fn=ls` / `?fn=find`: the URIs that
 *     match. The template already says how deep to look, so the two mean
 *     the same here.
 *   - `?fn=count`: how many match.
 *
 * Paging is not offered: the filter runs after the inner node answered,
 * so a page cut by the inner node could come back short. `observe` with
 * a template is refused for now; it needs the matcher where `b3nd-core`
 * matches patterns.
 */

import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { matcher, plan, TemplateError, toGlobLocator } from "./template.ts";

const isTemplate = (locator: string) => {
  const mark = locator.indexOf("?");
  return (mark < 0 ? locator : locator.slice(0, mark)).includes("{");
};

/** What the query string of a template locator asks for. */
function wanted(query: string): "uris" | "count" {
  const params = new URLSearchParams(query.slice(1));
  let fn = "ls";
  for (const [key, value] of params) {
    if (key === "fn") fn = value;
    else if (key === "format" && value === "uris") continue;
    else {
      throw new TemplateError(
        `A template locator takes ?fn=ls, ?fn=find or ?fn=count, and nothing else yet: ${key}=${value}`,
      );
    }
  }
  if (fn === "ls" || fn === "find") return "uris";
  if (fn === "count") return "count";
  throw new TemplateError(`A template locator cannot ask for fn=${fn}`);
}

/** Wrap a node so it also answers template locators. */
export function templates(inner: ProtocolInterfaceNode): ProtocolInterfaceNode {
  return {
    receive: (outputs) => inner.receive(outputs),

    async read<T = unknown>(locators: string[]): Promise<Output<T>[]> {
      // One round trip to the inner node: each template is replaced by its
      // lowered form, and its answer is filtered on the way back.
      const jobs = locators.map((locator) => {
        if (!isTemplate(locator)) return { send: locator, finish: null };
        const p = plan(locator);
        const want = wanted(p.query);
        const match = matcher(p);
        return {
          send: toGlobLocator({ ...p, query: "" }),
          finish: (answer: unknown): unknown => {
            // Every variable had a value: one URI, found or not.
            if (p.tail.length === 0) {
              const found = answer === null || answer === undefined ? [] : [
                p.prefix,
              ];
              return want === "count" ? found.length : found;
            }
            if (!Array.isArray(answer)) {
              throw new Error(
                `The inner node did not answer a list for ${locator}`,
              );
            }
            const uris = answer.filter((uri): uri is string =>
              typeof uri === "string" && match(uri) !== null
            );
            return want === "count" ? uris.length : uris;
          },
        };
      });
      const answers = await inner.read(jobs.map((job) => job.send));
      return jobs.map((job, i): Output<T> => [
        locators[i],
        (job.finish ? job.finish(answers[i][1]) : answers[i][1]) as T,
      ]);
    },

    observe(locators, signal) {
      const template = locators.find(isTemplate);
      if (template !== undefined) {
        throw new TemplateError(
          `observe does not take a template yet: ${template}`,
        );
      }
      return inner.observe(locators, signal);
    },

    async status() {
      const status = await inner.status();
      return {
        ...status,
        details: {
          ...(status.details ?? {}),
          templates:
            "read takes RFC 6570 URI Templates (Levels 1 to 3). A {var} or {+var} left in the path is ranged over.",
        },
      };
    },
  };
}
