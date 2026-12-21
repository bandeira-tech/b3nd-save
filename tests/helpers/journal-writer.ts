/**
 * A writer in a process of its own, for the journal tests: it opens the
 * SQLite file it is given, writes `count` records under `<prefix>`
 * through a journalled `SaveClient`, `batch` at a time, deletes every
 * fifth after writing it, and prints what it left as JSON: `{ uri: text
 * | null }`.
 *
 *     deno run -A tests/helpers/journal-writer.ts <db> <prefix> <count> <batch>
 */

import type { Output } from "@bandeira-tech/b3nd-core/types";
import { mapToBytes, SaveClient } from "../../src/clients/mod.ts";
import { BYTES_ENTITY } from "../../src/entity.ts";
import { journalled } from "../../src/journal.ts";
import { SqliteStore } from "../../src/sqlite/store.ts";
import { fileExecutor, JOURNAL_LAYOUT, journalEntry } from "./journal.ts";

const [path, prefix, count, batch] = Deno.args;
const { executor, close } = fileExecutor(path);
const store = journalled(new SqliteStore("t", executor), {
  journals: [JOURNAL_LAYOUT],
  entry: journalEntry,
  retain: 1_000_000,
});
const client = new SaveClient(mapToBytes, BYTES_ENTITY, store);
const encoder = new TextEncoder();

const left: Record<string, string | null> = {};
const n = Number(count);
const size = Number(batch);
for (let i = 0; i < n; i += size) {
  const outputs: Output[] = [];
  for (let k = i; k < Math.min(n, i + size); k++) {
    const uri = `${prefix}${String(k).padStart(5, "0")}`;
    const text = `${prefix} ${k}`;
    outputs.push([uri, encoder.encode(text)]);
    left[uri] = text;
    if (k % 5 === 4) {
      outputs.push([uri, null]);
      left[uri] = null;
    }
  }
  const results = await client.receive(outputs);
  const refused = results.find((r) => !r.accepted);
  if (refused) throw new Error(`refused: ${refused.error}`);
  // Let the other writer in between batches.
  await new Promise((resolve) => setTimeout(resolve, 0));
}
close();
console.log(JSON.stringify(left));
