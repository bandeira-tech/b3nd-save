/**
 * @module
 * `observe`, resumable. A node is `{ receive, read, observe, status }`, and
 * `observe(locators, signal)` yields batches of URIs that changed. This
 * module adds nothing to that shape: it gives the locator one parameter
 * it already has in this package's grammar, and gives two strings in a
 * yielded batch a meaning, so that a follower can resume a stream across a
 * restart, and know when it cannot, without knowing what supplies it.
 *
 * ## The locator
 *
 *     <prefix>**                     live, from whenever the supplier listens
 *     <prefix>**?cursor=<token>      everything changed after <token>, then live
 *     <prefix>**?cursor=             live from now, and say where now is
 *
 * `cursor` is the standard read parameter of `../url.ts`: in a listing it
 * means "go on after this key". Here it means "go on after this point of
 * the stream". Its value is the supplier's own token, opaque to whoever
 * observes: a journal's entry URI, a Postgres LSN. Only `cursor`, and
 * `x-<ns>.<key>` extensions, may follow the `?`.
 *
 * A supplier that cannot resume refuses a cursor: its iterator throws.
 * `SaveClient`'s emitter does, because b3nd-core's glob matcher refuses a
 * segment like `**?cursor=`. That refusal is the handshake: a follower
 * asks with a cursor first, and falls back to the bare locator (and a
 * sweep of everything, every start) only when it is refused.
 *
 * ## A batch
 *
 * Each yield is a `readonly string[]`. Besides changed URIs, two strings
 * may appear, and are told apart from URIs by the `**` no URI holds:
 *
 *   - **a resume point**, `<prefix>**?cursor=<token>`: every change before
 *     it in the stream has been yielded. Observing it later resumes right
 *     after. A resumable supplier yields one at the end of each batch, and
 *     a batch of only a resume point each time it looks and finds nothing
 *     new (an idle batch: it has reached its head).
 *   - **a gap**, `<prefix>**`, the bare pattern: the stream does not account
 *     for changes before this point. Whoever follows it must sweep, with
 *     every read of the sweep made after the gap. A supplier yields it
 *     first when asked with an empty cursor or one it can no longer serve
 *     (a journal that let the entry go, a cursor from another stream), and
 *     mid-stream when it falls behind what it keeps.
 *
 * ## Pulling acknowledges
 *
 * A resumable supplier is read on demand: it looks when asked for the next
 * batch, not before. A consumer asks for the next batch only once it has
 * handled the last one and kept its resume point, so the asking is the
 * acknowledgement a replication slot needs: a supplier may let go of what
 * came before the last resume point it yielded once the next batch is
 * asked for. A consumer that stops without asking keeps that point.
 *
 * A supplier says which guarantee it keeps (see `ObserveGuarantee`), and
 * `./conformance.ts` holds it to that.
 */

import type {
  ProtocolInterfaceNode,
  ProtocolObserve,
} from "@bandeira-tech/b3nd-core/types";

/** `observe`, as a node has it. */
export type Observe = ProtocolObserve["observe"];

/**
 * What a supplier promises a follower.
 *
 *   - `live`: changes made while it listens, from writers it can see; no
 *     resume. A follower sweeps every start. (`SaveClient`'s emitter.)
 *   - `heartbeat`: resume points, so a follower can tell when it has
 *     caught up, but every resume is a gap. (A polling sweep.)
 *   - `resumable`: a resume point replays every change after it, from
 *     every writer, as long as the supplier still holds it; past that, a
 *     gap. (A journal, a replication slot.)
 */
export type ObserveGuarantee = "live" | "heartbeat" | "resumable";

/** An observe locator, taken apart. */
export interface ObserveLocator {
  /** The glob, without its query: `<prefix>**`. */
  pattern: string;
  /** The literal prefix of the pattern: ends in "/". */
  prefix: string;
  /** The cursor; "" asks for now; null when the locator has none. */
  cursor: string | null;
}

/**
 * Take an observe locator apart. Only patterns that end in `/**` are
 * understood here (what a follower observes); a query may carry `cursor`
 * and `x-` extensions, nothing else.
 */
export function parseObserveLocator(locator: string): ObserveLocator {
  if (typeof locator !== "string") {
    throw new Error(`observe: a locator is a string: ${locator}`);
  }
  const q = locator.indexOf("?");
  const pattern = q < 0 ? locator : locator.slice(0, q);
  if (!pattern.endsWith("/**") || pattern.slice(0, -2).includes("*")) {
    throw new Error(
      `observe: a resumable locator is <prefix>/** with no other wildcard: ${locator}`,
    );
  }
  let cursor: string | null = null;
  if (q >= 0) {
    for (const [key, value] of new URLSearchParams(locator.slice(q + 1))) {
      if (key === "cursor") cursor = value;
      else if (!key.startsWith("x-")) {
        throw new Error(`observe: unknown parameter ${key} in ${locator}`);
      }
    }
  }
  return { pattern, prefix: pattern.slice(0, -2), cursor };
}

/** The resume point of `pattern` at `token`. */
export function resumePoint(pattern: string, token: string): string {
  return `${pattern}?${new URLSearchParams({ cursor: token })}`;
}

/** What one element of a yielded batch is, for an observer of `pattern`. */
export function elementOf(
  pattern: string,
  element: string,
): "uri" | "resume" | "gap" {
  if (element === pattern) return "gap";
  if (element.startsWith(`${pattern}?`)) return "resume";
  return "uri";
}

/** The token a resume point carries. */
export function cursorOf(point: string): string {
  const { cursor } = parseObserveLocator(point);
  if (cursor === null) throw new Error(`observe: ${point} has no cursor`);
  return cursor;
}

/**
 * `node`, with `observe` supplied by `observe`: reads, receives and status
 * go to `node`. A supplier is attached this way, and whoever follows the
 * result sees a node like any other.
 */
export function withObserve(
  node: Pick<ProtocolInterfaceNode, "receive" | "read" | "status">,
  observe: Observe,
): ProtocolInterfaceNode {
  if (!node || typeof node.read !== "function") {
    throw new Error("withObserve: node is required");
  }
  if (typeof observe !== "function") {
    throw new Error("withObserve: observe is required");
  }
  return {
    receive: (outputs) => node.receive(outputs),
    read: (locators) => node.read(locators),
    observe,
    status: () => node.status(),
  };
}

/**
 * Something that says "look now": any stream whose yields only wake a
 * supplier early (an emitter in the writers' process, a Postgres
 * `LISTEN`, a probe of SQLite's `data_version`). A nudge carries nothing
 * the supplier trusts; missing one only delays a look to the next poll.
 */
export type Nudge = (signal: AbortSignal) => AsyncIterable<unknown>;

/**
 * Wait `ms`, or until `nudged` says to look, or `signal` aborts. Returns
 * a function to call between looks.
 */
export function waiter(
  ms: number,
  nudge: Nudge | null,
  signal: AbortSignal,
): () => Promise<void> {
  let wake: (() => void) | null = null;
  let nudged = false;
  if (nudge !== null) {
    (async () => {
      try {
        for await (const _ of nudge(signal)) {
          nudged = true;
          const w = wake as (() => void) | null;
          wake = null;
          w?.();
        }
      } catch {
        // A nudge that fails leaves the poll to do the work.
      }
    })();
  }
  return () =>
    new Promise<void>((resolve) => {
      if (signal.aborted || nudged) {
        nudged = false;
        return resolve();
      }
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        if (wake === done) wake = null;
        nudged = false;
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
      wake = done;
    });
}

/**
 * A nudge from another node's `observe`: typically the `SaveClient` the
 * writers in this process write through, so a supplier that reads a
 * journal looks the moment a local write lands instead of at its next
 * poll. Writers elsewhere are still found by the poll.
 */
export function observeNudge(
  node: Pick<ProtocolInterfaceNode, "observe">,
  pattern: string,
): Nudge {
  return (signal) => node.observe([pattern], signal);
}

export {
  bytesFingerprint,
  observeBySweep,
  type SweepObserveOptions,
} from "./sweep.ts";
export { dataVersionNudge } from "./sqlite.ts";
