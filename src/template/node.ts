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
 * so a page cut by the inner node could come back short.
 *
 * `observe` takes templates too. Each is lowered onto the segment
 * patterns `b3nd-core` matches (`*` for a segment with a variable in it,
 * a final `**` from the first `{+var}` on), and every batch is filtered
 * with the templates' own matchers. One call takes templates or plain
 * locators, not both: the node behind does not say which locator a URI
 * matched, so a mixed batch could not be filtered.
 */

import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import {
  matcher,
  plan,
  spellsOutRoute,
  TemplateError,
  type TemplatePlan,
  toGlobLocator,
} from "./template.ts";

/**
 * A plan as a pattern for `observe`, always a superset of what the plan
 * names. With no `{+var}`: segment by segment, a literal stays and a
 * segment with a `{var}` in it becomes `*`. With a `{+var}`: the literal
 * segments before the first variable, then one final `**`.
 */
export function toObservePattern(p: TemplatePlan): string {
  if (p.query) {
    throw new TemplateError("observe takes a template with no query string");
  }
  // Mark the holes with characters no URI holds, then walk the segments.
  const ONE = "\u0001";
  const MANY = "\u0002";
  const marked = p.prefix +
    p.tail.map((t) => t.kind === "literal" ? t.text : t.many ? MANY : ONE)
      .join("");
  const segments = marked.split("/");
  // The pattern grammar gives "*" and a leading ":" a meaning of their own,
  // so literal text may hold neither.
  for (const segment of segments) {
    if (segment.includes("*") || segment.startsWith(":")) {
      throw new TemplateError(
        `observe matches patterns in which "*" and a leading ":" are not plain text, so it cannot take ${
          JSON.stringify(
            segment.replaceAll(ONE, "{…}").replaceAll(MANY, "{+…}"),
          )
        }`,
      );
    }
  }
  // Every variable has a value: one URI, observed as it is.
  if (p.tail.length === 0) return p.prefix;
  if (!spellsOutRoute(p.prefix)) {
    throw new TemplateError(
      "A template must spell out its scheme and host (or, with no scheme, its first segment) before its first variable",
    );
  }
  const deep = segments.findIndex((segment) => segment.includes(MANY));
  const out: string[] = [];
  for (const [i, segment] of segments.entries()) {
    const hole = segment.includes(ONE) || segment.includes(MANY);
    // A pattern with both "*" and "**" is matched in b3nd-core by a regular
    // expression whose "**" stops at a line break. A pattern that is a
    // literal start and one final "**" is matched by `startsWith`, which
    // does not. So when the template goes deep, stop at its first variable.
    if (i === deep || (deep >= 0 && hole)) {
      out.push("**");
      break;
    }
    out.push(hole ? "*" : segment);
  }
  return out.join("/");
}

// No URI holds a "{", so one anywhere makes the locator a template. That
// includes the query string, where a variable must have a value: planning
// then says so, where the node behind would answer something obscure.
const isTemplate = (locator: string) => locator.includes("{");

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
      const asked = locators.filter(isTemplate);
      if (asked.length === 0) return inner.observe(locators, signal);
      if (asked.length !== locators.length) {
        throw new TemplateError(
          "One observe takes templates or plain locators, not both",
        );
      }
      const plans = asked.map((locator) => plan(locator));
      const patterns = plans.map(toObservePattern);
      const matchers = plans.map(matcher);
      return (async function* () {
        for await (const batch of inner.observe(patterns, signal)) {
          const kept = batch.filter((uri) =>
            matchers.some((match) => match(uri) !== null)
          );
          if (kept.length > 0) yield kept;
        }
      })();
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
