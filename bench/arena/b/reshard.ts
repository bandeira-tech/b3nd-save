/**
 * Moving a URI prefix from one b3nd node to another while both serve,
 * with node operations only:
 *
 *   - `pages`: read the prefix on the source as a paged
 *     `<prefix>**?fn=find&limit=` and follow each page's cursor slot;
 *   - `copyPrefix`: send each page to the target (`receive`, through a
 *     b3nd-core `Rig` with the target as its one route), then read the
 *     page's URIs back from the target before the next page goes; a row
 *     still absent after a while is read again on the source and sent
 *     again, unless the source no longer holds it;
 *   - `reconcile`: page both sides, and for every URI where they differ
 *     read both again and set the target to what the source holds (a
 *     send, or a removal handed to the target's in-process worker); the
 *     caller repeats it until a pass reads both sides equal;
 *   - `retire`: page the source and hand every URI to the source's
 *     in-process worker for removal.
 *
 * `receive` is fire-and-forget: it promises nothing about settlement.
 * Every step here confirms by `read` what it sent; `op.settled` is only
 * timed, as a figure, never taken as proof.
 *
 * Removals never travel over HTTP: b3nd-move's binding has no delete, on
 * purpose. The caller passes `remove`, which reaches the node's own
 * process (in the arena: its stdin worker, `b/node.ts`).
 *
 * The routing (which node the rig sends reads and writes to) is the
 * caller's: the arena turns on a dual-write window before `copyPrefix`
 * and flips the read route after `reconcile` finds both sides equal.
 */

import { connection, Rig } from "@bandeira-tech/b3nd-core";
import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";

type Reader = Pick<ProtocolInterfaceNode, "read">;
type Remove = (uris: string[]) => Promise<void>;

/** A payload as it comes back in a listing: bytes, or 0.21's JSON slot. */
export function bytesOf(p: unknown): Uint8Array | null {
  if (p instanceof Uint8Array) return p;
  if (p && typeof p === "object" && !Array.isArray(p) && "0" in p) {
    return Uint8Array.from(Object.values(p as Record<string, number>));
  }
  return null;
}

/** Every row under `prefix`, a page at a time, in URI order. */
export async function* pages(
  node: Reader,
  prefix: string,
  limit: number,
): AsyncGenerator<[string, Uint8Array][]> {
  let locator: string | null = `${prefix}**?fn=find&limit=${limit}`;
  while (locator !== null) {
    const got: Output[] = await node.read([locator]);
    const answer = got[0][1] as Output[];
    const rows: [string, Uint8Array][] = [];
    locator = null;
    for (const row of answer) {
      const bytes = bytesOf(row[1]);
      if (bytes !== null) {
        rows.push([row[0], bytes]);
        continue;
      }
      // The cursor slot ends a page: `[cursorUri, { next }]`.
      const next = (row[1] as { next?: unknown } | null)?.next;
      if (typeof next === "string") locator = row[0];
    }
    if (rows.length > 0) yield rows;
  }
}

/** What a page holds, as a map. */
async function snapshot(
  node: Reader,
  prefix: string,
  limit: number,
): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>();
  for await (const page of pages(node, prefix, limit)) {
    for (const [uri, bytes] of page) out.set(uri, bytes);
  }
  return out;
}

const same = (a: Uint8Array | null, b: Uint8Array | null) => {
  if (a === null || b === null) return a === b;
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
};

/** Sends to one node: fire and forget, with the settlement only timed. */
export interface Sender {
  send(outputs: Output[]): Promise<void>;
  /** ms from each send to its `op.settled`, once `drain` resolved. */
  settledMs: number[];
  /** Routes the rig reported refused (information only). */
  refused: number;
  drain(): Promise<void>;
}

export function sender(target: ProtocolInterfaceNode, id: string): Sender {
  const c = connection(target, ["**"], { id });
  const rig = new Rig({ routes: { receive: [c], read: [c], observe: [c] } });
  const pending: Promise<unknown>[] = [];
  const s: Sender = {
    settledMs: [],
    refused: 0,
    async send(outputs) {
      const t = performance.now();
      const op = rig.receive(outputs);
      op.on("route:error", () => {
        s.refused++;
      });
      await op;
      pending.push(
        op.settled.then(
          () => s.settledMs.push(performance.now() - t),
          () => {},
        ),
      );
    },
    async drain() {
      await Promise.all(pending);
    },
  };
  return s;
}

/** Try a node operation again a few times before giving up. */
async function retried<T>(fn: () => Promise<T>, tries = 5): Promise<T> {
  for (let i = 1;; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw e;
      await new Promise((r) => setTimeout(r, 200 * i));
    }
  }
}

export interface CopyStats {
  outputs: number;
  bytes: number;
  pages: number;
  /** Rows sent again because the read-back did not find them. */
  resent: number;
  /** Read-back requests to the target (up to 100 URIs each). */
  readBacks: number;
  ms: number;
}

/**
 * Copy every row under `prefix` from `from` into `to`. Each page is sent,
 * then read back from the target before the next page goes: the read is
 * the confirmation, and it paces the copy to what the target absorbs. A
 * row still absent after `patienceMs` is read again at the source and
 * sent again, unless the source no longer holds it (removed meanwhile).
 */
export async function copyPrefix(
  from: Reader,
  to: Sender,
  toRead: Reader,
  prefix: string,
  limit: number,
  patienceMs = 2000,
): Promise<CopyStats> {
  const t = performance.now();
  const s: CopyStats = {
    outputs: 0,
    bytes: 0,
    pages: 0,
    resent: 0,
    readBacks: 0,
    ms: 0,
  };
  for await (const page of pages(from, prefix, limit)) {
    await retried(() => to.send(page));
    s.outputs += page.length;
    s.pages++;
    for (const [uri, bytes] of page) s.bytes += uri.length + bytes.byteLength;
    let absent = page.map(([uri]) => uri);
    let since = performance.now();
    for (let wait = 10; absent.length > 0; wait = Math.min(wait * 2, 400)) {
      const still: string[] = [];
      for (let i = 0; i < absent.length; i += 100) {
        const uris = absent.slice(i, i + 100);
        const got = await toRead.read(uris);
        s.readBacks++;
        uris.forEach((uri, k) => {
          if (bytesOf(got[k][1]) === null) still.push(uri);
        });
      }
      absent = still;
      if (absent.length === 0) break;
      if (performance.now() - since > patienceMs) {
        for (let i = 0; i < absent.length; i += 100) {
          const uris = absent.slice(i, i + 100);
          const now = await from.read(uris);
          const again: Output[] = [];
          uris.forEach((uri, k) => {
            const bytes = bytesOf(now[k][1]);
            if (bytes !== null) again.push([uri, bytes]);
          });
          const gone = new Set(
            uris.filter((_, k) => bytesOf(now[k][1]) === null),
          );
          absent = absent.filter((u) => !gone.has(u));
          if (again.length) await retried(() => to.send(again));
          s.resent += again.length;
        }
        since = performance.now();
      }
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  s.ms = performance.now() - t;
  return s;
}

export interface ReconcileStats {
  /** URIs that differed when both sides were paged. */
  differed: number;
  /** Of those, still different when read again: set to the source's. */
  written: number;
  removed: number;
  ms: number;
}

/**
 * One pass: make `to` hold what `from` holds under `prefix`. A URI seen
 * different is read again on both sides before anything is changed, so a
 * write landing between the two pages is not taken for a difference.
 */
export async function reconcile(
  from: Reader,
  to: Reader,
  toWrite: (outputs: Output[]) => Promise<void>,
  removeOnTo: Remove,
  prefix: string,
  limit: number,
): Promise<ReconcileStats> {
  const t = performance.now();
  const [a, b] = await Promise.all([
    snapshot(from, prefix, limit),
    snapshot(to, prefix, limit),
  ]);
  const differ: string[] = [];
  for (const [uri, bytes] of a) {
    if (!same(bytes, b.get(uri) ?? null)) differ.push(uri);
  }
  for (const uri of b.keys()) if (!a.has(uri)) differ.push(uri);
  const s: ReconcileStats = {
    differed: differ.length,
    written: 0,
    removed: 0,
    ms: 0,
  };
  for (let i = 0; i < differ.length; i += 100) {
    const uris = differ.slice(i, i + 100);
    const [now, there] = await Promise.all([
      from.read(uris),
      to.read(uris),
    ]);
    const write: Output[] = [];
    const remove: string[] = [];
    uris.forEach((uri, k) => {
      const src = bytesOf(now[k][1]);
      const dst = bytesOf(there[k][1]);
      if (same(src, dst)) return;
      if (src === null) remove.push(uri);
      else write.push([uri, src]);
    });
    if (write.length) await retried(() => toWrite(write));
    if (remove.length) await retried(() => removeOnTo(remove));
    s.written += write.length;
    s.removed += remove.length;
  }
  s.ms = performance.now() - t;
  return s;
}

/** Remove every row under `prefix` from `from`, in its own process. */
export async function retire(
  from: Reader,
  removeOnFrom: Remove,
  prefix: string,
  limit: number,
): Promise<{ removed: number; ms: number }> {
  const t = performance.now();
  // Collect first: removing while paging would move the cursor's ground.
  const uris = [...(await snapshot(from, prefix, limit)).keys()];
  for (let i = 0; i < uris.length; i += limit) {
    const batch = uris.slice(i, i + limit);
    await retried(() => removeOnFrom(batch));
  }
  return { removed: uris.length, ms: performance.now() - t };
}

/** Rows under `prefix` on `node`, for the checks after a move. */
export const rowsUnder = snapshot;
