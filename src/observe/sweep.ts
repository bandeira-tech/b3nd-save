/**
 * @module
 * `observe` supplied by listing: list the observed prefix every
 * `interval`, compare each record's fingerprint with the listing before,
 * and yield what was added, changed or removed. It needs nothing of the
 * store but reads, so it is the fallback for stores with no unit across
 * keys (fs, S3, IPFS), where no journal can be kept.
 *
 * It sees every writer, in any process, that writes where it lists. It
 * keeps its last listing in memory only, so it cannot resume: it yields a
 * gap first, once its first listing is done (what changed before that is
 * not its to tell), and every resume point it yields is a heartbeat that
 * resumes to a gap. Its guarantee is `heartbeat` (see `./mod.ts`).
 *
 * A change and its undoing between two listings are not seen, nor are
 * two changes to one record told apart: it says what differs, not what
 * happened. Every listing reads every record under the prefix, so the
 * interval has to be longer than a listing takes, which grows with the
 * prefix.
 */

import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { type Observe, parseObserveLocator, resumePoint } from "./mod.ts";

export interface SweepObserveOptions {
  /** Where the prefix is listed from. */
  node: Pick<ProtocolInterfaceNode, "read">;
  /** Milliseconds from the end of one listing to the start of the next. */
  interval: number;
  /** Records per page of a listing. */
  limit: number;
  /**
   * What tells one version of a record from another, from its payload as
   * `node` reads it. `bytesFingerprint` for byte payloads.
   */
  fingerprint: (payload: unknown) => string;
}

/** A 53-bit hash of a byte payload, as a string: cyrb53. */
export function bytesFingerprint(payload: unknown): string {
  if (!(payload instanceof Uint8Array)) {
    throw new Error(`bytesFingerprint: not bytes: ${typeof payload}`);
  }
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < payload.length; i++) {
    const c = payload[i];
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36) + ":" +
    payload.length.toString(36);
}

function settle(options: SweepObserveOptions): SweepObserveOptions {
  const who = "observeBySweep";
  const o = options ?? ({} as SweepObserveOptions);
  if (!o.node || typeof o.node.read !== "function") {
    throw new Error(`${who}: node is required, with read`);
  }
  if (typeof o.interval !== "number" || !(o.interval >= 0)) {
    throw new Error(`${who}: interval must be milliseconds, 0 or more`);
  }
  if (!Number.isInteger(o.limit) || o.limit < 1) {
    throw new Error(`${who}: limit must be a whole number above 0`);
  }
  if (typeof o.fingerprint !== "function") {
    throw new Error(`${who}: fingerprint is required`);
  }
  return o;
}

/** Every record under `prefix`, as uri → fingerprint. */
async function listing(
  o: SweepObserveOptions,
  prefix: string,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let cursor: string | null = null;
  for (;;) {
    const params = new URLSearchParams({
      fn: "find",
      sortBy: "uri",
      limit: String(o.limit),
    });
    if (cursor !== null) params.set("cursor", cursor);
    const [row] = await o.node.read([`${prefix}**?${params}`]);
    const answer = row?.[1];
    if (!Array.isArray(answer)) {
      throw new Error(`observeBySweep: ${prefix} answered ${answer}`);
    }
    const last = answer[answer.length - 1] as [string, { next?: unknown }];
    const slotted = Array.isArray(last) && last[1] !== null &&
      typeof last[1] === "object" && "next" in last[1];
    const rows = (slotted ? answer.slice(0, -1) : answer) as Output[];
    for (const [uri, payload] of rows) out.set(uri, o.fingerprint(payload));
    if (!slotted || last[1].next === null || rows.length === 0) return out;
    cursor = rows[rows.length - 1][0];
  }
}

/** `observe` by listing and comparing: see the module comment. */
export function observeBySweep(options: SweepObserveOptions): Observe {
  const o = settle(options);
  return async function* (locators, signal) {
    if (locators.length !== 1) {
      throw new Error("observeBySweep: observe one locator at a time");
    }
    // Any cursor is answered with a gap: nothing is kept to resume from.
    const { pattern, prefix } = parseObserveLocator(locators[0]);
    const instance = crypto.randomUUID().slice(0, 8);
    let round = 0;
    let known = await listing(o, prefix);
    yield [pattern, resumePoint(pattern, `${instance}.${round}`)];
    while (!signal.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, o.interval);
        signal.addEventListener("abort", done, { once: true });
      });
      if (signal.aborted) return;
      const now = await listing(o, prefix);
      const changed: string[] = [];
      for (const [uri, print] of now) {
        if (known.get(uri) !== print) changed.push(uri);
      }
      for (const uri of known.keys()) if (!now.has(uri)) changed.push(uri);
      known = now;
      round++;
      const point = resumePoint(pattern, `${instance}.${round}`);
      for (let i = 0; i + o.limit < changed.length; i += o.limit) {
        yield changed.slice(i, i + o.limit);
      }
      const tail = changed.length === 0
        ? []
        : changed.slice(Math.floor((changed.length - 1) / o.limit) * o.limit);
      yield [...tail, point];
    }
  };
}
