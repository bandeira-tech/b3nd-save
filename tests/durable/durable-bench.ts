/**
 * The Durable Object `tests/durable-measure.ts` drives in `workerd`. One
 * object per configuration (`open`), holding the fixture of `fixture.ts`
 * in its own SQLite database, every statement metered by its cursor's
 * `rowsRead` and `rowsWritten`.
 *
 * Modes, for what a write costs:
 *
 *   - `plain`: the records alone (`SqliteStore` through a `SaveClient`);
 *   - `journal`: the records and their journal, no index;
 *   - `inline`: `durableSearchNode` with `index: "inline"`: the records
 *     and an FTS5 index written in the same transaction, no journal;
 *   - `follow`: `durableSearchNode` with `index: "follow"`: records,
 *     journal, and a follower that keeps the FTS5 index.
 *
 * Bundled with `worker.ts`; not type-checked by Deno.
 */

// @ts-nocheck: bundled for workerd, which provides `cloudflare:workers`.
import { DurableObject } from "cloudflare:workers";
import { durableExecutor, durableSearchNode } from "../../src/durable/mod.ts";
import { mapToBytes, SaveClient } from "../../src/clients/mod.ts";
import { BYTES_ENTITY } from "../../src/entity.ts";
import { journalled } from "../../src/journal.ts";
import { cursorOf } from "../../src/observe/mod.ts";
import { SqliteStore } from "../../src/sqlite/store.ts";
import { ftsSearch } from "../../src/search/fts5.ts";
import { isSearchRefusal } from "../../src/search/refusal.ts";
import {
  jsonText,
  matchesWords,
  parseSearch,
  words,
} from "../../src/search/text.ts";
import { placeRecords } from "./fixture.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** One journal over the object's root, outside it. */
const JOURNAL = "mutable://ops/journal/bench/";
const journals = (root) => [{ scope: root, prefix: JOURNAL }];

/**
 * What a record says, by the name a configuration gives (`config.text`).
 * A Worker that bundles this object may add its own.
 */
export const TEXTS = { json: jsonText };
const journalEntry = (change) => ({
  payload: encoder.encode(JSON.stringify({ uri: change.uri, op: change.op })),
});
const changeOf = ([, payload]) => JSON.parse(decoder.decode(payload)).uri;

const TABLE = "b";
const SEARCH_TABLE = "b_search";

/** Case-insensitive substring, NFC: a client's plain "includes". */
const fold = (text) => text.normalize("NFC").toLowerCase();

function bytesOf(payload) {
  if (payload instanceof Uint8Array) return payload.byteLength;
  if (payload === null || payload === undefined) return 0;
  return encoder.encode(JSON.stringify(payload)).byteLength;
}

export class Bench extends DurableObject {
  #cost = { rowsRead: 0, rowsWritten: 0, statements: 0 };
  /** Everything metered since `totals` last reset it. */
  #total = { rowsRead: 0, rowsWritten: 0, statements: 0 };
  /** What `cost` told of each read, by the array it was asked with. */
  #costs = new WeakMap();
  #config = null;
  #built = null;
  #readers = new Map();
  #wake = null;

  constructor(ctx, env) {
    super(ctx, env);
    const t0 = performance.now();
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS bench_config (id INTEGER PRIMARY KEY, config TEXT NOT NULL)`,
      );
      const row = ctx.storage.sql.exec(`SELECT config FROM bench_config`)
        .toArray()[0];
      if (row) {
        this.#config = JSON.parse(row.config);
        await this.#build();
        this.#wake = {
          buildMs: performance.now() - t0,
          ...this.#take(),
        };
      }
    });
  }

  #meter = (c) => {
    this.#cost.rowsRead += c.rowsRead;
    this.#cost.rowsWritten += c.rowsWritten;
    this.#cost.statements++;
    this.#total.rowsRead += c.rowsRead;
    this.#total.rowsWritten += c.rowsWritten;
    this.#total.statements++;
  };

  /** What was spent since the last take, and start again. */
  #take() {
    const out = { ...this.#cost };
    this.#cost = { rowsRead: 0, rowsWritten: 0, statements: 0 };
    return out;
  }

  async #build() {
    const c = this.#config;
    const storage = this.ctx.storage;
    if (c.mode === "follow" || c.mode === "inline") {
      const following = c.mode === "follow";
      const d = await durableSearchNode({
        storage,
        meter: this.#meter,
        cost: null,
        table: TABLE,
        index: c.mode,
        journal: following
          ? {
            journals: journals(c.root),
            entry: journalEntry,
            changeOf,
            retain: c.retain,
            limit: 500,
            poll: c.poll,
          }
          : null,
        search: {
          textOf: TEXTS[c.text],
          scope: [this.#config.root],
          table: SEARCH_TABLE,
          prefixes: c.prefixes,
          deadlineMs: 2_000,
        },
        follow: following ? { prefix: c.root, batch: 200, retry: 1_000 } : null,
      });
      this.#built = {
        node: d.node,
        executor: d.executor,
        follower: d.follower,
      };
      return;
    }
    const executor = durableExecutor(storage, this.#meter);
    const sqlite = new SqliteStore(TABLE, executor);
    await sqlite.provisionEntity(sqlite.entitySupport(BYTES_ENTITY));
    const store = c.mode === "journal"
      ? journalled(sqlite, {
        journals: journals(c.root),
        entry: journalEntry,
        retain: c.retain,
      })
      : sqlite;
    const client = new SaveClient(mapToBytes, BYTES_ENTITY, store);
    this.#built = { node: client, executor, follower: null };
  }

  /** A reader of the index with its own deadline, over the same tables. */
  #reader(deadlineMs) {
    let r = this.#readers.get(deadlineMs);
    if (!r) {
      const { executor } = this.#built;
      const records = new SaveClient(
        mapToBytes,
        BYTES_ENTITY,
        new SqliteStore(TABLE, executor),
      );
      r = ftsSearch(records, {
        executor,
        textOf: TEXTS[this.#config.text],
        scope: [this.#config.root],
        table: SEARCH_TABLE,
        // It only reads: the object's node keeps the index.
        receive: "pass",
        deadlineMs,
        batch: 5,
        // What each read cost, exact whatever else runs beside it.
        cost: (cost, locators) => this.#costs.set(locators, cost),
      });
      this.#readers.set(deadlineMs, r);
    }
    return r;
  }

  /**
   * Wait until the follower has handed on every journal entry written so
   * far: its saved resume point is the journal's head, nothing pending.
   * The head is read past the meter. (`caughtUp()` waits for two idle
   * looks, which come at the poll: a minute here.)
   */
  async #settled() {
    const follower = this.#built.follower;
    if (!follower) return;
    const head = this.ctx.storage.sql.exec(
      `SELECT uri FROM "${TABLE}_bytes_data" WHERE uri >= ? AND uri < ? ORDER BY uri DESC LIMIT 1`,
      JOURNAL,
      JOURNAL + "\uffff",
    ).toArray()[0]?.uri;
    if (head === undefined) return;
    const t0 = performance.now();
    for (;;) {
      const lag = follower.lag();
      if (
        lag.resume !== null && lag.pending === 0 && !lag.sweeping &&
        cursorOf(lag.resume) >= head
      ) return;
      if (performance.now() - t0 > 120_000) {
        throw new Error(`not settled: ${JSON.stringify(lag)}`);
      }
      await new Promise((r) => setTimeout(r, 2));
    }
  }

  /** Configure this object once; later calls answer what it holds. */
  async open(config) {
    if (typeof TEXTS[config?.text] !== "function") {
      throw new Error(`open: config.text names no TextOf: ${config?.text}`);
    }
    if (this.#config === null) {
      this.ctx.storage.sql.exec(
        `INSERT INTO bench_config (id, config) VALUES (1, ?)`,
        JSON.stringify(config),
      );
      this.#config = config;
      await this.#build();
    }
    return { config: this.#config, ...this.#take() };
  }

  /** Write the fixture's places `[from, to)`, 200 records per receive. */
  async load({ from, to, scale, seed }) {
    const t0 = performance.now();
    let records = 0;
    this.#take();
    for (let p = from; p < to; p++) {
      const all = placeRecords(p, scale, seed);
      for (let i = 0; i < all.length; i += 200) {
        const outputs = all.slice(i, i + 200).map((
          r,
        ) => [r.uri, encoder.encode(JSON.stringify(r.value))]);
        const results = await this.#built.node.receive(outputs);
        const refused = results.find((x) => !x.accepted);
        if (refused) throw new Error(`refused: ${refused.error}`);
        records += outputs.length;
      }
    }
    await this.#settled();
    return { records, ms: performance.now() - t0, ...this.#take() };
  }

  /** Write records a driver sends: `[uri, JSON value]`, one receive. */
  async put({ records }) {
    this.#take();
    const outputs = records.map(([uri, value]) => [
      uri,
      value === null ? null : encoder.encode(JSON.stringify(value)),
    ]);
    const results = await this.#built.node.receive(outputs);
    const refused = results.find((x) => !x.accepted);
    if (refused) throw new Error(`refused: ${refused.error}`);
    return { records: outputs.length, ...this.#take() };
  }

  async settle() {
    const t0 = performance.now();
    await this.#settled();
    return { ms: performance.now() - t0, ...this.#take() };
  }

  /**
   * Rows per record write: `n` new records, then each rewritten with new
   * words, then each deleted, one `receive` per record. Behind a follower
   * each write is followed until the index holds it, and that work counts.
   */
  async writeCost({ n }) {
    const place = `${this.#config.root}w${
      crypto.randomUUID().slice(0, 8)
    }/notes/`;
    const one = async (uri, value) => {
      const payload = value === null
        ? null
        : encoder.encode(JSON.stringify(value));
      const [result] = await this.#built.node.receive([[uri, payload]]);
      if (!result.accepted) throw new Error(`refused: ${result.error}`);
      await this.#settled();
    };
    const phase = async (f) => {
      this.#take();
      for (let i = 0; i < n; i++) await f(i);
      const c = this.#take();
      return {
        rowsWritten: c.rowsWritten / n,
        rowsRead: c.rowsRead / n,
        statements: c.statements / n,
      };
    };
    const text = (i, k) => ({
      title: `write test ${k} ${i}`,
      body: `alpha${k}x${i} bravo${k} charlie${i % 7}`,
    });
    const create = await phase((i) => one(`${place}${i}`, text(i, 1)));
    const rewrite = await phase((i) => one(`${place}${i}`, text(i, 2)));
    // The same words again: the index has nothing to change.
    const same = await phase((i) => one(`${place}${i}`, text(i, 2)));
    // A rewrite to a payload that says nothing, as an app that deletes by
    // tombstone writes: the record stays, its words leave the index.
    const tombstone = await phase((i) =>
      one(`${place}${i}`, { deleted: true })
    );
    // Written again with words, then removed.
    const revive = await phase((i) => one(`${place}${i}`, text(i, 3)));
    const remove = await phase((i) => one(`${place}${i}`, null));
    return { create, rewrite, same, tombstone, revive, remove };
  }

  /** One keystroke's read: every locator of `locators` in one `read`. */
  async search({ locators, deadlineMs }) {
    const reader = this.#reader(deadlineMs);
    this.#take();
    const t0 = performance.now();
    const answers = await reader.read(locators);
    const ms = performance.now() - t0;
    let rows = 0;
    let bytes = 0;
    let answered = 0;
    let late = 0;
    let other = 0;
    for (const [, slot] of answers) {
      if (isSearchRefusal(slot)) {
        if (slot.refused.code === "deadline") late++;
        else other++;
        continue;
      }
      answered++;
      for (const row of slot) {
        if (!Array.isArray(row) || typeof row[0] !== "string") continue;
        if (row[1] !== null && typeof row[1] === "object" && "next" in row[1]) {
          continue;
        }
        rows++;
        bytes += encoder.encode(row[0]).byteLength + bytesOf(row[1]);
      }
    }
    return {
      ms,
      answered,
      late,
      other,
      rows,
      bytes,
      ...this.#take(),
      // The read's own cost: the meter's window above holds whatever else
      // ran in the object meanwhile.
      cost: this.#costs.get(locators) ?? null,
    };
  }

  /** Everything this object's statements cost since the last reset. */
  totals({ reset }) {
    const out = { ...this.#total };
    if (reset) this.#total = { rowsRead: 0, rowsWritten: 0, statements: 0 };
    return out;
  }

  /**
   * Save one record, then ask for it until a search finds it: how long
   * from the save to its being findable. `locator` is a search only that
   * record's new text matches. Times are inside the object; the searches
   * that looked for it are counted apart from everyone else's.
   */
  async saveAndFind({ uri, value, locator, deadlineMs, giveUpMs }) {
    const reader = this.#reader(deadlineMs);
    const t0 = performance.now();
    const [result] = await this.#built.node.receive([
      [uri, encoder.encode(JSON.stringify(value))],
    ]);
    if (!result.accepted) throw new Error(`refused: ${result.error}`);
    const saved = performance.now();
    let looks = 0;
    let rowsRead = 0;
    let found = false;
    while (!found) {
      const asked = [locator];
      const [[, slot]] = await reader.read(asked);
      looks++;
      const cost = this.#costs.get(asked);
      rowsRead += (cost?.rowsRead ?? 0) + (cost?.recordsRead ?? 0);
      found = Array.isArray(slot) &&
        slot.some((row) =>
          row === uri || (Array.isArray(row) && row[0] === uri)
        );
      if (found) break;
      if (performance.now() - saved > giveUpMs) {
        throw new Error(`not findable after ${giveUpMs} ms: ${uri}`);
      }
      // Let the follower, and whoever else is waiting, run.
      await new Promise((r) => setTimeout(r, 1));
    }
    const at = performance.now();
    return {
      saveMs: saved - t0,
      findableMs: at - t0,
      afterSaveMs: at - saved,
      looks,
      looksRowsRead: rowsRead,
    };
  }

  /**
   * What the search replaces: one unpaged `<root>**?fn=find` per place,
   * every record read whole and matched where it lands.
   */
  async baseline({ roots, query, limit, match }) {
    const { executor } = this.#built;
    const records = new SaveClient(
      mapToBytes,
      BYTES_ENTITY,
      new SqliteStore(TABLE, executor),
    );
    const search = parseSearch(query);
    this.#take();
    const t0 = performance.now();
    const answers = await records.read(roots.map((r) => `${r}**?fn=find`));
    const readMs = performance.now() - t0;
    let rows = 0;
    let bytes = 0;
    let matched = 0;
    for (const [, list] of answers) {
      const kept = [];
      for (const [uri, payload] of list ?? []) {
        rows++;
        bytes += encoder.encode(uri).byteLength + bytesOf(payload);
        const text = TEXTS[this.#config.text](uri, payload);
        if (text === null) continue;
        const hit = match === "substring"
          ? fold(text).includes(fold(query.trim()))
          : matchesWords(words(text), search);
        if (hit) kept.push(uri);
      }
      matched += Math.min(kept.length, limit);
    }
    return {
      ms: performance.now() - t0,
      readMs,
      rows,
      bytes,
      matched,
      ...this.#take(),
    };
  }

  /**
   * Where one read's rows go: the same search through an executor that
   * sorts each statement by what it reads. The SQL text is read here only
   * to label the measure; nothing in the package does.
   */
  async explain({ locators }) {
    const by = {};
    let label = "other";
    const metered = durableExecutor(this.ctx.storage, (c) => {
      const e = by[label] ??= { statements: 0, rowsRead: 0, rowsWritten: 0 };
      e.statements++;
      e.rowsRead += c.rowsRead;
      e.rowsWritten += c.rowsWritten;
    });
    const labelled = {
      query(sql, args) {
        label = / MATCH /.test(sql)
          ? "fts5: candidates (MATCH)"
          : /_vocab"/.test(sql)
          ? "fts5: vocabulary"
          : /_docs"/.test(sql)
          ? "walk: _docs in URI order"
          : /_bytes_data"/.test(sql)
          ? "records: rows of the page"
          : "other";
        return metered.query(sql, args);
      },
      transaction: (fn) => metered.transaction(() => fn(labelled)),
    };
    const reader = ftsSearch(
      new SaveClient(
        mapToBytes,
        BYTES_ENTITY,
        new SqliteStore(TABLE, labelled),
      ),
      {
        executor: labelled,
        textOf: TEXTS[this.#config.text],
        scope: [this.#config.root],
        table: SEARCH_TABLE,
        receive: "pass",
        deadlineMs: 10_000,
        batch: 5,
        cost: null,
      },
    );
    const answers = await reader.read(locators);
    let rows = 0;
    for (const [, slot] of answers) {
      if (Array.isArray(slot)) rows += slot.length - 1;
    }
    return { rows, by };
  }

  async info() {
    const sql = this.ctx.storage.sql;
    const count = (t) => {
      try {
        return sql.exec(`SELECT count(*) AS n FROM "${t}"`).one().n;
      } catch {
        return null;
      }
    };
    return {
      config: this.#config,
      databaseSize: sql.databaseSize,
      records: count(`${TABLE}_bytes_data`),
      indexed: count(`${SEARCH_TABLE}_docs`),
      wake: this.#wake,
      lag: this.#built?.follower?.lag() ?? null,
    };
  }
}
