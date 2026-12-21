/**
 * A writer in a process of its own, for the observe measures: it opens a
 * SQLite file or a Postgres database, writes `count` records under
 * `<prefix>`, ten at a time, through a plain or journalled store, and
 * prints how many it wrote.
 *
 *     deno run -A tests/helpers/observe-writer.ts \
 *       sqlite <file> <journal 0|1> <prefix> <count>
 *     deno run -A tests/helpers/observe-writer.ts \
 *       pg <url> <tablePrefix> <journal 0|1> <notify|-> <prefix> <count>
 */

import type { Output } from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../../src/clients/mod.ts";
import { BYTES_ENTITY } from "../../src/entity.ts";
import type { EntityStore } from "../../src/entity-store.ts";
import { journalled } from "../../src/journal.ts";
import { PostgresStore } from "../../src/postgres/mod.ts";
import { SqliteStore } from "../../src/sqlite/store.ts";
import { fileExecutor, JOURNAL_LAYOUT, journalEntry } from "./journal.ts";
import { pgExecutor } from "./pg.ts";

const [kind, ...rest] = Deno.args;
let store: EntityStore;
let close: () => Promise<void> | void;
let journal: boolean;
let prefix: string;
let count: number;
if (kind === "sqlite") {
  const [path, j, p, c] = rest;
  const side = fileExecutor(path);
  store = new SqliteStore("t", side.executor);
  close = side.close;
  journal = j === "1";
  prefix = p;
  count = Number(c);
} else {
  const [url, table, j, notify, p, c] = rest;
  const side = pgExecutor(url, 2);
  store = new PostgresStore(
    table,
    side.executor,
    notify === "-" ? {} : { notify },
  );
  close = side.close;
  journal = j === "1";
  prefix = p;
  count = Number(c);
}
if (journal) {
  store = journalled(store, {
    journals: [JOURNAL_LAYOUT],
    entry: journalEntry,
    retain: 1_000_000,
  });
}
const client = new SaveClient(mapToBytes, BYTES_ENTITY, store);
const encoder = new TextEncoder();
for (let i = 0; i < count; i += 10) {
  const outputs: Output<Uint8Array>[] = [];
  for (let k = i; k < Math.min(count, i + 10); k++) {
    outputs.push([`${prefix}${k}`, encoder.encode(`other ${k}`)]);
  }
  const results = await client.receive(outputs);
  if (results.some((r) => !r.accepted)) throw new Error("a write refused");
  await new Promise((resolve) => setTimeout(resolve, 2));
}
await close();
console.log(count);
