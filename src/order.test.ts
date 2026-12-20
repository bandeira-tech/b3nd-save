import { assertEquals } from "@std/assert";
import type { Output } from "@bandeira-tech/b3nd-core/types";
import { compareCodePoints } from "./order.ts";
import { mapToBytes, SaveClient } from "./clients/mod.ts";
import { BYTES_ENTITY } from "./entity.ts";
import { MemoryStore } from "./memory/mod.ts";

Deno.test("compareCodePoints - by code point, not by locale or UTF-16 unit", () => {
  // A locale puts "a" before "Z" and "u_9" before "u1"; code points do not.
  assertEquals(compareCodePoints("Z", "a") < 0, true);
  assertEquals(compareCodePoints("u1", "u_9") < 0, true);
  // UTF-16 units put U+10000 before U+FFFF; code points do not.
  assertEquals(compareCodePoints("￿", "\u{10000}") < 0, true);
  assertEquals(compareCodePoints("a", "ab") < 0, true);
  assertEquals(compareCodePoints("ab", "ab"), 0);
  const sorted = ["b", "\u{10000}", "a", "￿", "Z", "u_9", "u1"]
    .sort(compareCodePoints);
  assertEquals(sorted, ["Z", "a", "b", "u1", "u_9", "￿", "\u{10000}"]);
});

async function memoryNode() {
  const store = new MemoryStore();
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  return new SaveClient(mapToBytes, BYTES_ENTITY, store);
}

async function pageThrough(
  node: Awaited<ReturnType<typeof memoryNode>>,
  first: string,
): Promise<string[]> {
  const seen: string[] = [];
  let at: string | null = first;
  for (let i = 0; at !== null && i < 50; i++) {
    const [[, answer]] = await node.read([at]) as Output<unknown[]>[];
    const slot = answer[answer.length - 1] as Output<{ next: string | null }>;
    for (const row of answer.slice(0, -1)) {
      seen.push(typeof row === "string" ? row : (row as Output)[0]);
    }
    at = slot[1].next === null ? null : slot[0];
  }
  return seen;
}

Deno.test("memory store - paging what was written out of order loses nothing", async () => {
  // Written c, a, d, b, e and paged two at a time, this came back as
  // c, a, c, d, e: the rows were in the order written, the cursor was
  // compared by locale, so "b" was skipped and "c" answered twice.
  const node = await memoryNode();
  const ids = ["c", "a", "d", "b", "e", "Z", "u_9", "u1"];
  await node.receive(
    ids.map((id) => [`mutable://x/r/${id}`, new Uint8Array([1])] as const),
  );
  const want = ids.map((id) => `mutable://x/r/${id}`).sort(compareCodePoints);
  for (const limit of [1, 2, 3, 7]) {
    for (
      const first of [
        `mutable://x/r/*?fn=ls&format=uris&limit=${limit}`,
        `mutable://x/r/*?fn=ls&limit=${limit}`,
        `mutable://x/**?fn=find&format=uris&limit=${limit}`,
      ]
    ) {
      assertEquals(await pageThrough(node, first), want, first);
    }
  }
});

Deno.test("memory store - a desc page walks back without loss", async () => {
  const node = await memoryNode();
  const ids = ["c", "a", "d", "b", "e"];
  await node.receive(
    ids.map((id) => [`mutable://x/r/${id}`, new Uint8Array([1])] as const),
  );
  const want = ids.map((id) => `mutable://x/r/${id}`).sort(compareCodePoints)
    .reverse();
  assertEquals(
    await pageThrough(
      node,
      "mutable://x/r/*?fn=ls&format=uris&sortOrder=desc&limit=2",
    ),
    want,
  );
});
