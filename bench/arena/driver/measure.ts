/**
 * Counting what crosses the wire. Every request the omnibars and probes
 * send carries an `x-arena-trace` header; a wrapper around `fetch` adds
 * up, per trace, the requests made, the bytes sent (URL, headers, body)
 * and received (status line, headers, body), and the node time each
 * response reports in `server-timing`. TCP framing is not counted.
 */

export interface Trace {
  requests: number;
  up: number;
  down: number;
  /** `server-timing` durations, one per response, ms. */
  node: number[];
  /** Nodes a rig's reads reached (`x-arena-fanout`), summed. */
  fanout: number;
}

const traces = new Map<string, Trace>();
let next = 0;
const realFetch = globalThis.fetch;

export function openTrace(): string {
  const id = `t${next++}`;
  traces.set(id, { requests: 0, up: 0, down: 0, node: [], fanout: 0 });
  return id;
}

export function closeTrace(id: string): Trace {
  const t = traces.get(id)!;
  traces.delete(id);
  return t;
}

function headerBytes(h: Headers): number {
  let n = 0;
  h.forEach((v, k) => (n += k.length + v.length + 4));
  return n;
}

function bodyBytes(body: unknown): number {
  if (body === undefined || body === null) return 0;
  if (typeof body === "string") return new TextEncoder().encode(body).length;
  if (body instanceof Uint8Array) return body.byteLength;
  if (body instanceof ArrayBuffer) return body.byteLength;
  return 0;
}

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  const id = headers.get("x-arena-trace");
  const trace = id === null ? undefined : traces.get(id);
  if (trace === undefined) return realFetch(input, init);
  const url = typeof input === "string"
    ? input
    : input instanceof URL
    ? input.href
    : input.url;
  trace.requests++;
  trace.up += (init?.method ?? "GET").length + url.length + 12 +
    headerBytes(headers) + bodyBytes(init?.body);
  const res = await realFetch(input, init);
  const buf = new Uint8Array(await res.arrayBuffer());
  trace.down += 17 + headerBytes(res.headers) + buf.byteLength;
  const timing = res.headers.get("server-timing")?.match(/dur=([\d.]+)/);
  if (timing) trace.node.push(Number(timing[1]));
  trace.fanout += Number(res.headers.get("x-arena-fanout") ?? 0);
  return new Response(buf, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
};

export const pct = (xs: number[], p: number): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
export const mean = (xs: number[]): number | null =>
  xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
