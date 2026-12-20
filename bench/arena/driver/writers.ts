/**
 * Writes, as each app makes them, to every architecture: the A backends
 * through their own write endpoints, the b3nd nodes through `receive`.
 * Each architecture has a lane: writes go out in order, one at a time, and
 * a failed write waits at the head and is tried again, so a node that was
 * down ends with the same records as the others.
 *
 * The driver keeps the truth: what every app holds, as it was asked to.
 */

import { HttpClient, httpOutputsFrame } from "../move.ts";
import type { Output } from "@bandeira-tech/b3nd-core/types";
import type { AppEntry } from "../apps/registry.ts";
import type { Fields } from "../apps/model.ts";
import { recordUri, type SeedRecord, type SeedSibling } from "../world.ts";
import { foldOutput, recordOutputs } from "../b/seed.ts";
import type { Arch } from "./omnibar.ts";

export interface Live {
  fields: Fields;
  siblings: string[];
}

/** What every app holds, by `app|place`, then id. */
export class Truth {
  readonly held = new Map<string, Map<string, Live>>();
  private readonly counters = new Map<string, number>();
  readonly dirty = new Set<string>();

  add(r: SeedRecord): void {
    const k = `${r.app}|${r.place}`;
    let m = this.held.get(k);
    if (!m) this.held.set(k, m = new Map());
    m.set(r.id, {
      fields: r.fields,
      siblings: (r.siblings ?? []).map((s) => s.suffix),
    });
    const n = Number(r.id.slice(1));
    if (n > (this.counters.get(k) ?? 0)) this.counters.set(k, n);
  }
  nextId(app: string, place: string): number {
    const k = `${app}|${place}`;
    const n = (this.counters.get(k) ?? 0) + 1;
    this.counters.set(k, n);
    return n;
  }
  of(app: string, place: string): Map<string, Live> {
    const k = `${app}|${place}`;
    let m = this.held.get(k);
    if (!m) this.held.set(k, m = new Map());
    return m;
  }
}

export interface WriteOp {
  kind: "put" | "delete" | "fold";
  entry: AppEntry;
  place: string;
  id: string;
  token: string;
  fields?: Fields;
  siblings?: SeedSibling[];
  /** Leaves to take out with a delete. */
  gone?: string[];
  children?: [string, Fields][];
}

export interface Target {
  arch: Arch;
  apply(op: WriteOp): Promise<void>;
}

export function aTarget(
  arch: Arch,
  portOf: (app: string) => number | null,
): Target {
  return {
    arch,
    async apply(op) {
      if (op.kind === "fold") return; // A keeps no listing folds
      const app = op.entry.model.name;
      const port = portOf(app);
      if (port === null) throw new Error(`${app} has no service`);
      const res = await fetch(
        `http://127.0.0.1:${port}/api/${app}/${op.kind}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${op.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            place: op.place,
            id: op.id,
            fields: op.fields,
            siblings: op.siblings,
          }),
          signal: AbortSignal.timeout(10_000),
        },
      );
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${text}`);
    },
  };
}

const codec = httpOutputsFrame();

/**
 * B: records are written over HTTP (`receive`), as an app's client writes
 * them. A delete does not travel over HTTP (the binding refuses it): it is
 * handed to the app's worker inside the node's own process (`remove`).
 */
export function bTarget(
  arch: Arch,
  url: () => string,
  remove: (app: string, uris: string[]) => Promise<void>,
): Target {
  return {
    arch,
    async apply(op) {
      const app = op.entry.model.name;
      const uri = recordUri(op.place, app, op.id);
      if (op.kind === "delete") {
        return await remove(app, [uri, ...(op.gone ?? []).map((x) => uri + x)]);
      }
      const c = new HttpClient({
        url: url(),
        codec,
        timeout: 10_000,
        headers: { authorization: `Bearer ${op.token}` },
      });
      let outputs: Output[];
      if (op.kind === "put") {
        outputs = recordOutputs(op.entry, {
          app,
          place: op.place,
          id: op.id,
          fields: op.fields!,
          siblings: op.siblings,
        });
      } else {
        outputs = [foldOutput(op.place, app, op.children!)];
      }
      const results = await c.receive(outputs);
      const refused = results.find((r) => !r.accepted);
      if (refused) throw new Error(`refused: ${refused.error}`);
    },
  };
}

/** One architecture's writes, in order, retried at the head. */
export class Lane {
  private readonly queue: { op: WriteOp; at: number }[] = [];
  private running = false;
  failures = 0;
  done = 0;
  /** ms from a write's last attempt to its acknowledgement. */
  readonly acks: number[] = [];
  lastError: string | null = null;

  constructor(
    readonly target: Target,
    private readonly retryMs: number,
    /** Told of each write when it is pushed and when it is acknowledged. */
    private readonly watch?: {
      pushed(op: WriteOp): void;
      acked(op: WriteOp): void;
    },
  ) {}

  get queued(): number {
    return this.queue.length;
  }

  push(op: WriteOp): void {
    this.queue.push({ op, at: performance.now() });
    this.watch?.pushed(op);
    if (!this.running) this.pump();
  }

  private async pump(): Promise<void> {
    this.running = true;
    while (this.queue.length > 0) {
      const { op } = this.queue[0];
      const t = performance.now();
      try {
        await this.target.apply(op);
        this.acks.push(performance.now() - t);
        if (this.acks.length > 5000) this.acks.splice(0, 1000);
        this.queue.shift();
        this.watch?.acked(op);
        this.done++;
        this.lastError = null;
      } catch (e) {
        this.failures++;
        this.lastError = e instanceof Error
          ? e.message.slice(0, 160)
          : String(e);
        await new Promise((r) => setTimeout(r, this.retryMs));
      }
    }
    this.running = false;
  }

  /** Resolves when nothing is queued. */
  async drained(timeoutMs: number): Promise<boolean> {
    const t = performance.now();
    while (this.queue.length > 0 || this.running) {
      if (performance.now() - t > timeoutMs) return false;
      await new Promise((r) => setTimeout(r, 100));
    }
    return true;
  }
}
