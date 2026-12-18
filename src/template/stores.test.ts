/// <reference lib="deno.ns" />
/**
 * A template answered by the stores as they are today, with no change to
 * any of them: the plan is lowered onto the glob grammar they already
 * serve (`toGlobLocator`), and the answer is filtered with the plan's own
 * matcher. Run on the memory store and on SQLite.
 */

import { assertEquals } from "@std/assert";
import { type BindValue, Database } from "@db/sqlite";
import { mapToBytes, SaveClient } from "../clients/mod.ts";
import { BYTES_ENTITY } from "../entity.ts";
import type { EntityStore } from "../entity-store.ts";
import { MemoryStore } from "../memory/mod.ts";
import {
  type SqliteExecutor,
  type SqliteExecutorResult,
  SqliteStore,
} from "../sqlite/mod.ts";
import { CASES, CORPUS, expected, label } from "./_corpus.ts";
import {
  matcher,
  type Params,
  plan,
  TemplateError,
  toGlobLocator,
} from "./template.ts";

function sqliteExecutor(): SqliteExecutor {
  const db = new Database(":memory:");
  const executor: SqliteExecutor = {
    query(sql: string, args?: unknown[]): SqliteExecutorResult {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(sql)) {
        const rows = stmt.all(...((args ?? []) as BindValue[])) as Record<
          string,
          unknown
        >[];
        return { rows, rowCount: rows.length };
      }
      stmt.run(...((args ?? []) as BindValue[]));
      return { rows: [], rowCount: db.changes };
    },
    transaction<T>(fn: (tx: SqliteExecutor) => T): T {
      db.exec("BEGIN");
      try {
        const result = fn(executor);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    cleanup: () => db.close(),
  };
  return executor;
}

/** Ask a node a template: lower it, read, keep what the plan names. */
async function ask(
  node: { read(locators: string[]): Promise<[string, unknown][]> },
  template: string,
  params: Params,
): Promise<{ uri: string; values: Record<string, string> }[]> {
  const p = plan(template, params);
  const locator = toGlobLocator(p);
  const [[, answer]] = await node.read([locator]);
  const match = matcher(p);
  // One URI: the answer is its payload, or nothing.
  if (p.tail.length === 0) {
    return answer == null ? [] : [{ uri: p.prefix, values: {} }];
  }
  return (answer as string[]).flatMap((uri) => {
    const values = match(uri);
    return values ? [{ uri, values }] : [];
  });
}

const stores: [string, () => { store: EntityStore; close: () => void }][] = [
  ["memory", () => ({ store: new MemoryStore(), close: () => {} })],
  ["sqlite", () => {
    const executor = sqliteExecutor();
    return {
      store: new SqliteStore("tpl", executor),
      close: () => executor.cleanup?.(),
    };
  }],
];

for (const [name, open] of stores) {
  Deno.test(`${name} store: templates answered through the grammar it already serves`, async () => {
    const { store, close } = open();
    try {
      await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
      const client = new SaveClient(mapToBytes, BYTES_ENTITY, store);
      const bytes = new TextEncoder().encode("x");
      const results = await client.receive(CORPUS.map((uri) => [uri, bytes]));
      const held = CORPUS.filter((_, i) => results[i].accepted);

      let asked = 0;
      for (const c of CASES) {
        const [template, params] = c;
        const p = plan(template, params);
        // What the plan names among the URIs this store agreed to hold.
        const want = expected(p).filter((uri) => held.includes(uri));
        let got: string[];
        try {
          got = (await ask(client, template, params)).map((r) => r.uri).sort();
        } catch (e) {
          // A literal "*" has no form in the glob grammar; that is a
          // limit of the lowering, stated as such.
          if (e instanceof TemplateError) continue;
          throw new Error(`${label(c)}: ${(e as Error).message}`);
        }
        assertEquals(got, want, label(c));
        asked++;
      }
      assertEquals(asked >= CASES.length - 3, true, `asked ${asked}`);

      // And the values come back by name.
      const notes = await ask(client, "mutable://app/users/{user}/notes/{id}", {
        id: "1",
      });
      assertEquals(
        notes.map((n) => n.values.user).sort(),
        held.filter((uri) =>
          /^mutable:\/\/app\/users\/[^/]+\/notes\/1$/.test(uri)
        ).map((uri) => decodeURIComponent(uri.split("/")[4])).sort(),
      );
    } finally {
      close();
    }
  });
}
