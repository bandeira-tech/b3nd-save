/**
 * @module
 * What any supplier of `observe` must pass, whatever it is built on, held
 * to the guarantee it declares (`ObserveGuarantee` in `./mod.ts`).
 *
 * The check keeps a copy of the observed prefix the way a follower keeps
 * an index, by hand, so it tests the supplier and not `followStore`:
 *
 *   - URIs yielded are read and applied to the copy only when a resume
 *     point after them arrives, as a follower moves its saved point only
 *     once what came before is handed on; what is yielded after the last
 *     point is dropped when the consumer stops. Behind a `live` supplier,
 *     which gives no points, each batch is applied as it comes.
 *   - A gap is answered by sweeping: the whole prefix is listed and the
 *     copy replaced, every read after the gap.
 *   - A stop closes the subscription at the last resume point (sometimes
 *     while a batch of writes is landing, sometimes after one batch of a
 *     replay), more changes are made, and the consumer observes again
 *     from that point. A `live` supplier must refuse a cursor (the
 *     consumer then observes the bare pattern and sweeps); a `resumable`
 *     one must not answer a gap while it holds the point.
 *
 * After each phase the consumer waits for two idle batches (a look that
 * began after the last write found nothing new), or for a `live` supplier
 * until the copy agrees, and **the copy must equal the store**. A change
 * the supplier skipped leaves the copy behind and fails the check. When
 * the subject says how many changes a stopped point survives (`keeps`),
 * more than that while stopped must be answered with a gap.
 *
 * Order and count are not checked: observe says that a URI changed and
 * the consumer reads it, so a URI yielded twice, or two changes yielded as
 * one, lose nothing. A change undone before the supplier looked is not a
 * change the copy can miss.
 */

import type {
  Output,
  ProtocolInterfaceNode,
} from "@bandeira-tech/b3nd-core/types";
import { elementOf, type ObserveGuarantee } from "./mod.ts";

/** A supplier to check, over a store it can write to. */
export interface ObserveSubject {
  /** The node checked: its `observe`, and reads of what it names. */
  node: Pick<ProtocolInterfaceNode, "observe" | "read">;
  /** What the supplier declares. */
  guarantee: ObserveGuarantee;
  /** Observed as `<prefix>**`; ends in "/". */
  prefix: string;
  /**
   * Make changes the supplier is declared to see (through another client,
   * from another process: the subject's choice). Null deletes.
   */
  write(changes: [string, string | null][]): Promise<void>;
  /** A payload as `node` reads it, as the text written. */
  text(payload: unknown): string;
  /**
   * Changes a stopped resume point survives; absent: unbounded, and that
   * part of the check is skipped.
   */
  keeps?: number;
  /** Milliseconds a step may take before the check fails as stalled. */
  stepMs: number;
  close?: () => Promise<void> | void;
}

export interface ObserveReport {
  guarantee: ObserveGuarantee;
  /** Changes made in all, live and while stopped. */
  changes: number;
  /** Restarts made. */
  restarts: number;
  /** Restarts answered with a gap or a refusal: the consumer swept. */
  swept: number;
  /** URIs read because a resume replayed them, in all. */
  replayed: number;
}

/** A small seeded random source, so a failure can be run again. */
function random(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

/** Everything under `prefix`, as text. */
async function listAll(
  s: ObserveSubject,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let cursor: string | null = null;
  for (;;) {
    const params = new URLSearchParams({
      fn: "find",
      sortBy: "uri",
      limit: "500",
    });
    if (cursor !== null) params.set("cursor", cursor);
    const [row] = await s.node.read([`${s.prefix}**?${params}`]);
    const answer = (row?.[1] ?? []) as unknown[];
    const last = answer[answer.length - 1] as [string, { next?: unknown }];
    const slotted = Array.isArray(last) && last[1] !== null &&
      typeof last[1] === "object" && "next" in last[1];
    const rows = (slotted ? answer.slice(0, -1) : answer) as Output[];
    for (const [uri, payload] of rows) out.set(uri, s.text(payload));
    if (!slotted || last[1].next === null || rows.length === 0) return out;
    cursor = rows[rows.length - 1][0];
  }
}

/** One subscription, applied to `copy` by hand. */
class Consumer {
  readonly stop = new AbortController();
  /** The last resume point applied. */
  point: string | null = null;
  /** Yielded since the last point, not yet applied. */
  private held = new Set<string>();
  idles = 0;
  answered = false;
  gapFirst = false;
  gaps = 0;
  replayed = 0;
  failure: unknown = null;
  ended = false;
  private wake: (() => void) | null = null;
  private readonly iterator: AsyncIterator<readonly string[]>;
  readonly done: Promise<void>;

  constructor(
    private readonly s: ObserveSubject,
    readonly copy: Map<string, string>,
    locator: string,
    /** Stop on its own after this many batches. */
    private readonly stopAfter: number,
  ) {
    this.iterator = s.node.observe([locator], this.stop.signal)
      [Symbol.asyncIterator]();
    this.done = this.run();
  }

  private async apply(uris: Iterable<string>): Promise<void> {
    const list = [...uris];
    if (list.length === 0) return;
    for (const [uri, payload] of await this.s.node.read(list)) {
      if (payload === undefined || payload === null) this.copy.delete(uri);
      else this.copy.set(uri, this.s.text(payload));
    }
    this.replayed += list.length;
  }

  private async sweep(): Promise<void> {
    const all = await listAll(this.s);
    this.copy.clear();
    for (const [uri, text] of all) this.copy.set(uri, text);
  }

  private async run(): Promise<void> {
    const pattern = `${this.s.prefix}**`;
    let batches = 0;
    try {
      for (;;) {
        const step = await this.iterator.next();
        if (step.done) break;
        let uris = 0;
        let gapped = false;
        for (const value of step.value) {
          const kind = elementOf(pattern, value);
          if (kind === "gap") {
            if (!this.answered) this.gapFirst = true;
            this.gaps++;
            gapped = true;
            this.held.clear();
            await this.sweep();
          } else if (kind === "resume") {
            await this.apply(this.held);
            this.held.clear();
            this.point = value;
          } else {
            uris++;
            this.held.add(value);
          }
          this.answered = true;
        }
        if (this.s.guarantee === "live") {
          await this.apply(this.held);
          this.held.clear();
        }
        if (uris === 0 && !gapped && this.point !== null) this.idles++;
        this.poke();
        if (++batches >= this.stopAfter || this.stop.signal.aborted) break;
      }
    } catch (e) {
      if (!this.stop.signal.aborted) this.failure = e;
    } finally {
      this.ended = true;
      this.poke();
      this.iterator.return?.().catch(() => {});
    }
  }

  private poke(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  /** Resolves when `ok()` holds; false when the stream ends first. */
  async until(
    ok: () => boolean | Promise<boolean>,
    ms: number,
    what: string,
  ): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (!(await ok())) {
      if (this.ended) return false;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`observe conformance: ${what}: stalled`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.wake = null;
          resolve();
        }, Math.min(left, 25));
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    return true;
  }

  async close(): Promise<void> {
    this.stop.abort();
    await this.done;
  }
}

/**
 * Check `make()`'s supplier over `uris` distinct URIs: changes while it
 * listens, then `rounds` stops and resumes, from `seed`.
 */
export async function observeConformance(
  make: () => Promise<ObserveSubject>,
  { seed, rounds, uris }: { seed: number; rounds: number; uris: number },
): Promise<ObserveReport> {
  const subject = await make();
  try {
    return await check(subject, random(seed), rounds, uris);
  } finally {
    await subject.close?.();
  }
}

async function check(
  s: ObserveSubject,
  rand: () => number,
  rounds: number,
  count: number,
): Promise<ObserveReport> {
  const pattern = `${s.prefix}**`;
  const report: ObserveReport = {
    guarantee: s.guarantee,
    changes: 0,
    restarts: 0,
    swept: 0,
    replayed: 0,
  };
  const copy = new Map<string, string>();
  let made = 0;
  const write = async (n: number): Promise<void> => {
    while (n > 0) {
      const k = Math.min(n, 1 + Math.floor(rand() * 7));
      const batch: [string, string | null][] = [];
      for (let i = 0; i < k; i++) {
        const uri = `${s.prefix}k/${Math.floor(rand() * count)}`;
        batch.push([uri, rand() < 0.2 ? null : `v${made++}`]);
      }
      await s.write(batch);
      report.changes += k;
      n -= k;
    }
  };
  const agrees = async (): Promise<string | null> => {
    const store = await listAll(s);
    for (const [uri, text] of store) {
      if (copy.get(uri) !== text) {
        return `${uri}: the store holds ${text}, the copy ${copy.get(uri)}`;
      }
    }
    for (const uri of copy.keys()) {
      if (!store.has(uri)) return `${uri}: deleted, and still in the copy`;
    }
    return null;
  };
  /** Wait until whatever was made before now is applied; check the copy. */
  const settle = async (c: Consumer, what: string) => {
    if (s.guarantee === "live") {
      await c.until(async () => (await agrees()) === null, s.stepMs, what);
    } else {
      const need = c.idles + 2;
      const alive = await c.until(() => c.idles >= need, s.stepMs, what);
      if (!alive) {
        throw new Error(
          `observe conformance: ${what}: the stream ended: ${c.failure}`,
        );
      }
    }
    const differs = await agrees();
    if (differs !== null) {
      throw new Error(`observe conformance: ${what}: missed ${differs}`);
    }
  };
  const answer = async (c: Consumer, what: string): Promise<boolean> =>
    await c.until(() => c.answered, s.stepMs, what);

  // Listening: an empty cursor.
  let c = new Consumer(s, copy, `${pattern}?cursor=`, Infinity);
  const took = await answer(c, "answering an empty cursor").catch(() => false);
  if (s.guarantee === "live") {
    if (took) {
      throw new Error(
        "observe conformance: a live supplier must refuse a cursor, and this one took it",
      );
    }
    await c.close();
    c = new Consumer(s, copy, pattern, Infinity);
    await c.until(() => true, s.stepMs, "subscribing");
    copy.clear();
    for (const [uri, text] of await listAll(s)) copy.set(uri, text);
  } else if (!took || !c.gapFirst || c.point === null) {
    throw new Error(
      `observe conformance: a ${s.guarantee} supplier answers an empty cursor with a gap and a resume point (${c.failure})`,
    );
  }
  await write(count);
  await settle(c, "following live changes");

  for (let round = 0; round < rounds; round++) {
    // Stop at the last point, sometimes while a batch lands.
    const landing = write(1 + Math.floor(rand() * 20));
    if (rand() < 0.5) await new Promise((r) => setTimeout(r, 0));
    await c.close();
    await landing;
    await write(1 + Math.floor(rand() * 40));
    report.restarts++;
    if (s.guarantee === "live") {
      // Nothing to resume from: observe bare, and sweep.
      c = new Consumer(s, copy, pattern, Infinity);
      copy.clear();
      for (const [uri, text] of await listAll(s)) copy.set(uri, text);
      report.swept++;
      await write(1 + Math.floor(rand() * 10));
      await settle(c, `round ${round}, after a sweep`);
      continue;
    }
    const point = c.point!;
    // Sometimes stop again after one batch of the replay.
    if (rand() < 0.3) {
      c = new Consumer(s, copy, point, 1);
      await c.done;
      if (c.failure !== null) {
        throw new Error(`observe conformance: resuming failed: ${c.failure}`);
      }
      report.replayed += c.replayed;
      if (c.gapFirst) report.swept++;
    }
    const from = c.point!;
    c = new Consumer(s, copy, from, Infinity);
    await answer(c, `round ${round}, answering a resume`);
    if (c.failure !== null) {
      throw new Error(`observe conformance: resuming failed: ${c.failure}`);
    }
    if (c.gapFirst) {
      report.swept++;
      if (s.guarantee === "resumable") {
        throw new Error(
          `observe conformance: a resumable supplier answered a gap for ${from}, which it holds`,
        );
      }
    }
    await settle(c, `round ${round}, after resuming from ${from}`);
    report.replayed += c.replayed;
  }

  if (s.keeps !== undefined && s.guarantee === "resumable") {
    await c.close();
    const point = c.point!;
    await write(s.keeps + 5);
    report.restarts++;
    c = new Consumer(s, copy, point, Infinity);
    await answer(c, "answering a point let go");
    if (!c.gapFirst) {
      throw new Error(
        `observe conformance: ${
          s.keeps + 5
        } changes past a point kept for ${s.keeps}, and no gap`,
      );
    }
    report.swept++;
    await settle(c, "after a point let go");
  }
  await c.close();
  return report;
}
