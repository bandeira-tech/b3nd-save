/**
 * @module
 * A change journal kept in the store's own grammar: for every change it
 * accepts under a scope, the store also writes one ordinary output under a
 * prefix the operator names, keyed by a sequence number. A follower that
 * wants what changed since it last looked reads that prefix from its
 * cursor, with an ordinary paged `fn=ls`. There is no new verb: a node is
 * still `{ receive, read, observe, status }`, and a tail is a read.
 *
 *     const store = journalled(sqlite, {
 *       journals: [{
 *         scope: "mutable://app/orgs/{org}/",
 *         prefix: "mutable://app/journal/{org}/",
 *       }],
 *       entry: (change) => ({ payload: encodeChange(change) }),
 *       retain: 100_000,
 *     });
 *     const records = new SaveClient(mapToBytes, BYTES_ENTITY, store);
 *     // …writers write through any client, in any process…
 *     const page = await tailJournal(records, {
 *       prefix: "mutable://app/journal/acme/",
 *       after: cursor, // journalStart(prefix) the first time
 *       limit: 200,
 *     });
 *
 * ## An entry
 *
 * `<prefix><seq>`, the sequence number written in `SEQ_DIGITS` decimal
 * digits with zeros in front, so code-point order (the order every
 * listing in this package answers in) is sequence order. Its record is
 * whatever `entry(change)` makes of `{ seq, uri, op }`; the store does not
 * encode it. A delete is journalled like a write, with `op: "delete"`.
 * What an entry says is that a URI changed, not what it holds now: a
 * follower reads the record as it is when it gets there.
 *
 * ## What a store must promise
 *
 * A store carries a journal when it implements `JournalMedium`, which asks
 * for three things of each `writeJournalled` call:
 *
 *   1. **One unit.** The records' changes and their entries take effect
 *      together or not at all.
 *   2. **Gap-free.** Each journal's new entries take the next sequence
 *      numbers after its newest entry, with no number skipped and none
 *      taken twice, whatever other writers (clients, processes) do.
 *   3. **Commit order is sequence order.** Once entry `n` can be read,
 *      every entry before it, and the change behind each, can be read too.
 *
 * Together these let a follower trust a gap: a missing number can only
 * mean the journal let it go (retention), never that a writer has it in
 * flight. A store that cannot promise all three (no transaction across
 * keys, or numbers drawn outside the unit that commits them) cannot carry
 * a journal, and `journalled` refuses it.
 *
 * ## Retention
 *
 * Each journal keeps its newest `retain` entries. The call that writes
 * entry `n` deletes entry `n - retain` in the same unit, so the journal
 * never grows past `retain` and nothing else has to run to keep it there.
 * The newest entry is never deleted, so the next number is always found
 * from the journal itself. A follower whose cursor is older than the
 * oldest entry kept sees the gap and sweeps the scope.
 *
 * ## Doors
 *
 * A tail is a listing of the journal's prefix, so the right to tail is
 * the right to list that prefix. Put each journal inside the same walls
 * as its scope (a hole per owner, as above), and a door that admits an
 * owner's root admits that owner's journal and no one else's.
 */

import type {
  DeleteResult,
  Output,
  ProtocolInterfaceNode,
  StatusResult,
} from "@bandeira-tech/b3nd-core/types";
import type { EntityStore } from "./entity-store.ts";
import type { EntityMeta, EntityRecord } from "./entity.ts";
import { storageFailure } from "./errors.ts";
import type { StoreWriteResult } from "./types.ts";
import {
  type Nudge,
  type Observe,
  parseObserveLocator,
  resumePoint,
  waiter,
} from "./observe/mod.ts";

/** Digits in an entry's sequence number: enough for every safe integer. */
export const SEQ_DIGITS = 16;

/** What a journal entry says happened. */
export interface JournalChange {
  /** The entry's number in its journal: 1, 2, 3, … */
  seq: number;
  /** The URI that changed, as the store sees it. */
  uri: string;
  op: "write" | "delete";
}

/**
 * One journal: the records it covers and where its entries go. Both end in
 * "/". A segment written `{name}` is a hole that takes one segment of a
 * URI; each hole in `prefix` must be one of `scope`'s, and fills with what
 * that hole took. So `{ scope: "mutable://app/orgs/{org}/", prefix:
 * "mutable://app/journal/{org}/" }` keeps one journal per org.
 */
export interface JournalLayout {
  scope: string;
  prefix: string;
}

export interface JournalOptions {
  /** Which changes are journalled, and where. At least one. */
  journals: JournalLayout[];
  /**
   * The record an entry is stored as, in the entity the change was made
   * in. Synchronous: it runs inside the store's transaction.
   */
  entry: (change: JournalChange) => EntityRecord;
  /** Entries each journal keeps: a whole number above 0. */
  retain: number;
}

/** One change handed to a store that carries a journal. */
export interface JournalOp {
  uri: string;
  /** The record to write; null deletes the URI. */
  record: EntityRecord | null;
  /** The journals (filled prefixes) that get an entry for it. */
  journals: string[];
}

/** What a store needs to write entries: how to make one, how many to keep. */
export interface JournalPlan {
  entry: (change: JournalChange) => EntityRecord;
  retain: number;
}

/**
 * A store that can carry a journal. See the module comment for what it
 * promises: one unit, gap-free, commit order is sequence order.
 */
export interface JournalMedium<TMeta extends EntityMeta = EntityMeta> {
  /**
   * Apply `ops` in order, and for each one accepted write an entry in each
   * of its journals, trimming each journal to `plan.retain` entries, all
   * in one unit. Per-op results in input order.
   */
  writeJournalled(
    meta: TMeta,
    ops: JournalOp[],
    plan: JournalPlan,
  ): Promise<StoreWriteResult[]>;
}

// ── Keys ─────────────────────────────────────────────────────────────

/** The URI of entry `seq` of the journal at `prefix`. */
export function seqKey(prefix: string, seq: number): string {
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new Error(
      `journal: a sequence number is a safe whole number: ${seq}`,
    );
  }
  return prefix + String(seq).padStart(SEQ_DIGITS, "0");
}

/**
 * Where a follower that has read nothing of the journal at `prefix`
 * stands: entry 0, which is never written. Every entry sorts after it.
 */
export function journalStart(prefix: string): string {
  return seqKey(prefix, 0);
}

/**
 * The sequence number of an entry or a cursor under `prefix`; throws on
 * anything else, so a journal polluted by an outside write is not read as
 * a gap or a reset.
 */
export function seqOf(prefix: string, key: string): number {
  const digits = key.startsWith(prefix) ? key.slice(prefix.length) : "";
  if (digits.length !== SEQ_DIGITS || !/^[0-9]+$/.test(digits)) {
    throw new Error(`journal: ${key} is not an entry of ${prefix}`);
  }
  return Number(digits);
}

// ── Layouts ──────────────────────────────────────────────────────────

const HOLE = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

interface Template {
  text: string;
  /** Segments, the last one "" (the trailing "/"). */
  segments: string[];
  holes: string[];
}

function template(text: string, what: string): Template {
  if (typeof text !== "string" || !text.endsWith("/")) {
    throw new Error(`journal: ${what} is required and ends in "/": ${text}`);
  }
  if (/[*?#]/.test(text)) {
    throw new Error(`journal: ${what} holds no wildcard: ${text}`);
  }
  const segments = text.split("/");
  const holes: string[] = [];
  for (const s of segments) {
    if (!s.includes("{") && !s.includes("}")) continue;
    const m = HOLE.exec(s);
    if (!m) {
      throw new Error(
        `journal: a hole in ${what} is a whole segment, {name}: ${text}`,
      );
    }
    if (holes.includes(m[1])) {
      throw new Error(`journal: hole {${m[1]}} twice in ${what}: ${text}`);
    }
    holes.push(m[1]);
  }
  return { text, segments, holes };
}

/**
 * The holes' values when `uri` lies under `t` (strictly below it), else
 * null. A hole takes one non-empty segment.
 */
function under(t: Template, uri: string): Map<string, string> | null {
  if (t.holes.length === 0) {
    return uri.length > t.text.length && uri.startsWith(t.text)
      ? new Map()
      : null;
  }
  const parts = uri.split("/");
  // The template's segments before its trailing "", and one more at least.
  const n = t.segments.length - 1;
  if (parts.length <= n) return null;
  const filled = new Map<string, string>();
  for (let i = 0; i < n; i++) {
    const want = t.segments[i];
    const m = HOLE.exec(want);
    if (m) {
      if (parts[i] === "") return null;
      filled.set(m[1], parts[i]);
    } else if (parts[i] !== want) return null;
  }
  const rest = parts.slice(n).join("/");
  return rest.length > 0 ? filled : null;
}

function fill(t: Template, values: Map<string, string>): string {
  return t.segments.map((s) => {
    const m = HOLE.exec(s);
    return m ? values.get(m[1])! : s;
  }).join("/");
}

interface Compiled {
  scope: Template;
  prefix: Template;
}

function compile(journals: JournalLayout[]): Compiled[] {
  if (!Array.isArray(journals) || journals.length === 0) {
    throw new Error("journal: journals is required, one at least");
  }
  const out = journals.map((j, i) => {
    const scope = template(j?.scope, `journals[${i}].scope`);
    const prefix = template(j?.prefix, `journals[${i}].prefix`);
    for (const h of prefix.holes) {
      if (!scope.holes.includes(h)) {
        throw new Error(
          `journal: hole {${h}} of ${prefix.text} is not one of ${scope.text}`,
        );
      }
    }
    return { scope, prefix };
  });
  // No journal inside a scope: its entries would be journalled in turn.
  // Each hole of a prefix is filled with a segment no scope names, which
  // any hole of a scope takes and no literal segment equals.
  for (const { prefix } of out) {
    const sample = fill(
      prefix,
      new Map(prefix.holes.map((h) => [h, "\u0000"])),
    ) + "0";
    for (const { scope } of out) {
      if (under(scope, sample) !== null) {
        throw new Error(
          `journal: ${prefix.text} lies inside the scope ${scope.text}`,
        );
      }
    }
  }
  return out;
}

// ── The wrapper ──────────────────────────────────────────────────────

/** True when `store` carries journals. */
export function canJournal<TMeta extends EntityMeta>(
  store: EntityStore<TMeta>,
): store is EntityStore<TMeta> & JournalMedium<TMeta> {
  return typeof (store as Partial<JournalMedium<TMeta>>)?.writeJournalled ===
    "function";
}

/**
 * `store`, journalling every write and delete under a journal's scope in
 * that journal, in the same unit as the change. A write or delete under a
 * journal's prefix is refused: the journal is written by the journal only.
 * Reads pass through, so a tail is an ordinary read of the journal's
 * prefix, through any client over this store or another one over the same
 * database. Throws when `store` cannot carry a journal (`JournalMedium`).
 */
export function journalled<TMeta extends EntityMeta>(
  store: EntityStore<TMeta>,
  options: JournalOptions,
): EntityStore<TMeta> {
  const who = "journalled";
  if (!store || typeof store.write !== "function") {
    throw new Error(`${who}: store is required`);
  }
  if (!canJournal(store)) {
    throw new Error(
      `${who}: this store cannot carry a journal: it has no writeJournalled ` +
        `(one unit, gap-free, commit order is sequence order)`,
    );
  }
  const o = options ?? ({} as JournalOptions);
  const layouts = compile(o.journals);
  if (typeof o.entry !== "function") {
    throw new Error(`${who}: entry is required`);
  }
  if (!Number.isInteger(o.retain) || o.retain < 1) {
    throw new Error(
      `${who}: retain must be a whole number above 0: ${o.retain}`,
    );
  }
  const plan: JournalPlan = { entry: o.entry, retain: o.retain };

  /** The journals of `uri`, or an error when it lies inside a journal. */
  function journalsOf(uri: string): string[] | string {
    for (const { prefix } of layouts) {
      if (under(prefix, uri) !== null) {
        return `${uri} lies inside the journal ${prefix.text}, which only the journal writes`;
      }
    }
    const out: string[] = [];
    for (const { scope, prefix } of layouts) {
      const values = under(scope, uri);
      if (values === null) continue;
      const p = fill(prefix, values);
      if (!out.includes(p)) out.push(p);
    }
    return out;
  }

  async function apply(
    meta: TMeta,
    changes: { uri: string; record: EntityRecord | null }[],
  ): Promise<StoreWriteResult[]> {
    const results: StoreWriteResult[] = new Array(changes.length);
    const ops: JournalOp[] = [];
    const at: number[] = [];
    changes.forEach(({ uri, record }, i) => {
      const journals = journalsOf(uri);
      if (typeof journals === "string") {
        results[i] = {
          success: false,
          ...storageFailure(new Error(journals), "Refused", uri),
        };
        return;
      }
      ops.push({ uri, record, journals });
      at.push(i);
    });
    if (ops.length > 0) {
      const got = await (store as EntityStore<TMeta> & JournalMedium<TMeta>)
        .writeJournalled(meta, ops, plan);
      at.forEach((i, k) => {
        results[i] = got[k] ?? { success: false, error: "no answer" };
      });
    }
    return results;
  }

  return {
    entitySupport: (schema) => store.entitySupport(schema),
    entityStatus: (meta) => store.entityStatus(meta),
    provisionEntity: (meta) => store.provisionEntity(meta),
    read: (meta, urls) => store.read(meta, urls),
    write: (meta, entries) =>
      apply(meta, entries.map(({ uri, record }) => ({ uri, record }))),
    async delete(meta, uris): Promise<DeleteResult[]> {
      const got = await apply(meta, uris.map((uri) => ({ uri, record: null })));
      return got.map((r) => ({ ...r }));
    },
    async status(): Promise<StatusResult> {
      const status = await store.status();
      return {
        ...status,
        details: {
          ...(status.details ?? {}),
          journal: {
            journals: layouts.map((l) => ({
              scope: l.scope.text,
              prefix: l.prefix.text,
            })),
            retain: o.retain,
          },
        },
      };
    },
    capabilities: () => store.capabilities?.() ?? {},
  };
}

// ── Reading a journal ────────────────────────────────────────────────

/**
 * The locator of a tail: up to `limit` entries of the journal at `prefix`
 * after the entry or cursor `after`, in sequence order. An ordinary
 * paged listing; nothing here is particular to journals.
 */
export function tailLocator(
  prefix: string,
  after: string,
  limit: number,
): string {
  const params = new URLSearchParams({
    fn: "ls",
    sortBy: "uri",
    cursor: after,
    limit: String(limit),
  });
  return `${prefix}?${params}`;
}

/** The locator of a journal's newest entry: a listing of one, backwards. */
export function headLocator(prefix: string): string {
  const params = new URLSearchParams({
    fn: "ls",
    format: "uris",
    sortBy: "uri",
    sortOrder: "desc",
    limit: "1",
  });
  return `${prefix}?${params}`;
}

/** One page of a tail. */
export interface JournalPage {
  /** The entries, `[entryUri, payload]`, in sequence order. */
  entries: Output[];
  /** Where the next tail starts: the last entry read, or `after`. */
  last: string;
  /**
   * False when the first entry is not the one right after `after`: the
   * journal no longer holds what came between (retention), and whoever
   * follows it has to sweep.
   */
  continuous: boolean;
  /** True when the page reached the journal's newest entry. */
  end: boolean;
}

function withoutSlot(page: unknown): unknown[] {
  if (!Array.isArray(page)) {
    throw new Error(`journal: a listing answered ${JSON.stringify(page)}`);
  }
  const last = page[page.length - 1];
  const isSlot = Array.isArray(last) && last.length === 2 &&
    last[1] !== null && typeof last[1] === "object" &&
    !Array.isArray(last[1]) && "next" in last[1];
  return isSlot ? page.slice(0, -1) : page;
}

/**
 * Read up to `limit` entries after `after` (an entry's URI, or
 * `journalStart(prefix)`). A read with a cursor, no more.
 */
export async function tailJournal(
  node: Pick<ProtocolInterfaceNode, "read">,
  { prefix, after, limit }: { prefix: string; after: string; limit: number },
): Promise<JournalPage> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`tailJournal: limit must be a whole number above 0`);
  }
  const from = seqOf(prefix, after);
  const [row] = await node.read([tailLocator(prefix, after, limit)]);
  const entries = withoutSlot(row?.[1]) as Output[];
  for (const e of entries) {
    if (!Array.isArray(e) || typeof e[0] !== "string") {
      throw new Error(`tailJournal: ${prefix} answered ${JSON.stringify(e)}`);
    }
  }
  const first = entries.length > 0 ? seqOf(prefix, entries[0][0]) : null;
  return {
    entries,
    last: entries.length > 0 ? entries[entries.length - 1][0] : after,
    continuous: first === null || first === from + 1,
    end: entries.length < limit,
  };
}

// ── Observing through a journal ──────────────────────────────────────

/** What `observeJournal` needs: where the journals are, how to read them. */
export interface JournalObserveOptions {
  /** Where the journal is read from: any node over the same database. */
  node: Pick<ProtocolInterfaceNode, "read">;
  /**
   * The journals the store keeps, as given to `journalled`. An observed
   * prefix is served by the journal whose scope holds it.
   */
  journals: JournalLayout[];
  /** The URI an entry names, read from the entry as `node` answers it. */
  changeOf: (entry: Output) => string;
  /** Entries read per tail. */
  limit: number;
  /** Milliseconds between looks once a look has reached the newest entry. */
  poll: number;
  /** What may wake it before `poll` is up; null: only the poll. */
  nudge: Nudge | null;
}

/** The holes' values when `prefix` lies at or under `t`, else null. */
function covering(t: Template, prefix: string): Map<string, string> | null {
  const parts = prefix.split("/");
  const n = t.segments.length - 1;
  if (parts.length - 1 < n) return null;
  const filled = new Map<string, string>();
  for (let i = 0; i < n; i++) {
    const m = HOLE.exec(t.segments[i]);
    if (m) {
      if (parts[i] === "") return null;
      filled.set(m[1], parts[i]);
    } else if (parts[i] !== t.segments[i]) return null;
  }
  return filled;
}

/**
 * `observe` supplied by the store's journal: guarantee `resumable` (see
 * `./observe/mod.ts`). Observing `<prefix>**?cursor=<entry URI>` yields the
 * URI each entry after that one names, in sequence order, a page at a
 * time, each page ending in a resume point at its last entry; then it
 * looks again every `poll` ms (or when nudged) and yields an idle resume
 * point each time it finds nothing new. With no cursor or an empty one it
 * starts at the newest entry, after a gap. A cursor the journal no longer
 * holds (retention let it go), one past the newest entry (a journal
 * cleared), or one that is not an entry of this journal is answered with
 * a gap and the oldest entry kept.
 *
 * A URI changed twice within a page is yielded once. Across a resume it
 * may be yielded again (at least once); never skipped.
 */
export function observeJournal(options: JournalObserveOptions): Observe {
  const who = "observeJournal";
  const o = options ?? ({} as JournalObserveOptions);
  if (!o.node || typeof o.node.read !== "function") {
    throw new Error(`${who}: node is required, with read`);
  }
  const layouts = compile(o.journals);
  if (typeof o.changeOf !== "function") {
    throw new Error(`${who}: changeOf is required`);
  }
  if (!Number.isInteger(o.limit) || o.limit < 1) {
    throw new Error(`${who}: limit must be a whole number above 0`);
  }
  if (typeof o.poll !== "number" || !(o.poll >= 0)) {
    throw new Error(`${who}: poll must be milliseconds, 0 or more`);
  }
  if (
    o.nudge === undefined || (o.nudge !== null && typeof o.nudge !== "function")
  ) {
    throw new Error(`${who}: nudge is required (null: only the poll)`);
  }
  const { node, changeOf, limit } = o;

  function journalOf(prefix: string): string {
    for (const { scope, prefix: at } of layouts) {
      const values = covering(scope, prefix);
      if (values !== null) return fill(at, values);
    }
    throw new Error(`${who}: no journal's scope holds ${prefix}`);
  }

  return async function* (locators, signal) {
    if (locators.length !== 1) {
      throw new Error(`${who}: observe one locator at a time`);
    }
    const { pattern, prefix, cursor } = parseObserveLocator(locators[0]);
    const at = journalOf(prefix);
    const wait = waiter(o.poll, o.nudge, signal);
    const head = async () => (await journalHead(node, at)) ?? journalStart(at);

    let after: string;
    let from: number | null = null;
    if (cursor !== null && cursor !== "") {
      try {
        from = seqOf(at, cursor);
      } catch {
        from = null;
      }
    }
    if (from === null) {
      after = await head();
      yield [pattern, resumePoint(pattern, after)];
    } else after = cursor!;

    let first = from !== null;
    while (!signal.aborted) {
      const page = await tailJournal(node, { prefix: at, after, limit });
      const batch: string[] = [];
      if (!page.continuous) batch.push(pattern);
      else if (first && page.entries.length === 0) {
        // Nothing after the cursor: a journal behind it was cleared.
        const newest = await head();
        if (seqOf(at, newest) < from!) {
          after = newest;
          yield [pattern, resumePoint(pattern, after)];
          first = false;
          continue;
        }
      }
      first = false;
      const seen = new Set<string>();
      for (const entry of page.entries) {
        const uri = changeOf(entry);
        if (uri.startsWith(prefix) && !seen.has(uri)) {
          seen.add(uri);
          batch.push(uri);
        }
      }
      after = page.last;
      if (batch.length > 0 || page.end) {
        yield [...batch, resumePoint(pattern, after)];
      }
      if (page.end) await wait();
    }
  };
}

/** The URI of the journal's newest entry; null when it holds none. */
export async function journalHead(
  node: Pick<ProtocolInterfaceNode, "read">,
  prefix: string,
): Promise<string | null> {
  const [row] = await node.read([headLocator(prefix)]);
  const uris = withoutSlot(row?.[1]);
  const head = uris[0];
  if (head === undefined) return null;
  if (typeof head !== "string") {
    throw new Error(`journalHead: ${prefix} answered ${JSON.stringify(head)}`);
  }
  seqOf(prefix, head);
  return head;
}
