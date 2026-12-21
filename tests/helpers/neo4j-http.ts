/**
 * A Neo4j executor over the HTTP Query API (`POST /db/<db>/query/v2`),
 * with `fetch` and nothing else, for tests and measurements. Not part of
 * the package: a deployment brings its own executor.
 */

import type { Neo4jExecutor } from "../../src/search/neo4j.ts";

export interface ProfiledRun {
  rows: Record<string, unknown>[];
  /** Database accesses the plan reported, summed over every operator. */
  dbHits: number;
  /** The plan, as Neo4j prints it. */
  plan: string;
}

export interface Neo4jHttp extends Neo4jExecutor {
  /** Run with `PROFILE` in front and read the plan's db hits. */
  profile(
    cypher: string,
    params?: Record<string, unknown>,
  ): Promise<ProfiledRun>;
  /** Take out every node and relationship, a batch at a time. */
  wipe(): Promise<void>;
}

interface PlanNode {
  dbHits?: number;
  arguments?: Record<string, unknown>;
  children?: PlanNode[];
}

function hits(plan: PlanNode | undefined): number {
  if (!plan) return 0;
  return (plan.dbHits ?? 0) +
    (plan.children ?? []).reduce((n, child) => n + hits(child), 0);
}

export function neo4jHttp(url: string, database = "neo4j"): Neo4jHttp {
  const endpoint = `${url.replace(/\/+$/, "")}/db/${database}/query/v2`;

  async function post(
    cypher: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    const res = await fetch(endpoint, {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
      },
      body: JSON.stringify({ statement: cypher, parameters: params }),
    });
    const body = await res.json();
    if (!res.ok || (Array.isArray(body.errors) && body.errors.length > 0)) {
      const error = body.errors?.[0];
      throw new Error(
        `Neo4j ${res.status}: ${error?.code ?? ""} ${
          error?.message ?? JSON.stringify(body)
        }`,
      );
    }
    const fields: string[] = body.data?.fields ?? [];
    const rows = (body.data?.values ?? []).map((values: unknown[]) =>
      Object.fromEntries(fields.map((field, i) => [field, values[i]]))
    );
    return { rows, plan: body.profiledQueryPlan as PlanNode | undefined };
  }

  return {
    async run(cypher, params = {}, options = {}) {
      return (await post(cypher, params, options.signal)).rows;
    },
    async profile(cypher, params = {}) {
      const { rows, plan } = await post(`PROFILE ${cypher}`, params);
      return {
        rows,
        dbHits: hits(plan),
        plan: String(plan?.arguments?.["string-representation"] ?? ""),
      };
    },
    async wipe() {
      for (;;) {
        const [row] = (await post(
          "MATCH (n) WITH n LIMIT 5000 DETACH DELETE n RETURN count(*) AS n",
          {},
        )).rows;
        if (Number(row?.n ?? 0) === 0) return;
      }
    },
  };
}
