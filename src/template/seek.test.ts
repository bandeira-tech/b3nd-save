/**
 * Answering a template by seeking: exact, in order, and cheap where the
 * first hole is near the root.
 *
 * The address shapes below are made up for the test (a `tenants/…` tree
 * with apps, agents and requests). What they share with real ones is
 * where the holes fall.
 */

/// <reference lib="deno.ns" />

import { assert, assertEquals, assertRejects } from "@std/assert";
import { type BindValue, Database } from "@db/sqlite";
import { mapToBytes, SaveClient } from "../clients/mod.ts";
import { BYTES_ENTITY } from "../entity.ts";
import { SqliteStore } from "../sqlite/store.ts";
import { MemoryStore } from "../memory/mod.ts";
import type { SqliteExecutor, SqliteExecutorResult } from "../sqlite/mod.ts";
import {
  arrayKeys,
  type KeyRange,
  nodeKeys,
  type OrderedKeys,
  seekAll,
  type SeekMark,
  seekWalk,
  sortKeys,
  toSeekRedis,
  toSeekSql,
} from "./seek.ts";
import { matcher, plan, TemplateError } from "./template.ts";

/** Wrap a source of keys and count what it is asked and what it answers. */
function counted(keys: OrderedKeys) {
  const cost = { asked: 0, read: 0 };
  const through: OrderedKeys = async (range) => {
    cost.asked++;
    const got = await keys(range);
    cost.read += got.length;
    return got;
  };
  return { keys: through, cost };
}

const expected = (template: string, all: readonly string[]) => {
  const accepts = matcher(plan(template));
  return all.filter((uri) => accepts(uri) !== null);
};

// ── the walk is exact ───────────────────────────────────────────────

const SMALL = sortKeys([
  "x://t/a",
  "x://t/a/notes/1",
  "x://t/a/notes/2",
  "x://t/a/notes/2/draft",
  "x://t/a/notes/3.md",
  "x://t/a/other/1",
  "x://t/a-b/notes/1",
  "x://t/a0/notes/9",
  "x://t/b/notes/1",
  "x://t/b/notes/1/x/y",
  "x://t/c",
  "x://t/c/deep/notes/1",
  "x://t/u-1/notes/1",
  "x://t/u-2/notes/7",
  "x://t//notes/1",
]);

for (
  const template of [
    "x://t/a/notes/{id}",
    "x://t/{who}/notes/{id}",
    "x://t/{who}/notes/1",
    "x://t/{who}",
    "x://t/{who}/{kind}/{id}",
    "x://t/a/notes/{id}.md",
    "x://t/u-{n}/notes/{id}",
    "x://t/{who}/notes/{id}/draft",
    "x://t/a/{+rest}",
    "x://t/{who}/notes/{+rest}",
    "x://t/b/notes/1",
    "x://t/b/notes/none",
    "x://nothing/{here}",
  ]
) {
  Deno.test(`seekWalk — ${template}`, async () => {
    const found = await seekAll(plan(template), arrayKeys(SMALL));
    assertEquals(found, expected(template, SMALL));
  });
}

Deno.test("seekWalk — a hole never matches nothing, and a deeper key is not a shallower answer", async () => {
  assertEquals(await seekAll(plan("x://t/{who}/notes/1"), arrayKeys(SMALL)), [
    "x://t/a-b/notes/1",
    "x://t/a/notes/1",
    "x://t/b/notes/1",
    "x://t/u-1/notes/1",
  ]);
  assertEquals(await seekAll(plan("x://t/a/notes/{id}"), arrayKeys(SMALL)), [
    "x://t/a/notes/1",
    "x://t/a/notes/2",
    "x://t/a/notes/3.md",
  ]);
});

Deno.test("seekWalk — `after` and `limit` page through the answer", async () => {
  const template = "x://t/{who}/notes/{id}";
  const all = expected(template, SMALL);
  const walked: string[] = [];
  let after: string | undefined;
  for (let guard = 0; guard < 20; guard++) {
    const page = await seekAll(plan(template), arrayKeys(SMALL), {
      after,
      limit: 2,
    });
    walked.push(...page);
    if (page.length < 2) break;
    after = page[page.length - 1];
  }
  assertEquals(walked, all);
  // A cursor that is not itself an answer still resumes in the right place.
  assertEquals(
    await seekAll(plan(template), arrayKeys(SMALL), { after: "x://t/a0" }),
    all.filter((uri) => uri > "x://t/a0"),
  );
});

/** A small deterministic generator, so a failure can be run again. */
function rng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(items: readonly T[]): T =>
      items[Math.floor(next() * items.length)],
  };
}

// Few characters and short segments, so directories are shared, keys are
// prefixes of other keys, and "-" and "." and "0" sort around "/".
const ALPHABET = ["a", "b", "c", "A", "0", "1", "-", ".", "_", "~"] as const;

function randomTree(random: ReturnType<typeof rng>, size: number) {
  const segment = () =>
    Array.from({ length: 1 + random.int(2) }, () => random.pick(ALPHABET))
      .join("");
  const keys = new Set<string>();
  while (keys.size < size) {
    keys.add(
      "x://f/" + Array.from({ length: 1 + random.int(5) }, segment).join("/"),
    );
  }
  return { keys: sortKeys(keys), segment };
}

/** A template made from a real key by opening some of its segments. */
function randomTemplate(
  random: ReturnType<typeof rng>,
  key: string,
  segment: () => string,
) {
  const segments = key.slice("x://f/".length).split("/");
  const parts: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    const roll = random.next();
    if (roll < 0.07) {
      const tail = random.next() < 0.3
        ? "/" + segments[segments.length - 1]
        : "";
      parts.push(`{+rest}${tail}`);
      break;
    }
    if (roll < 0.5) parts.push(s);
    else if (roll < 0.82) parts.push(`{v${i}}`);
    else if (roll < 0.88 && s.length > 1) parts.push(`${s[0]}{v${i}}`);
    else if (roll < 0.94 && s.length > 1) {
      parts.push(`{v${i}}${s[s.length - 1]}`);
    } else parts.push(segment());
  }
  return "x://f/" + parts.join("/");
}

Deno.test("seekWalk — yields what the matcher accepts, in order, over random trees and templates", async () => {
  const random = rng(20261219);
  let compared = 0;
  let nonEmpty = 0;
  for (let round = 0; round < 12; round++) {
    const { keys, segment } = randomTree(random, 350);
    const source = arrayKeys(keys);
    for (let i = 0; i < 250; i++) {
      const template = randomTemplate(random, random.pick(keys), segment);
      let p;
      try {
        p = plan(template);
      } catch (error) {
        if (error instanceof TemplateError) continue;
        throw error;
      }
      const want = expected(template, keys);
      const page = random.pick([2, 3, 8, 256]);
      assertEquals(await seekAll(p, source, { page }), want, template);
      if (want.length > 1 && random.next() < 0.5) {
        const after = random.next() < 0.5
          ? random.pick(want)
          : random.pick(keys);
        const limit = 1 + random.int(4);
        assertEquals(
          await seekAll(p, source, { page, after, limit }),
          want.filter((uri) =>
            sortKeys([uri, after])[0] === after && uri !== after
          )
            .slice(0, limit),
          `${template} after ${after}`,
        );
      }
      compared++;
      if (want.length > 0) nonEmpty++;
    }
  }
  assert(compared > 2500, `only ${compared} templates were compared`);
  assert(nonEmpty > 1500, `only ${nonEmpty} templates named anything`);
});

Deno.test("seekWalk — a source that answers out of order or out of the stretch is refused, not followed", async () => {
  const p = plan("x://t/{who}/notes/{id}");
  const reversed: OrderedKeys = (range) =>
    [...(arrayKeys(SMALL)(range) as string[])].reverse();
  await assertRejects(
    () => seekAll(p, reversed, { page: 8 }),
    Error,
    "in order",
  );
  const stuck: OrderedKeys = () => ["x://t/a/notes/1"];
  await assertRejects(() => seekAll(p, stuck), Error, "was answered");
  const generous: OrderedKeys = (range) =>
    arrayKeys(SMALL)({ ...range, limit: range.limit + 1 });
  await assertRejects(() => seekAll(p, generous), Error, "Asked for");
});

// ── stopping on what was read, and taking it up again ───────────────

class OverBudget extends Error {}

/**
 * Walk with a budget of keys read per run, as a sweep with a read cap
 * does: when a run's budget is spent the source refuses, and the next run
 * resumes from the last mark the walk reported.
 */
async function walkInRuns(
  template: string,
  all: readonly string[],
  budget: number,
  page: number,
) {
  const source = arrayKeys(all);
  const found: string[] = [];
  let resume: SeekMark | undefined;
  let runs = 0;
  for (;;) {
    if (++runs > 100000) throw new Error("the walk stopped moving forward");
    let read = 0;
    let mark = resume;
    const keys: OrderedKeys = async (range) => {
      if (read >= budget) throw new OverBudget();
      const got = await source(range);
      read += Math.max(1, got.length);
      return got;
    };
    try {
      for await (
        const uri of seekWalk(plan(template), keys, {
          page,
          resume,
          onMark: (m) => (mark = m),
        })
      ) found.push(uri);
      return { found, runs };
    } catch (error) {
      if (!(error instanceof OverBudget)) throw error;
      resume = mark;
    }
  }
}

Deno.test("seekWalk — stopped by a read budget and resumed from its mark, it loses nothing and repeats nothing", async () => {
  const all = tenants();
  for (
    const template of [
      "x://d/tenants/{tenant}/apps/inbox/agents/{agent}/requests/{request}",
      "x://d/tenants/{tenant}/apps/inbox/agents/{agent}/requests/{request}/receipt",
      "x://d/tenants/{tenant}/apps/inbox/agents/{agent}/requests/{+rest}",
      "x://d/tenants/t0{n}/files/{file}/body",
    ]
  ) {
    const want = expected(template, all);
    for (const budget of [1, 2, 3, 7, 50, 257]) {
      for (const page of [2, 4, 256]) {
        const { found, runs } = await walkInRuns(template, all, budget, page);
        assertEquals(found, want, `${template} budget ${budget} page ${page}`);
        if (budget === 1) assert(runs > 10);
      }
    }
  }
});

Deno.test("seekWalk — resumed from random marks over random trees, the runs add up to the answer", async () => {
  const random = rng(7);
  let compared = 0;
  for (let round = 0; round < 6; round++) {
    const { keys, segment } = randomTree(random, 300);
    for (let i = 0; i < 120; i++) {
      const template = randomTemplate(random, random.pick(keys), segment);
      try {
        plan(template);
      } catch (error) {
        if (error instanceof TemplateError) continue;
        throw error;
      }
      const budget = 1 + random.int(6);
      const { found } = await walkInRuns(
        template,
        keys,
        budget,
        random.pick([2, 3, 256]),
      );
      assertEquals(
        found,
        expected(template, keys),
        `${template} budget ${budget}`,
      );
      compared++;
    }
  }
  assert(compared > 500, `only ${compared} templates were walked in runs`);
});

Deno.test("seekWalk — marks only move forward", async () => {
  const all = tenants();
  const marks: SeekMark[] = [];
  await seekAll(
    plan("x://d/tenants/{tenant}/apps/inbox/agents/{agent}/requests/{request}"),
    arrayKeys(all),
    { onMark: (m) => marks.push(m) },
  );
  assert(marks.length > 100);
  for (let i = 1; i < marks.length; i++) {
    const [a, b] = [marks[i - 1], marks[i]];
    const order = sortKeys([a.from, b.from]);
    const forward = a.from === b.from
      ? Number(b.open) >= Number(a.open)
      : order[0] === a.from;
    assert(forward, `${JSON.stringify(a)} then ${JSON.stringify(b)}`);
  }
});

// ── it reads little ─────────────────────────────────────────────────

/**
 * 40 tenants. Each has 300 keys of other things, and 3 agents under one
 * app with 2 requests each, one of which has a receipt beside it.
 */
function tenants(): string[] {
  const keys: string[] = [];
  for (let t = 0; t < 40; t++) {
    const tenant = `x://d/tenants/t${String(t).padStart(2, "0")}`;
    for (let i = 0; i < 300; i++) keys.push(`${tenant}/files/${i}/body`);
    for (let a = 0; a < 3; a++) {
      const agent = `${tenant}/apps/inbox/agents/a${a}`;
      keys.push(`${agent}/profile`);
      keys.push(`${agent}/requests/r1`);
      keys.push(`${agent}/requests/r1/receipt`);
      keys.push(`${agent}/requests/r2`);
    }
  }
  return sortKeys(keys);
}

Deno.test("seekWalk — a hole near the root costs a key per directory, not the store", async () => {
  const all = tenants();
  const template =
    "x://d/tenants/{tenant}/apps/inbox/agents/{agent}/requests/{request}";
  const p = plan(template);
  const { keys, cost } = counted(arrayKeys(all));
  const found = await seekAll(p, keys);
  assertEquals(found, expected(template, all));
  assertEquals(found.length, 40 * 3 * 2);

  // What one clause over the prefix would read: everything under it.
  const underPrefix = all.filter((uri) => uri.startsWith(p.prefix)).length;
  assertEquals(underPrefix, 40 * (300 + 12));
  // The walk: about one key per tenant, per agent and per request, and a
  // little for finding where each stretch ends.
  assert(
    cost.read < 40 + 120 + 240 + 400,
    `read ${cost.read} keys for ${found.length} answers`,
  );
  assert(cost.read * 10 < underPrefix, `${cost.read} of ${underPrefix}`);
});

Deno.test("seekWalk — a literal after the last hole is a point check per directory", async () => {
  const all = tenants();
  const template =
    "x://d/tenants/{tenant}/apps/inbox/agents/{agent}/requests/{request}/receipt";
  const { keys, cost } = counted(arrayKeys(all));
  const found = await seekAll(plan(template), keys);
  assertEquals(found, expected(template, all));
  assertEquals(found.length, 40 * 3);
  assert(
    cost.read < 1000,
    `read ${cost.read} keys for ${found.length} answers`,
  );
});

Deno.test("seekWalk — every variable given costs one key", async () => {
  const all = tenants();
  const { keys, cost } = counted(arrayKeys(all));
  const uri = "x://d/tenants/t07/apps/inbox/agents/a1/requests/r2";
  assertEquals(await seekAll(plan(uri), keys), [uri]);
  assertEquals(cost, { asked: 1, read: 1 });
});

// ── the same walk on a real store ───────────────────────────────────

function sqlite(uris: readonly string[]) {
  const db = new Database(":memory:");
  const read = { rows: 0, statements: 0 };
  const executor: SqliteExecutor = {
    query(sql: string, args?: unknown[]): SqliteExecutorResult {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) {
        const rows = stmt.all(...((args ?? []) as BindValue[])) as Record<
          string,
          unknown
        >[];
        read.rows += rows.length;
        read.statements++;
        return { rows, rowCount: rows.length };
      }
      stmt.run(...((args ?? []) as BindValue[]));
      return { rows: [], rowCount: db.changes };
    },
    transaction: (fn) => {
      db.exec("BEGIN");
      const result = fn(executor);
      db.exec("COMMIT");
      return result;
    },
  };
  const store = new SqliteStore("t", executor);
  const node = new SaveClient(mapToBytes, BYTES_ENTITY, store);
  const table = store.entitySupport(BYTES_ENTITY).tableName;
  const seed = async () => {
    await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
    const body = new Uint8Array([1]);
    for (let i = 0; i < uris.length; i += 400) {
      const results = await node.receive(
        uris.slice(i, i + 400).map((uri) => [uri, body]),
      );
      assert(results.every((r) => r.accepted));
    }
    read.rows = 0;
    read.statements = 0;
  };
  /** The table's keys, asked for with the SQL `toSeekSql` writes. */
  const sqlKeys: OrderedKeys = (range: KeyRange) => {
    const q = toSeekSql(range, "sqlite");
    return executor.query(`SELECT uri FROM "${table}" ${q.tail}`, q.args).rows
      .map((row) => String(row.uri));
  };
  return { db, node, read, seed, sqlKeys };
}

Deno.test("seekWalk — on SQLite, through toSeekSql and through the node's own read", async () => {
  const all = tenants();
  const { db, node, read, seed, sqlKeys } = sqlite(all);
  await seed();
  try {
    const template =
      "x://d/tenants/{tenant}/apps/inbox/agents/{agent}/requests/{request}";
    const want = expected(template, all);

    assertEquals(await seekAll(plan(template), sqlKeys), want);
    const direct = { ...read };
    assert(direct.rows < 800, `toSeekSql read ${direct.rows} rows`);

    // The same walk through `read` and the listing grammar: no operation
    // the node did not already have.
    read.rows = 0;
    read.statements = 0;
    assertEquals(await seekAll(plan(template), nodeKeys(node)), want);
    assert(
      read.rows < 1000,
      `through the node, ${read.rows} rows for ${want.length} answers`,
    );

    // For scale: the listing the glob lowering would send.
    read.rows = 0;
    const [[, everything]] = await node.read<string[]>([
      "x://d/tenants/?fn=find&format=uris",
    ]);
    assertEquals(everything.length, all.length);
    assert(read.rows > 12000);
  } finally {
    db.close();
  }
});

Deno.test("nodeKeys — answers the stretch asked for, at or after and after", async () => {
  const all = sortKeys([
    "x://k/a/1",
    "x://k/a/2",
    "x://k/a/\u{10ffff}z",
    "x://k/a0",
    "x://k/b/1",
    "x://k/b/2",
    "x://k/c",
  ]);
  const { db, node, seed } = sqlite(all);
  await seed();
  try {
    const keys = nodeKeys(node);
    const reference = arrayKeys(all);
    for (
      const range of [
        {
          from: "x://k/",
          open: false,
          below: "x://k0",
          limit: 10,
          under: "x://k/",
        },
        {
          from: "x://k/a0",
          open: false,
          below: "x://k0",
          limit: 2,
          under: "x://k/",
        },
        {
          from: "x://k/a0",
          open: true,
          below: "x://k0",
          limit: 2,
          under: "x://k/",
        },
        {
          from: "x://k/b/",
          open: false,
          below: "x://k/b0",
          limit: 1,
          under: "x://k/b/",
        },
        {
          from: "x://k/b/1",
          open: true,
          below: "x://k/b0",
          limit: 5,
          under: "x://k/b/",
        },
        {
          from: "x://k/c",
          open: false,
          below: "x://k/d",
          limit: 1,
          under: "x://k/c",
        },
        {
          from: "x://k/zz",
          open: false,
          below: "x://k0",
          limit: 3,
          under: "x://k/",
        },
      ] satisfies KeyRange[]
    ) {
      assertEquals(
        await keys(range),
        await reference(range),
        JSON.stringify(range),
      );
    }
  } finally {
    db.close();
  }
});

Deno.test("nodeKeys — refuses a stretch a listing locator cannot name", async () => {
  const { db, node, seed } = sqlite(["x://k/a"]);
  await seed();
  try {
    await assertRejects(
      async () =>
        await nodeKeys(node)({
          from: "x://k/a*",
          open: false,
          below: null,
          limit: 1,
          under: "x://k/a*",
        }),
      TemplateError,
    );
  } finally {
    db.close();
  }
});

// ── the question, as other stores take it ───────────────────────────

Deno.test("toSeekSql and toSeekRedis — one stretch, in each store's words", () => {
  const range: KeyRange = {
    from: "x://k/a0",
    open: false,
    below: "x://k0",
    limit: 1,
    under: "x://k/",
  };
  assertEquals(toSeekSql(range, "sqlite"), {
    tail: "WHERE uri >= ? AND uri < ? ORDER BY uri LIMIT ?",
    args: ["x://k/a0", "x://k0", 1],
  });
  assertEquals(
    toSeekSql({ ...range, open: true, below: null }, "postgres", "key"),
    {
      tail: 'WHERE key COLLATE "C" > $1 ORDER BY key COLLATE "C" LIMIT $2',
      args: ["x://k/a0", 1],
    },
  );
  assertEquals(toSeekRedis(range), {
    min: "[x://k/a0",
    max: "(x://k0",
    count: 1,
  });
  assertEquals(toSeekRedis({ ...range, open: true, below: null }), {
    min: "(x://k/a0",
    max: "+",
    count: 1,
  });
});

Deno.test("nodeKeys - a key equal to the prefix asked under is found", async () => {
  // A listing never answers its own prefix; the memory store leaves it
  // out. A template with no hole names exactly that key.
  const keys = [
    "mutable://a/1/meta",
    "mutable://a/1/metax",
    "mutable://a/2/meta",
    "mutable://a/2/x/meta",
    "mutable://a/3",
    "mutable://a/4/meta",
  ];
  const store = new MemoryStore();
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  const node = new SaveClient(mapToBytes, BYTES_ENTITY, store);
  await node.receive(keys.map((k) => [k, new Uint8Array([1])] as const));
  for (
    const template of [
      "mutable://a/2/meta",
      "mutable://a/3",
      "mutable://a/9",
      "mutable://a/{x}/meta",
      "mutable://a/{x}",
      "mutable://a/{+rest}",
      "mutable://a/{x}/{y}/meta",
    ]
  ) {
    const p = plan(template);
    for (const page of [1, 2, 256]) {
      assertEquals(
        await seekAll(p, nodeKeys(node), { page }),
        await seekAll(p, arrayKeys(sortKeys(keys)), { page }),
        `${template} page ${page}`,
      );
    }
  }
});
