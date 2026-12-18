/// <reference lib="deno.ns" />
/**
 * The Postgres and Redis translations, run against real servers.
 *
 *   TEMPLATE_PG_URL=postgres://postgres@127.0.0.1:54329/postgres \
 *   TEMPLATE_REDIS_ADDR=127.0.0.1:63799 \
 *     deno test --allow-all src/template/engines.integration.test.ts
 *
 * Each test is skipped when its variable is unset. Both clean up after
 * themselves: the Postgres test works in a schema of its own and drops
 * it; the Redis test deletes exactly the keys it wrote and never flushes.
 */

import { assert, assertEquals } from "@std/assert";
import pg from "pg";
import { CASES, CORPUS, expected, label, NOTES, planOf } from "./_corpus.ts";
import { matcher, plan } from "./template.ts";
import { toSql } from "./sql.ts";
import { toRedis } from "./redis.ts";

const PG_URL = Deno.env.get("TEMPLATE_PG_URL");
const REDIS_ADDR = Deno.env.get("TEMPLATE_REDIS_ADDR");

Deno.test({
  name: "postgres: every query selects what the plan's regex selects",
  ignore: !PG_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const client = new pg.Client({ connectionString: PG_URL });
    await client.connect();
    const schema = `tpl_${crypto.randomUUID().replaceAll("-", "")}`;
    try {
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET search_path TO ${schema}`);
      await client.query("CREATE TABLE outputs (uri text PRIMARY KEY)");
      // The range compares by code point, so the index must too.
      await client.query(
        'CREATE INDEX outputs_uri_c ON outputs (uri COLLATE "C")',
      );
      for (const uri of CORPUS) {
        await client.query("INSERT INTO outputs (uri) VALUES ($1)", [uri]);
      }
      for (const c of CASES) {
        const p = planOf(c);
        const q = toSql(p, "postgres");
        assertEquals(q.exact, true, label(c));
        const { rows } = await client.query(
          `SELECT uri FROM outputs WHERE ${q.where}`,
          q.args,
        );
        assertEquals(
          rows.map((r: { uri: string }) => r.uri).sort(),
          expected(p),
          label(c),
        );
      }
      // The range is something the index can seek. The table is tiny, so
      // the planner is told not to prefer reading all of it.
      await client.query("SET enable_seqscan = off");
      await client.query("SET enable_bitmapscan = off");
      const q = toSql(plan(NOTES, { user: "alice" }), "postgres");
      // EXPLAIN takes no parameters; inline the values for this one statement.
      const inlined = q.where.replace(
        /\$(\d+)/g,
        (_, n) => `'${q.args[Number(n) - 1].replaceAll("'", "''")}'`,
      );
      const explained = await client.query(
        `EXPLAIN SELECT uri FROM outputs WHERE ${inlined}`,
      );
      const text = explained.rows.map((r: Record<string, string>) =>
        r["QUERY PLAN"]
      ).join("\n");
      assert(/Index Cond: .*uri.*>=.*AND.*uri.*</s.test(text), text);
      assert(text.includes("outputs_uri_c"), text);
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await client.end();
    }
  },
});

// ── a Redis client small enough to read ─────────────────────────────

type Reply = string | number | null | Reply[];

async function redis(addr: string) {
  const [hostname, port] = addr.split(":");
  const conn = await Deno.connect({ hostname, port: Number(port) });
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let buf = new Uint8Array(0);

  const fill = async () => {
    const chunk = new Uint8Array(65536);
    const n = await conn.read(chunk);
    if (n === null) throw new Error("redis closed the connection");
    const next = new Uint8Array(buf.length + n);
    next.set(buf);
    next.set(chunk.subarray(0, n), buf.length);
    buf = next;
  };
  const line = async (): Promise<string> => {
    for (;;) {
      const at = buf.findIndex((b, i) => b === 13 && buf[i + 1] === 10);
      if (at >= 0) {
        const text = dec.decode(buf.subarray(0, at));
        buf = buf.subarray(at + 2);
        return text;
      }
      await fill();
    }
  };
  const reply = async (): Promise<Reply> => {
    const head = await line();
    const rest = head.slice(1);
    if (head[0] === "+") return rest;
    if (head[0] === "-") throw new Error(`redis: ${rest}`);
    if (head[0] === ":") return Number(rest);
    if (head[0] === "$") {
      const size = Number(rest);
      if (size < 0) return null;
      while (buf.length < size + 2) await fill();
      const text = dec.decode(buf.subarray(0, size));
      buf = buf.subarray(size + 2);
      return text;
    }
    if (head[0] === "*") {
      const items: Reply[] = [];
      for (let i = 0; i < Number(rest); i++) items.push(await reply());
      return items;
    }
    throw new Error(`redis: unexpected reply ${head}`);
  };
  return {
    async call(...args: string[]): Promise<Reply> {
      const parts = args.map((a) => {
        const bytes = enc.encode(a);
        return [enc.encode(`$${bytes.length}\r\n`), bytes, enc.encode("\r\n")];
      }).flat();
      const head = enc.encode(`*${args.length}\r\n`);
      const out = new Uint8Array(
        head.length + parts.reduce((n, p) => n + p.length, 0),
      );
      out.set(head);
      let at = head.length;
      for (const p of parts) {
        out.set(p, at);
        at += p.length;
      }
      await conn.write(out);
      return await reply();
    },
    close: () => conn.close(),
  };
}

Deno.test({
  name: "redis: ZRANGEBYLEX and SCAN MATCH cover what the plan's regex selects",
  ignore: !REDIS_ADDR,
  async fn() {
    const r = await redis(REDIS_ADDR!);
    const index = `tpl-spike:${crypto.randomUUID()}:index`;
    try {
      // An index of every URI, all with one score: Redis orders it by bytes.
      for (const uri of CORPUS) {
        await r.call("ZADD", index, "0", uri);
        await r.call("SET", uri, "x"); // and each URI as a key, for SCAN
      }
      let exactCount = 0;
      for (const c of CASES) {
        const p = planOf(c);
        const q = toRedis(p);
        const want = expected(p);
        const match = matcher(p);

        const ranged = (await r.call(
          "ZRANGEBYLEX",
          index,
          q.lex.min,
          q.lex.max,
        ) as string[]).sort();
        if (q.exact) {
          exactCount++;
          assertEquals(ranged, want, `lex ${label(c)}`);
        } else {
          assertEquals(
            ranged.filter((uri) => match(uri) !== null),
            want,
            `lex ${label(c)}`,
          );
        }

        // SCAN walks every key in the database, so only ask it for
        // queries with something literal to match on.
        if (p.prefix === "") continue;
        const scanned: string[] = [];
        let cursor = "0";
        do {
          const [next, keys] = await r.call(
            "SCAN",
            cursor,
            "MATCH",
            q.match,
            "COUNT",
            "1000",
          ) as [string, string[]];
          scanned.push(...keys);
          cursor = next;
        } while (cursor !== "0");
        assertEquals(
          [...new Set(scanned)].filter((uri) => match(uri) !== null).sort(),
          want,
          `scan ${label(c)}`,
        );
      }
      // One URI, and the three "everything under a prefix" queries.
      assertEquals(exactCount, 4);
    } finally {
      await r.call("DEL", index, ...CORPUS);
      r.close();
    }
  },
});
