/**
 * A fetch-based `ElasticsearchSearchExecutor` over the Elasticsearch REST
 * API, for tests and measurements only: this package injects executors
 * and never makes one. Start a cluster with
 *
 *     podman run -d --name b3nd-search-es -p 127.0.0.1:9200:9200 \
 *       -e discovery.type=single-node -e xpack.security.enabled=false \
 *       -e ES_JAVA_OPTS="-Xms512m -Xmx512m" \
 *       docker.elastic.co/elasticsearch/elasticsearch:8.15.0
 *
 * and point `B3ND_ES_URL` at it (`http://localhost:9200`).
 */

import type {
  ElasticsearchBulkItem,
  ElasticsearchSearchExecutor,
  ElasticsearchSearchResponse,
} from "../../src/search/elasticsearch.ts";

export interface FetchExecutor extends ElasticsearchSearchExecutor {
  /** Any REST call, for what the node does not ask (`_cat`, `DELETE`). */
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  deleteIndex(index: string): Promise<void>;
  /** Added to every `_msearch` body (`{ profile: true }`, say). */
  extra: Record<string, unknown>;
  /** The last `_msearch` responses, as Elasticsearch sent them. */
  last: ElasticsearchSearchResponse[];
  /** Every `_msearch` response since this was last emptied, in order. */
  seen: ElasticsearchSearchResponse[];
}

export function fetchExecutor(url: string): FetchExecutor {
  const base = url.replace(/\/+$/, "");

  async function call(
    method: string,
    path: string,
    body?: string,
    type = "application/json",
    signal?: AbortSignal,
  ): Promise<Response> {
    return await fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? {} : { "Content-Type": type },
      body,
      signal,
    });
  }

  async function json(res: Response, what: string): Promise<unknown> {
    const text = await res.text();
    if (!res.ok) throw new Error(`${what}: ${res.status} ${text}`);
    return text.length === 0 ? null : JSON.parse(text);
  }

  const executor: FetchExecutor = {
    extra: {},
    last: [],
    seen: [],

    async request(method, path, body) {
      const res = await call(
        method,
        path,
        body === undefined ? undefined : JSON.stringify(body),
      );
      return await json(res, `${method} ${path}`);
    },

    async deleteIndex(index) {
      const res = await call("DELETE", `/${encodeURIComponent(index)}`);
      if (res.status === 404) {
        await res.text();
        return;
      }
      await json(res, `DELETE ${index}`);
    },

    async createIndex(index, body) {
      const res = await call(
        "PUT",
        `/${encodeURIComponent(index)}`,
        JSON.stringify(body),
      );
      if (res.status === 400) {
        const text = await res.text();
        if (text.includes("resource_already_exists_exception")) return "exists";
        throw new Error(`PUT ${index}: 400 ${text}`);
      }
      await json(res, `PUT ${index}`);
      return "created";
    },

    async bulk(index, ops, { refresh }) {
      let ndjson = "";
      for (const op of ops) {
        if ("index" in op) {
          ndjson += JSON.stringify({ index: { _id: op.index.id } }) + "\n" +
            JSON.stringify(op.index.doc) + "\n";
        } else {
          ndjson += JSON.stringify({ delete: { _id: op.delete.id } }) + "\n";
        }
      }
      const res = await call(
        "POST",
        `/${encodeURIComponent(index)}/_bulk?refresh=${String(refresh)}`,
        ndjson,
        "application/x-ndjson",
      );
      const answer = await json(res, `_bulk ${index}`) as {
        items: Record<string, { status: number; error?: unknown }>[];
      };
      return answer.items.map((item): ElasticsearchBulkItem => {
        const [result] = Object.values(item);
        return { status: result.status, error: result.error };
      });
    },

    async msearch(index, bodies, options = {}) {
      let ndjson = "";
      for (const body of bodies) {
        ndjson += "{}\n" + JSON.stringify({ ...body, ...executor.extra }) +
          "\n";
      }
      const res = await call(
        "POST",
        `/${encodeURIComponent(index)}/_msearch`,
        ndjson,
        "application/x-ndjson",
        options.signal,
      );
      const answer = await json(res, `_msearch ${index}`) as {
        responses: ElasticsearchSearchResponse[];
      };
      executor.last = answer.responses;
      executor.seen.push(...answer.responses);
      return answer.responses;
    },
  };
  return executor;
}
