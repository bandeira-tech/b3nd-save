/**
 * The omnibar, once per architecture. For a person and what they typed it
 * asks every (app × place) they reach and merges the answers:
 *
 *   - A1, A2: one HTTP request per (app × place), in parallel, to each
 *     app's own search endpoint;
 *   - B-*: one b3nd `read` holding one search locator per grant;
 *   - B0: one b3nd `read` holding one unpaged `<place>/<app>/**?fn=find`
 *     per target, matched here, case-insensitive substring over the
 *     decoded records: a client that fans out unpaged finds and matches
 *     locally.
 */

import { HttpClient, httpOutputsFrame } from "../move.ts";
import type { Output } from "@bandeira-tech/b3nd-core/types";
import type { AppEntry } from "../apps/registry.ts";
import type { Fields } from "../apps/model.ts";
import { type Person, placeRoot } from "../world.ts";
import { closeTrace, openTrace, type Trace } from "./measure.ts";

export type Arch =
  | "A1"
  | "A2"
  | "B0"
  | "B-FTS5"
  | "B-ES"
  | "B-Neo4j"
  | "B-routed"
  | "B-fanout";
export const ARCHS: Arch[] = [
  "A1",
  "A2",
  "B0",
  "B-FTS5",
  "B-ES",
  "B-Neo4j",
  "B-routed",
  "B-fanout",
];

export interface Hit {
  app: string;
  place: string;
  id: string;
  fields?: Fields;
}

export interface Answer {
  /** Every target answered. */
  ok: boolean;
  /** Targets (or the whole read) that failed, with why. */
  failed: { what: string; error: string }[];
  hits: Hit[];
  /** Rows that crossed the wire. */
  rows: number;
  /** URI and payload bytes of the rows, before any wire encoding. */
  raw: number;
  trace: Trace;
  e2e: number;
}

export type Mode = "page" | "all";

export interface Backend {
  arch: Arch;
  search(
    person: Person,
    q: string,
    apps: AppEntry[],
    places: string[],
    mode: Mode,
  ): Promise<Answer>;
}

const LIMIT = 5;
const codec = httpOutputsFrame();

/** A: one request per (app × place). */
export function aBackend(
  arch: Arch,
  portOf: (app: string) => number | null,
  timeoutMs: number,
): Backend {
  return {
    arch,
    async search(person, q, apps, places, mode) {
      const id = openTrace();
      const t = performance.now();
      const failed: Answer["failed"] = [];
      const hits: Hit[] = [];
      let raw = 0;
      await Promise.all(
        apps.flatMap((e) =>
          places.map(async (place) => {
            const app = e.model.name;
            const port = portOf(app);
            try {
              if (port === null) throw new Error("no such service");
              const res = await fetch(
                `http://127.0.0.1:${port}/api/${app}/search?place=${
                  encodeURIComponent(place)
                }&q=${encodeURIComponent(q)}&limit=${
                  mode === "page" ? LIMIT : 100000
                }`,
                {
                  headers: {
                    authorization: `Bearer ${person.token}`,
                    "x-arena-trace": id,
                  },
                  signal: AbortSignal.timeout(timeoutMs),
                },
              );
              const text = await res.text();
              if (!res.ok) throw new Error(`HTTP ${res.status} ${text}`);
              raw += text.length;
              const body = JSON.parse(text) as {
                results: ({ id: string } & Fields)[];
              };
              for (const { id: rid, ...fields } of body.results) {
                hits.push({ app, place, id: rid, fields });
              }
            } catch (e) {
              failed.push({ what: `${app} @ ${place}`, error: short(e) });
            }
          })
        ),
      );
      const e2e = performance.now() - t;
      return {
        ok: failed.length === 0,
        failed,
        hits,
        rows: hits.length,
        raw,
        trace: closeTrace(id),
        e2e,
      };
    },
  };
}

const short = (e: unknown) =>
  (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 200);

function client(url: string, token: string, trace: string, timeoutMs: number) {
  return new HttpClient({
    url,
    codec,
    timeout: timeoutMs,
    headers: { authorization: `Bearer ${token}`, "x-arena-trace": trace },
  });
}

/**
 * A payload as it comes back in a listing over b3nd-move 0.21's HTTP
 * binding: a listing travels as one JSON slot, so its bytes arrive as an
 * object of numbered keys.
 */
export function bytesOf(p: unknown): Uint8Array | null {
  if (p instanceof Uint8Array) return p;
  if (p && typeof p === "object" && !Array.isArray(p) && "0" in p) {
    return Uint8Array.from(Object.values(p as Record<string, number>));
  }
  return null;
}

const idOf = (uri: string) => uri.slice(uri.lastIndexOf("/") + 1);

/** B with a search engine: one read, one locator per grant. */
export function bBackend(
  arch: Arch,
  url: () => string,
  timeoutMs: number,
): Backend {
  return {
    arch,
    async search(person, q, apps, places, mode) {
      const id = openTrace();
      const t = performance.now();
      const c = client(url(), person.token, id, timeoutMs);
      const failed: Answer["failed"] = [];
      const hits: Hit[] = [];
      let rows = 0;
      let raw = 0;
      const targets = apps.flatMap((e) =>
        places.map((place) => ({ e, place }))
      );
      const locatorOf = ({ e, place }: typeof targets[number]) =>
        `${placeRoot(place)}${e.model.name}/{id}?search=${
          encodeURIComponent(q)
        }&limit=${mode === "page" ? LIMIT : 1000}&format=${
          mode === "page" ? "records" : "uris"
        }&x-search.index=${e.declaration.name}@${e.declaration.version}`;
      let asks = targets.map((tg) => ({ tg, locator: locatorOf(tg) }));
      try {
        while (asks.length > 0) {
          const answers = await c.read(asks.map((a) => a.locator));
          const more: typeof asks = [];
          answers.forEach(([, answer], i) => {
            const { tg } = asks[i];
            const list = answer as unknown[];
            for (const row of list) {
              if (typeof row === "string") {
                rows++;
                raw += row.length;
                hits.push({
                  app: tg.e.model.name,
                  place: tg.place,
                  id: idOf(row),
                });
              } else if (Array.isArray(row) && bytesOf(row[1]) !== null) {
                const uri = row[0] as string;
                const bytes = bytesOf(row[1])!;
                rows++;
                raw += uri.length + bytes.byteLength;
                hits.push({
                  app: tg.e.model.name,
                  place: tg.place,
                  id: idOf(uri),
                  fields: tg.e.model.decode(bytes),
                });
              } else if (Array.isArray(row) && typeof row[0] === "string") {
                // The cursor slot: page on only when every match is asked.
                const next = (row[1] as { next: unknown })?.next;
                if (mode === "all" && next !== null && next !== undefined) {
                  more.push({ tg, locator: row[0] });
                }
              }
            }
          });
          asks = more;
        }
      } catch (e) {
        failed.push({ what: "the read", error: short(e) });
      }
      const e2e = performance.now() - t;
      return {
        ok: failed.length === 0,
        failed,
        hits: failed.length ? [] : hits,
        rows,
        raw,
        trace: closeTrace(id),
        e2e,
      };
    },
  };
}

/** Every string in a decoded record, for a substring match. */
function flat(v: unknown): string {
  if (typeof v === "string" || typeof v === "number") return String(v);
  if (Array.isArray(v)) return v.map(flat).join(" ");
  if (v && typeof v === "object") return Object.values(v).map(flat).join(" ");
  return "";
}

/** B0: one read of unpaged finds, matched here. */
export function b0Backend(url: () => string, timeoutMs: number): Backend {
  return {
    arch: "B0",
    async search(person, q, apps, places) {
      const id = openTrace();
      const t = performance.now();
      const c = client(url(), person.token, id, timeoutMs);
      const failed: Answer["failed"] = [];
      const hits: Hit[] = [];
      let rows = 0;
      let raw = 0;
      const needle = q.toLowerCase();
      const targets = apps.flatMap((e) =>
        places.map((place) => ({ e, place }))
      );
      try {
        const answers = await c.read(
          targets.map(({ e, place }) =>
            `${placeRoot(place)}${e.model.name}/**?fn=find`
          ),
        );
        answers.forEach(([, answer], i) => {
          const { e, place } = targets[i];
          const record = new RegExp(`/${e.model.name}/[a-z]\\d{6}$`);
          for (const row of answer as Output[]) {
            const uri = row[0];
            const bytes = bytesOf(row[1]);
            if (bytes === null) continue;
            rows++;
            raw += uri.length + bytes.byteLength;
            if (!record.test(uri)) continue;
            let fields: Fields;
            try {
              fields = e.model.decode(bytes);
            } catch {
              continue;
            }
            if (flat(fields).toLowerCase().includes(needle)) {
              hits.push({ app: e.model.name, place, id: idOf(uri), fields });
            }
          }
        });
      } catch (e) {
        failed.push({ what: "the read", error: short(e) });
      }
      const e2e = performance.now() - t;
      return {
        ok: failed.length === 0,
        failed,
        hits: failed.length ? [] : hits,
        rows,
        raw,
        trace: closeTrace(id),
        e2e,
      };
    },
  };
}

/** B0, run in `b0-worker.ts` so its parsing stays off the driver's loop. */
export function b0InWorker(url: () => string, timeoutMs: number): Backend {
  const worker = new Worker(new URL("./b0-worker.ts", import.meta.url).href, {
    type: "module",
  });
  const waiting = new Map<number, (a: Answer) => void>();
  let next = 0;
  worker.onmessage = (ev: MessageEvent<{ id: number; answer: Answer }>) => {
    waiting.get(ev.data.id)?.(ev.data.answer);
    waiting.delete(ev.data.id);
  };
  return {
    arch: "B0",
    search(person, q, apps, places, mode) {
      const id = next++;
      return new Promise<Answer>((resolve) => {
        waiting.set(id, resolve);
        worker.postMessage({
          id,
          url: url(),
          timeoutMs,
          person,
          q,
          apps: apps.map((e) => e.model.name),
          places,
          mode,
        });
      });
    },
  };
}

/**
 * B-fanout: the same per-app search nodes as B-routed, without the rig.
 * The client sends one read per app's node, in parallel, so a dead node
 * loses that app's targets only.
 */
export function bFanoutBackend(
  urlOf: (app: string) => string | null,
  timeoutMs: number,
): Backend {
  return {
    arch: "B-fanout",
    async search(person, q, apps, places, mode) {
      const t = performance.now();
      const parts = await Promise.all(apps.map((e) => {
        const url = urlOf(e.model.name);
        return bBackend(
          "B-fanout",
          () => url ?? "http://127.0.0.1:9",
          timeoutMs,
        )
          .search(person, q, [e], places, mode)
          .then((a) => ({ e, a }));
      }));
      const failed: Answer["failed"] = [];
      const hits: Hit[] = [];
      const trace: Trace = { requests: 0, up: 0, down: 0, node: [] };
      let rows = 0;
      let raw = 0;
      for (const { e, a } of parts) {
        trace.requests += a.trace.requests;
        trace.up += a.trace.up;
        trace.down += a.trace.down;
        trace.node.push(...a.trace.node);
        rows += a.rows;
        raw += a.raw;
        hits.push(...a.hits);
        for (const f of a.failed) {
          for (const place of places) {
            failed.push({ what: `${e.model.name} @ ${place}`, error: f.error });
          }
        }
      }
      return {
        ok: failed.length === 0,
        failed,
        hits,
        rows,
        raw,
        trace,
        e2e: performance.now() - t,
      };
    },
  };
}
