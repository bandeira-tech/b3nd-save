/**
 * @module
 * Index declarations: an app says, as data, what it expects indexed.
 *
 *     {
 *       "name": "app-a.notes",
 *       "version": 1,
 *       "covers": ["mutable://app/accounts/{account}/notes/{id}"],
 *       "text": ["/title", "/body"],
 *       "time": ["/updatedAt"]
 *     }
 *
 * A declaration is a record the app writes at a URI it owns, beside the
 * records it describes. `interpret` turns one into the two functions every
 * way of answering a search already takes, a `TextOf` and a `TimeOf`, so
 * the node that serves it holds no code of the app's: it reads the
 * declaration, not the domain.
 *
 * A declaration is named `name@version`, and a reader asks for it by that
 * name on the search locator (`x-search.index=app-a.notes@1`, see
 * `./declared.ts`). Anything that changes what is indexed is a new version:
 * a version is the contract, not a release number, so it is a whole number
 * and there is no "compatible" bump.
 *
 * See `./DECLARATIONS.md` for the design.
 */

import { matcher, plan, spellsOutRoute } from "../template/template.ts";
import { SearchError, type TextOf, type TimeOf } from "./text.ts";

/**
 * Turns a payload the app wrote in its own schema (protobuf, CBOR, a frame
 * of its own) into a value that JSON pointers can address. Registered by
 * the operator under the name a declaration's `decode` gives. Throwing
 * means "not one of ours, or damaged": the record has no text and no time.
 */
export type Decoder = (payload: unknown, uri: string) => unknown;

/** What an app writes to declare an index. Every key is checked. */
export interface IndexDeclaration {
  /** Lower case letters, digits and `.`, `_`, `-`, `/`; app's own prefix first. */
  name: string;
  /** A whole number above 0. A new one for any change to what is indexed. */
  version: number;
  /**
   * URI templates (`{var}`: one segment, `{+var}`: any) naming the records
   * indexed. Each is matched whole, so `…/events/{id}` does not cover
   * `…/events/{id}/status`.
   */
  covers: string[];
  /** Templates of URIs inside `covers` that are not records: status, links. */
  except?: string[];
  /** The decoder, by the name the operator registers it under. */
  decode?: string;
  /**
   * JSON pointers (RFC 6901) to the text. A string or number is taken as
   * it is; an array or object, every string and number inside it, keys
   * left out. `""` is the whole payload.
   */
  text: string[];
  /**
   * One pointer to an instant (a number of milliseconds since the epoch, or
   * an ISO 8601 date or date-time), or two: a date (`2026-12-20`) and a
   * time of day (`14:00`). A date-time with no offset is read as UTC.
   */
  time?: string[];
}

/** A declaration, ready to serve. */
export interface Interpreted {
  /** `name@version`, as a reader asks for it. */
  key: string;
  declaration: IndexDeclaration;
  /** True when a URI is one the declaration indexes. */
  covers(uri: string): boolean;
  /** Text of a covered record; null for every other URI. */
  textOf: TextOf;
  /** Null when the declaration names no `time`. */
  timeOf: TimeOf | null;
}

const NAME = /^[a-z0-9][a-z0-9._/-]{0,127}$/;
const KEYS = new Set([
  "name",
  "version",
  "covers",
  "except",
  "decode",
  "text",
  "time",
]);

/** `name@version`. */
export function declarationKey(
  declaration: Pick<IndexDeclaration, "name" | "version">,
): string {
  return `${declaration.name}@${declaration.version}`;
}

/**
 * Read `name@version` as a reader writes it. Throws `SearchError`, since a
 * malformed one is the reader's mistake.
 */
export function parseIndexKey(
  value: string,
): { name: string; version: number } {
  const at = value.lastIndexOf("@");
  const name = at < 0 ? "" : value.slice(0, at);
  const raw = at < 0 ? "" : value.slice(at + 1);
  const version = /^[1-9][0-9]{0,8}$/.test(raw) ? Number(raw) : NaN;
  if (!NAME.test(name) || !Number.isSafeInteger(version)) {
    throw new SearchError(
      `An index is named name@version, like app-a.notes@1: ${value}`,
    );
  }
  return { name, version };
}

function pointerTokens(pointer: string, where: string): string[] {
  if (typeof pointer !== "string") {
    throw new Error(`${where}: a JSON pointer must be a string`);
  }
  if (pointer === "") return [];
  if (!pointer.startsWith("/") || /~[^01]|~$/.test(pointer)) {
    throw new Error(
      `${where}: not a JSON pointer (RFC 6901): ${JSON.stringify(pointer)}`,
    );
  }
  return pointer.slice(1).split("/").map((t) =>
    t.replaceAll("~1", "/").replaceAll("~0", "~")
  );
}

function templates(value: unknown, where: string, empty: boolean): string[] {
  if (!Array.isArray(value) || (!empty && value.length === 0)) {
    throw new Error(`${where} must be a list of URI templates`);
  }
  for (const template of value) {
    if (typeof template !== "string") {
      throw new Error(`${where} must be a list of URI templates`);
    }
    const p = plan(template);
    if (p.query !== "") {
      throw new Error(
        `${where}: a template names records, not a query: ${template}`,
      );
    }
    if (!spellsOutRoute(p.prefix)) {
      throw new Error(
        `${where}: a template must spell out scheme and host (or, with no scheme, a first segment) before its first variable: ${template}`,
      );
    }
  }
  return value as string[];
}

/**
 * Check a declaration as read from the data layer: the parsed object, or
 * its bytes as UTF-8 JSON. Throws on anything it does not know, unknown
 * keys among them: a key a node skipped would be a contract it does not
 * keep.
 */
export function parseDeclaration(value: unknown): IndexDeclaration {
  let v = value;
  if (v instanceof Uint8Array) {
    v = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(v));
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    throw new Error("An index declaration is an object");
  }
  const d = v as Record<string, unknown>;
  for (const key of Object.keys(d)) {
    if (!KEYS.has(key)) {
      throw new Error(`An index declaration has no key ${key}`);
    }
  }
  if (typeof d.name !== "string" || !NAME.test(d.name)) {
    throw new Error(
      `An index declaration's name is lower case letters, digits, ".", "_", "-" and "/": ${
        JSON.stringify(d.name)
      }`,
    );
  }
  if (
    typeof d.version !== "number" || !Number.isSafeInteger(d.version) ||
    d.version < 1 || d.version > 999_999_999
  ) {
    throw new Error(
      `${d.name}: version is a whole number above 0: ${
        JSON.stringify(d.version)
      }`,
    );
  }
  const where = `${d.name}@${d.version}`;
  const out: IndexDeclaration = {
    name: d.name,
    version: d.version,
    covers: templates(d.covers, `${where} covers`, false),
    text: [],
  };
  if (d.except !== undefined) {
    out.except = templates(d.except, `${where} except`, true);
  }
  if (d.decode !== undefined) {
    if (typeof d.decode !== "string" || d.decode.length === 0) {
      throw new Error(`${where}: decode names a decoder`);
    }
    out.decode = d.decode;
  }
  if (!Array.isArray(d.text) || d.text.length === 0) {
    throw new Error(`${where}: text is a list of at least one JSON pointer`);
  }
  for (const p of d.text) pointerTokens(p, `${where} text`);
  out.text = d.text as string[];
  if (d.time !== undefined) {
    if (!Array.isArray(d.time) || d.time.length < 1 || d.time.length > 2) {
      throw new Error(
        `${where}: time is one JSON pointer (an instant) or two (a date and a time of day)`,
      );
    }
    for (const p of d.time) pointerTokens(p, `${where} time`);
    out.time = d.time as string[];
  }
  return out;
}

/** JSON with every object's keys in code-unit order, recursively. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${
      keys.map((k) =>
        `${JSON.stringify(k)}:${
          canonical((value as Record<string, unknown>)[k])
        }`
      ).join(",")
    }}`;
  }
  return JSON.stringify(value);
}

/**
 * The content hash of a declaration: `sha256:` and the hex SHA-256 of its
 * canonical JSON (keys sorted, no space), after `parseDeclaration`. Two
 * declarations hash alike exactly when they say the same thing in the same
 * words: the order of keys and the spacing of the record do not count, a
 * key present and empty (`"except": []`) does. A node records it when it
 * first serves `name@version`, and refuses that key with any other hash
 * from then on, so a version is never rewritten.
 */
export async function declarationHash(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonical(parseDeclaration(value)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "sha256:" +
    Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

function at(value: unknown, tokens: string[]): unknown {
  let here = value;
  for (const token of tokens) {
    if (Array.isArray(here)) {
      if (!/^(0|[1-9][0-9]*)$/.test(token)) return undefined;
      here = here[Number(token)];
    } else if (here !== null && typeof here === "object") {
      if (!Object.hasOwn(here, token)) return undefined;
      here = (here as Record<string, unknown>)[token];
    } else return undefined;
  }
  return here;
}

function collect(value: unknown, into: string[], depth: number): void {
  if (depth > 32) return;
  if (typeof value === "string") into.push(value);
  else if (typeof value === "number" && Number.isFinite(value)) {
    into.push(String(value));
  } else if (Array.isArray(value)) {
    for (const item of value) collect(item, into, depth + 1);
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) collect(item, into, depth + 1);
  }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?$/;

/** An instant from what the pointers found, or null. */
function instant(parts: unknown[]): number | null {
  let text: string;
  if (parts.length === 1) {
    const [only] = parts;
    if (typeof only === "number") return Number.isFinite(only) ? only : null;
    if (typeof only !== "string") return null;
    text = only;
  } else {
    const [date, time] = parts;
    if (typeof date !== "string" || typeof time !== "string") return null;
    if (!DATE.test(date)) return null;
    text = `${date}T${time}`;
  }
  if (DATE.test(text)) text += "T00:00Z";
  else if (!DATE_TIME.test(text)) return null;
  else if (!/(Z|[+-]\d{2}:\d{2})$/.test(text)) text += "Z";
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Turn a declaration into the functions a search node takes. `decoders` is
 * the operator's registry, passed in whole: a declaration naming a decoder
 * that is not in it is refused here, when the node is mounted, not on the
 * first record.
 *
 * Without `decode`, a payload is JSON: an object as the node in front of
 * the store hands it over, or bytes read as UTF-8 JSON. Anything else has
 * no text and no time.
 */
export function interpret(
  declaration: IndexDeclaration,
  options: { decoders: Record<string, Decoder> },
): Interpreted {
  const d = parseDeclaration(declaration);
  const key = declarationKey(d);
  if (options === undefined || options.decoders === undefined) {
    throw new Error(`${key}: decoders is required (it may be empty)`);
  }
  let decode: Decoder | null = null;
  if (d.decode !== undefined) {
    if (!Object.hasOwn(options.decoders, d.decode)) {
      throw new Error(
        `${key} reads its records with ${d.decode}, which no decoder here is registered as`,
      );
    }
    decode = options.decoders[d.decode];
  }
  const inside = d.covers.map((t) => matcher(plan(t)));
  const outside = (d.except ?? []).map((t) => matcher(plan(t)));
  const covers = (uri: string) =>
    inside.some((m) => m(uri) !== null) &&
    !outside.some((m) => m(uri) !== null);

  const valueOf = (uri: string, payload: unknown): { v: unknown } | null => {
    if (payload === null || payload === undefined || !covers(uri)) return null;
    try {
      if (decode !== null) return { v: decode(payload, uri) };
      if (payload instanceof Uint8Array) {
        return { v: JSON.parse(utf8.decode(payload)) };
      }
      if (typeof payload === "object") return { v: payload };
      return null;
    } catch {
      return null;
    }
  };

  const textTokens = d.text.map((p) => pointerTokens(p, key));
  const textOf: TextOf = (uri, payload) => {
    const value = valueOf(uri, payload);
    if (value === null) return null;
    const parts: string[] = [];
    for (const tokens of textTokens) collect(at(value.v, tokens), parts, 0);
    return parts.join(" ");
  };

  let timeOf: TimeOf | null = null;
  if (d.time !== undefined) {
    const timeTokens = d.time.map((p) => pointerTokens(p, key));
    timeOf = (uri, payload) => {
      const value = valueOf(uri, payload);
      if (value === null) return null;
      return instant(timeTokens.map((tokens) => at(value.v, tokens)));
    };
  }

  return { key, declaration: d, covers, textOf, timeOf };
}
