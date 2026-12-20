/// <reference lib="deno.ns" />
/**
 * `templates(node)`: template locators answered by the stores as they are,
 * through the four operations and nothing else.
 */

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { mapToBytes, SaveClient } from "../clients/mod.ts";
import { BYTES_ENTITY } from "../entity.ts";
import { MemoryStore } from "../memory/mod.ts";
import { CASES, CORPUS, expected, label } from "./_corpus.ts";
import { templates, toObservePattern } from "./node.ts";
import { expand, plan, TemplateError } from "./template.ts";

async function seeded() {
  const store = new MemoryStore();
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  const client = new SaveClient(mapToBytes, BYTES_ENTITY, store);
  const bytes = new TextEncoder().encode("x");
  await client.receive(CORPUS.map((uri) => [uri, bytes]));
  return templates(client);
}

const NOTES = "mutable://app/users/{user}/notes/{id}";

Deno.test("templates(node): a locator with a variable left in it lists what matches", async () => {
  const node = await seeded();
  const locator = "mutable://app/users/alice/notes/{id}";
  const [[echoed, uris]] = await node.read<string[]>([locator]);
  assertEquals(echoed, locator); // the caller's locator comes back, not the lowered one
  assertEquals([...uris].sort(), expected(plan(locator)));
});

Deno.test("templates(node): every query of the shared set that can be lowered is exact", async () => {
  const node = await seeded();
  let answered = 0;
  for (const c of CASES) {
    const [template, params] = c;
    const p = plan(template, params);
    if (p.tail.length === 0) continue; // one URI: covered below
    // What a caller sends: the values it knows filled in, the rest left.
    const locator = p.prefix +
      p.tail.map((t) =>
        t.kind === "literal" ? t.text : `{${t.many ? "+" : ""}${t.name}}`
      ).join("");
    let uris: string[];
    try {
      [[, uris]] = await node.read<string[]>([locator]);
    } catch (e) {
      if (e instanceof TemplateError) continue; // stated limits of the lowering
      throw e;
    }
    assertEquals([...uris].sort(), expected(p), label(c));
    answered++;
  }
  assertEquals(answered, 11);
});

Deno.test("templates(node): count, and the two names for listing", async () => {
  const node = await seeded();
  const base = "mutable://app/users/{user}/notes/1";
  const want = expected(plan(base));
  const [[, n], [, ls], [, find]] = await node.read([
    `${base}?fn=count`,
    `${base}?fn=ls&format=uris`,
    `${base}?fn=find`,
  ]);
  assertEquals(n, want.length);
  assertEquals((ls as string[]).slice().sort(), want);
  assertEquals((find as string[]).slice().sort(), want);
  assertEquals(want.length, 8);
});

Deno.test("templates(node): templates and plain locators share one read, in order", async () => {
  const node = await seeded();
  const one = expand(NOTES, { user: "alice", id: "1" });
  const answers = await node.read([
    one,
    "mutable://app/users/alice/logs/{day}.json",
    "mutable://app/users/nobody/notes/1",
    "mutable://app/users/alice/notes/*?fn=ls&format=uris",
  ]);
  assertEquals(answers.map(([locator]) => locator), [
    one,
    "mutable://app/users/alice/logs/{day}.json",
    "mutable://app/users/nobody/notes/1",
    "mutable://app/users/alice/notes/*?fn=ls&format=uris",
  ]);
  assertEquals(answers[0][1] instanceof Uint8Array, true); // a plain read
  assertEquals((answers[1][1] as string[]).length, 2);
  assertEquals(answers[2][1] ?? null, null); // a plain miss
  assertEquals(Array.isArray(answers[3][1]), true); // the glob grammar, untouched
});

Deno.test("templates(node): what it does not take is refused as the caller's mistake", async () => {
  const node = await seeded();
  const refused = [
    "mutable://app/users/alice?fn={f}", // a variable in the query string
    "mutable://app/users/{+a}/x/{+b}", // two variables that span segments
    "mutable://app/users/{user}/notes/{id}?limit=2", // paging
    "mutable://app/users/{user}/notes/{id}?fn=read",
    "mutable://app/{a}{b}/x", // two variables that touch
    "{scheme}://app/users/alice/notes/1", // nothing to route by
  ];
  for (const locator of refused) {
    const e = await assertRejects(() => node.read([locator]), TemplateError);
    assertEquals(e.code, "INVALID_URI", locator);
  }
});

Deno.test("templates(node): status says the node takes templates; receive passes through", async () => {
  const node = await seeded();
  const status = await node.status();
  assertEquals(
    typeof (status.details as { templates?: string }).templates,
    "string",
  );
  const uri = expand(NOTES, { user: "dora", id: "new note" });
  assertEquals(uri, "mutable://app/users/dora/notes/new%20note");
  const [result] = await node.receive([[uri, new TextEncoder().encode("y")]]);
  assertEquals(result.accepted, true);
  const [[, uris]] = await node.read<string[]>([
    "mutable://app/users/dora/notes/{id}",
  ]);
  assertEquals(uris, [uri]);
});

Deno.test("toObservePattern: a template as the segment pattern observe matches", () => {
  const cases: [string, string][] = [
    ["mutable://app/users/{user}/notes/{id}", "mutable://app/users/*/notes/*"],
    ["mutable://app/users/alice/{+rest}", "mutable://app/users/alice/**"],
    // Deep: stop at the first variable, so b3nd-core matches by prefix and
    // a URI with a line break in it is not lost.
    ["mutable://app/users/{user}/{+rest}", "mutable://app/users/**"],
    ["mutable://app/{a}/x/{+rest}/y/{b}", "mutable://app/**"],
    // One URI: read and observe agree it needs no variable to route by.
    ["mutable://app{/missing}", "mutable://app"],
    ["mutable://app/logs/{day}.json", "mutable://app/logs/*"],
    ["mutable://app/files/x{+rest}/tail", "mutable://app/files/**"],
    ["mutable://app/users/alice/notes/1", "mutable://app/users/alice/notes/1"],
  ];
  for (const [template, pattern] of cases) {
    assertEquals(toObservePattern(plan(template)), pattern, template);
  }
  assertThrows(() => toObservePattern(plan("{s}://app/x/{y}")), TemplateError);
  // Text the pattern grammar would read as its own syntax.
  for (
    const bad of [
      "m://a/:id/{x}",
      "m://a/{x}/:v",
      "m://a/b*c/{x}",
      "m://a/**/{x}",
    ]
  ) {
    assertThrows(
      () => toObservePattern(plan(bad)),
      TemplateError,
      undefined,
      bad,
    );
  }
  assertThrows(() => toObservePattern(plan("m://a/{x}?fn=ls")), TemplateError);
});

Deno.test("templates(node): observe lowers the template and keeps only what it names", async () => {
  // A node that yields what it is told to, and records the patterns asked.
  const asked: string[][] = [];
  const batches = [
    ["mutable://app/users/alice/logs/2026-12-18.json"],
    ["mutable://app/users/alice/logs/readme.txt"], // fits `logs/*`, not the template
    [
      "mutable://app/users/alice/logs/2026-12-19.json",
      "mutable://app/users/alice/logs/notes.md",
    ],
  ];
  const inner = {
    receive: () => Promise.resolve([]),
    read: () => Promise.resolve([]),
    status: () => Promise.resolve({ status: "healthy" as const }),
    async *observe(patterns: string[]) {
      asked.push(patterns);
      for (const batch of batches) yield batch;
    },
  };
  const node = templates(inner);
  const seen: string[][] = [];
  const signal = new AbortController().signal;
  for await (
    const uris of node.observe(
      ["mutable://app/users/alice/logs/{day}.json"],
      signal,
    )
  ) seen.push([...uris]);
  assertEquals(asked, [["mutable://app/users/alice/logs/*"]]);
  assertEquals(seen, [
    ["mutable://app/users/alice/logs/2026-12-18.json"],
    ["mutable://app/users/alice/logs/2026-12-19.json"],
  ]);

  // Plain locators go straight through, and the two kinds do not mix.
  asked.length = 0;
  for await (const _ of node.observe(["mutable://app/**"], signal)) break;
  assertEquals(asked, [["mutable://app/**"]]);
  assertThrows(
    () => node.observe(["mutable://app/**", "mutable://app/{x}"], signal),
    TemplateError,
    "not both",
  );
});

Deno.test("templates - a URI with no scheme is routed by its first segment", async () => {
  // Apps that address their data as `orgs/<org>/…`, with no scheme.
  const store = new MemoryStore();
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  const node = templates(new SaveClient(mapToBytes, BYTES_ENTITY, store));
  await node.receive([
    ["orgs/o/u1/notes/1", new Uint8Array([1])],
    ["orgs/o/u1/notes/2", new Uint8Array([1])],
    ["orgs/o/u2/notes/3", new Uint8Array([1])],
    ["orgs/p/u1/notes/4", new Uint8Array([1])],
  ]);
  const [[, mine]] = await node.read(["orgs/o/u1/notes/{id}"]);
  assertEquals(mine, ["orgs/o/u1/notes/1", "orgs/o/u1/notes/2"]);
  const [[, org]] = await node.read(["orgs/o/{account}/notes/{id}"]);
  assertEquals(org, [
    "orgs/o/u1/notes/1",
    "orgs/o/u1/notes/2",
    "orgs/o/u2/notes/3",
  ]);
  assertEquals(
    toObservePattern(plan("orgs/o/{account}/notes/{id}")),
    "orgs/o/*/notes/*",
  );
  // Nothing to route by when the first segment is a hole or runs into one.
  for (const bad of ["{org}/u1/notes/{id}", "orgs{x}/notes/{id}"]) {
    await assertRejects(() => node.read([bad]), TemplateError, undefined, bad);
    assertThrows(() => toObservePattern(plan(bad)), TemplateError);
  }
});
