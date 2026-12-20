/**
 * @module
 * URI Templates (RFC 6570) as b3nd locators. A spike.
 *
 * A protocol on b3nd already describes its address space with templates:
 *
 *     mutable://app/users/{user}/notes/{id}
 *
 * This module makes the same string the query. Give it the values you know
 * and it expands them the way RFC 6570 says; the variables you leave out
 * become holes, and the template with holes names a set of URIs:
 *
 *     plan("mutable://app/users/{user}/notes/{id}", { user: "alice" })
 *       → every URI of the form mutable://app/users/alice/notes/<one segment>
 *
 * The result is a {@link TemplatePlan}: a literal prefix, an exclusive
 * upper bound for it, what follows the prefix, and one anchored regular
 * expression that says exactly which URIs match. A node that stores
 * outputs turns the plan into whatever its backend speaks (`./sql.ts`,
 * `./redis.ts`); a node that only routes passes the locator along
 * untouched, because `{` and `}` cannot appear in a real URI and so a
 * template can never be mistaken for one.
 *
 * What is taken from the RFC, and what is not:
 *
 *   - Expansion is RFC 6570 Levels 1 to 3: `{var}`, `{+var}`, `{#var}`,
 *     `{.var}`, `{/var}`, `{;var}`, `{?var}`, `{&var}`, with lists of
 *     variables. The RFC's own examples are the tests.
 *   - Level 4 (the `:n` prefix and the `*` explode modifiers, list and
 *     map values) is refused, not half-implemented.
 *   - The RFC defines expansion only. Leaving a variable out and reading
 *     the gap as "any value" is this module's addition, and it is allowed
 *     for two forms only: `{var}`, which stands for one or more characters
 *     with no `/`, and `{+var}`, which stands for one or more characters of
 *     any kind. Every other expression is expanded as the RFC says, with
 *     undefined variables dropped.
 */

/** A template or its parameters could not be used. The caller's mistake. */
export class TemplateError extends Error {
  /** Same code b3nd uses for a locator a node rejects; HTTP answers 400. */
  readonly code = "INVALID_URI";
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

// ── parsing ─────────────────────────────────────────────────────────

type Operator = "" | "+" | "#" | "." | "/" | ";" | "?" | "&";

/** Literal text of a template. */
export interface Literal {
  kind: "literal";
  text: string;
}

/** `{…}`: an operator and the variables it applies to. */
export interface Expression {
  kind: "expression";
  operator: Operator;
  names: string[];
}

/** A parsed template. */
export interface Template {
  source: string;
  parts: (Literal | Expression)[];
}

/** Values for a template's variables. `undefined` and `null` mean "not given". */
export type Params = Record<
  string,
  string | number | boolean | null | undefined
>;

const VARCHAR = "(?:[A-Za-z0-9_]|%[0-9A-Fa-f]{2})";
const VARNAME = new RegExp(`^${VARCHAR}+(?:\\.${VARCHAR}+)*$`);

/**
 * RFC 6570 section 2.1: the first character literal text may not hold,
 * or null. Outside ASCII the RFC allows `ucschar` and `iprivate`, which
 * leaves out the C1 controls, the noncharacters and lone surrogates.
 */
function notLiteral(text: string): string | null {
  for (let i = 0; i < text.length;) {
    const point = text.codePointAt(i)!;
    const ch = String.fromCodePoint(point);
    if (point < 0x80) {
      if (point <= 0x20 || point === 0x7f || "\"'<>\\^`{|}".includes(ch)) {
        return ch;
      }
      if (ch === "%" && !/^%[0-9A-Fa-f]{2}/.test(text.slice(i, i + 3))) {
        return ch;
      }
    } else if (!allowedBeyondAscii(point)) return ch;
    i += ch.length;
  }
  return null;
}

function allowedBeyondAscii(point: number): boolean {
  if (point >= 0xd800 && point <= 0xdfff) return false; // half a pair
  // iprivate
  if (
    (point >= 0xe000 && point <= 0xf8ff) ||
    (point >= 0xf0000 && point <= 0xffffd) ||
    (point >= 0x100000 && point <= 0x10fffd)
  ) return true;
  // ucschar
  if (point >= 0xa0 && point <= 0xd7ff) return true;
  if (point >= 0xf900 && point <= 0xfdcf) return true;
  if (point >= 0xfdf0 && point <= 0xffef) return true;
  if (point >= 0xe0000 && point < 0xe1000) return false;
  return point >= 0x10000 && point <= 0xefffd && (point & 0xffff) <= 0xfffd;
}

/** Parse a template. Throws {@link TemplateError} on anything RFC 6570 forbids. */
export function parseTemplate(source: string): Template {
  const parts: (Literal | Expression)[] = [];
  let at = 0;
  while (at < source.length) {
    const open = source.indexOf("{", at);
    const text = source.slice(at, open < 0 ? source.length : open);
    const bad = notLiteral(text);
    if (bad !== null) {
      throw new TemplateError(
        bad === "}"
          ? `A "}" with no "{" before it: ${source}`
          : `Not allowed in the literal text of a template: ${
            JSON.stringify(bad)
          }`,
      );
    }
    if (text) parts.push({ kind: "literal", text });
    if (open < 0) break;
    const close = source.indexOf("}", open);
    if (close < 0) throw new TemplateError(`A "{" is never closed: ${source}`);
    parts.push(parseExpression(source.slice(open + 1, close)));
    at = close + 1;
  }
  return { source, parts };
}

function parseExpression(body: string): Expression {
  if (body === "") throw new TemplateError(`An empty expression: {}`);
  let operator: Operator = "";
  let list = body;
  if ("+#./;?&".includes(body[0])) {
    operator = body[0] as Operator;
    list = body.slice(1);
  } else if ("=,!@|".includes(body[0])) {
    throw new TemplateError(
      `The operator "${body[0]}" in {${body}} is reserved by RFC 6570`,
    );
  }
  const names = list.split(",").map((spec) => {
    if (/[:*]/.test(spec)) {
      throw new TemplateError(
        `{${body}} uses a Level 4 modifier (":n" or "*"), which this profile leaves out`,
      );
    }
    if (!VARNAME.test(spec)) {
      throw new TemplateError(
        `Not a variable name: ${JSON.stringify(spec)} in {${body}}`,
      );
    }
    return spec;
  });
  return { kind: "expression", operator, names };
}

// ── expansion (RFC 6570 §3.2, Levels 1 to 3) ────────────────────────

interface OperatorRule {
  first: string;
  separator: string;
  named: boolean;
  ifEmpty: string;
  reserved: boolean;
}

// The table of RFC 6570 Appendix A.
const RULES: Record<Operator, OperatorRule> = {
  "": { first: "", separator: ",", named: false, ifEmpty: "", reserved: false },
  "+": { first: "", separator: ",", named: false, ifEmpty: "", reserved: true },
  "#": {
    first: "#",
    separator: ",",
    named: false,
    ifEmpty: "",
    reserved: true,
  },
  ".": {
    first: ".",
    separator: ".",
    named: false,
    ifEmpty: "",
    reserved: false,
  },
  "/": {
    first: "/",
    separator: "/",
    named: false,
    ifEmpty: "",
    reserved: false,
  },
  ";": {
    first: ";",
    separator: ";",
    named: true,
    ifEmpty: "",
    reserved: false,
  },
  "?": {
    first: "?",
    separator: "&",
    named: true,
    ifEmpty: "=",
    reserved: false,
  },
  "&": {
    first: "&",
    separator: "&",
    named: true,
    ifEmpty: "=",
    reserved: false,
  },
};

function valueOf(params: Params, name: string): string | undefined {
  // Own properties only: a variable may be called "constructor".
  const value = Object.hasOwn(params, name) ? params[name] : undefined;
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  throw new TemplateError(
    `The value of "${name}" is a list or a map; those need RFC 6570 Level 4, which this profile leaves out`,
  );
}

function percentEncode(text: string): string {
  try {
    return encodeURIComponent(text);
  } catch {
    throw new TemplateError("A value holds text that cannot be encoded");
  }
}

/** Keep only RFC 3986 unreserved characters; percent-encode the rest. */
function encodeUnreserved(value: string): string {
  return percentEncode(value).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

/** Keep unreserved, reserved and already percent-encoded text; encode the rest. */
function encodeReserved(value: string): string {
  let out = "";
  for (let i = 0; i < value.length;) {
    if (/^%[0-9A-Fa-f]{2}/.test(value.slice(i, i + 3))) {
      out += value.slice(i, i + 3);
      i += 3;
      continue;
    }
    const ch = String.fromCodePoint(value.codePointAt(i)!);
    out += /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=]$/.test(ch)
      ? ch
      : percentEncode(ch);
    i += ch.length;
  }
  return out;
}

function expandExpression(expression: Expression, params: Params): string {
  const rule = RULES[expression.operator];
  let out = "";
  let first = true;
  for (const name of expression.names) {
    const value = valueOf(params, name);
    if (value === undefined) continue;
    out += first ? rule.first : rule.separator;
    first = false;
    const encoded = rule.reserved
      ? encodeReserved(value)
      : encodeUnreserved(value);
    if (!rule.named) out += encoded;
    else out += name + (value === "" ? rule.ifEmpty : "=" + encoded);
  }
  return out;
}

/**
 * Expand a template exactly as RFC 6570 says: every expression is replaced,
 * and a variable with no value contributes nothing.
 */
export function expand(template: string | Template, params: Params): string {
  const parsed = typeof template === "string"
    ? parseTemplate(template)
    : template;
  return parsed.parts.map((part) =>
    part.kind === "literal"
      ? encodeReserved(part.text)
      : expandExpression(part, params)
  ).join("");
}

// ── from a template and its params to a plan ────────────────────────

/** A variable left without a value: the part of the URI the query ranges over. */
export interface Hole {
  kind: "hole";
  name: string;
  /** false for `{var}`: no `/` inside. true for `{+var}`: anything. */
  many: boolean;
}

/** What a storing node needs to answer a template with holes. */
export interface TemplatePlan {
  /** The template the plan was made from. */
  template: string;
  /** Literal text before the first hole; the whole URI when there is none. */
  prefix: string;
  /**
   * The smallest string greater than every string that starts with
   * `prefix`, so the URIs under the prefix are exactly `prefix <= uri < upper`.
   * Ordered by code point, which is the byte order of UTF-8. `null` when
   * the prefix is empty or has no successor.
   */
  upper: string | null;
  /** What follows the prefix, in order. Empty for a single URI. */
  tail: (Literal | Hole)[];
  /** Names of the holes, in order. */
  names: string[];
  /**
   * Source of an anchored regular expression that matches exactly the
   * URIs the plan names, with one capture group per hole. Use it with the
   * "dot matches newline" flag (`s` in JavaScript).
   */
  regex: string;
  /** Everything from the first literal `?` on, untouched: `?fn=ls&limit=10`. */
  query: string;
}

const escapeRegex = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The smallest string that sorts after every string starting with
 * `prefix`, in code point order. `null` if there is none.
 */
export function upperBound(prefix: string): string | null {
  const points = Array.from(prefix);
  while (points.length > 0) {
    const last = points.pop()!.codePointAt(0)!;
    if (last < 0x10ffff) {
      // The surrogate range is not text; step over it.
      const next = last === 0xd7ff ? 0xe000 : last + 1;
      return points.join("") + String.fromCodePoint(next);
    }
  }
  return null;
}

/**
 * Bind the values that are given and plan the query over the rest.
 *
 * A variable in `{var}` or `{+var}` that has no value becomes a hole.
 * Everything else is expanded as RFC 6570 says. Throws
 * {@link TemplateError} when two holes share a path segment or two
 * `{+var}` holes are left (what each held could not be told apart), when
 * one name is left out twice, or when a hole falls after the `?` of the
 * query string.
 */
export function plan(
  template: string | Template,
  params: Params = {},
): TemplatePlan {
  const parsed = typeof template === "string"
    ? parseTemplate(template)
    : template;

  // 1. Expand what has a value; keep holes for what does not.
  const bound: (Literal | Hole)[] = [];
  const push = (text: string) => {
    if (text === "") return;
    const last = bound[bound.length - 1];
    if (last?.kind === "literal") last.text += text;
    else bound.push({ kind: "literal", text });
  };
  for (const part of parsed.parts) {
    if (part.kind === "literal") {
      // As in `expand`: literal text a URI cannot hold is percent-encoded,
      // so a literal "ü" and a value "ü" name the same URI.
      push(encodeReserved(part.text));
      continue;
    }
    const canBeHole = (part.operator === "" || part.operator === "+") &&
      part.names.length === 1;
    if (canBeHole && valueOf(params, part.names[0]) === undefined) {
      const name = part.names[0];
      if (bound.some((b) => b.kind === "literal" && b.text.includes("?"))) {
        throw new TemplateError(
          `{${name}} is in the query string and has no value. Only the path can be ranged over`,
        );
      }
      // One hole may span segments, not two: with `{+x}/{+y}` the "/" that
      // parts them could be any "/" in the URI.
      const other = part.operator === "+" &&
        bound.find((b): b is Hole => b.kind === "hole" && b.many);
      if (other) {
        throw new TemplateError(
          `{+${other.name}} and {+${name}} are both left out, so what each held cannot be told apart. Only one variable can span path segments`,
        );
      }
      // Two holes with no "/" between them cannot be told apart: text an
      // expanded value may hold ("." or "-" or a digit) could belong to
      // either. So a path segment holds at most one.
      const previous = bound[bound.length - 1];
      const before = bound[bound.length - 2];
      const neighbour = previous?.kind === "hole"
        ? previous
        : previous?.kind === "literal" && !previous.text.includes("/") &&
            before?.kind === "hole"
        ? before
        : undefined;
      if (neighbour) {
        throw new TemplateError(
          `{${neighbour.name}} and {${name}} share a path segment, so what each held cannot be told apart. Give one of them a value`,
        );
      }
      if (bound.some((b) => b.kind === "hole" && b.name === name)) {
        throw new TemplateError(
          `{${name}} is left out twice, and no single value can fill both places`,
        );
      }
      bound.push({
        kind: "hole",
        name: part.names[0],
        many: part.operator === "+",
      });
    } else push(expandExpression(part, params));
  }

  // 2. Split off the query string. Directives are never ranged over.
  let query = "";
  const path: (Literal | Hole)[] = [];
  for (let i = 0; i < bound.length; i++) {
    const part = bound[i];
    const mark = part.kind === "literal" ? part.text.indexOf("?") : -1;
    if (mark < 0) {
      path.push(part);
      continue;
    }
    const rest = [
      { kind: "literal" as const, text: (part as Literal).text.slice(mark) },
      ...bound.slice(i + 1),
    ];
    const hole = rest.find((p) => p.kind === "hole") as Hole | undefined;
    if (hole) {
      throw new TemplateError(
        `{${hole.name}} is in the query string and has no value. Only the path can be ranged over`,
      );
    }
    query = rest.map((p) => (p as Literal).text).join("");
    const before = (part as Literal).text.slice(0, mark);
    if (before) path.push({ kind: "literal", text: before });
    break;
  }

  // 3. The plan.
  const head = path[0];
  const prefix = head?.kind === "literal" ? head.text : "";
  const tail = head?.kind === "literal" ? path.slice(1) : path;
  const regex = "^" + escapeRegex(prefix) +
    tail.map((part) =>
      part.kind === "literal"
        ? escapeRegex(part.text)
        : part.many
        ? "(.+)"
        : "([^/]+)"
    ).join("") + "$";
  return {
    template: parsed.source,
    prefix,
    upper: upperBound(prefix),
    tail,
    names: tail.filter((p): p is Hole => p.kind === "hole").map((p) => p.name),
    regex,
    query,
  };
}

/**
 * A function that tells whether a URI is one the plan names, and if so
 * what each hole held. A `{var}` value comes back percent-decoded, so it
 * equals what `expand` was given, for any value that is not empty. (An
 * empty value expands to an empty segment, and a hole never matches
 * nothing.) A `{+var}` value comes back as written.
 */
export function matcher(
  p: TemplatePlan,
): (uri: string) => Record<string, string> | null {
  const regex = new RegExp(p.regex, "s");
  const holes = p.tail.filter((part): part is Hole => part.kind === "hole");
  return (uri) => {
    const found = regex.exec(uri);
    if (!found) return null;
    const values: Record<string, string> = {};
    holes.forEach((hole, i) => {
      const raw = found[i + 1];
      if (hole.many) values[hole.name] = raw;
      else {
        try {
          values[hole.name] = decodeURIComponent(raw);
        } catch {
          values[hole.name] = raw;
        }
      }
    });
    return values;
  };
}

/**
 * True when `prefix` spells out what a locator is routed by: `scheme://host/`
 * for a URI with a scheme, the first segment and its `/` for one without
 * (`orgs/…`). A template whose first hole falls before that could name
 * anything a rig serves.
 */
export function spellsOutRoute(prefix: string): boolean {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*\//.test(prefix)) return true;
  // No scheme: a first segment, then "/". A prefix that starts like a
  // scheme ("x:") with no "//" is not taken for a path.
  return !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(prefix) &&
    /^[^/]+\//.test(prefix);
}

// ── onto the grammar the stores in this package already serve ───────

/**
 * The same query in the glob grammar every store here already answers
 * (`src/url.ts`), as a locator ready for `read`. That grammar is looser
 * than a template, so the answer is a superset; filter it with
 * {@link matcher} to make it exact.
 *
 *   - one `{var}` hole and no `/` after the prefix: `*` with `fn=ls`;
 *   - anything else: every hole becomes `**` with `fn=find`. The glob
 *     grammar has no exact form for "one segment here, one segment
 *     there" (`ls` is shallow, `find` wants `**`), which is one of the
 *     things a template adds.
 *
 * The listing is asked for as URIs only. A plan that carries its own query
 * string is refused: this lowering chooses the function itself.
 */
export function toGlobLocator(p: TemplatePlan): string {
  if (p.query) {
    throw new TemplateError(
      "Lowering onto the glob grammar chooses ?fn= itself; plan the template without a query string",
    );
  }
  const literals = p.tail.filter((t): t is Literal => t.kind === "literal");
  if ((p.prefix + literals.map((t) => t.text).join("")).includes("*")) {
    throw new TemplateError(
      'The glob grammar reads "*" as a wildcard, so a template with a literal "*" cannot be lowered onto it',
    );
  }
  // One URI. The glob grammar lists a bare URI that ends in "/", so say
  // plainly that this one is to be read.
  if (p.tail.length === 0) {
    return p.prefix.endsWith("/") ? `${p.prefix}?fn=read` : p.prefix;
  }
  // The stores, and every rig in front of them, route a locator by its
  // scheme and host. A hole there leaves nothing to route by.
  if (!spellsOutRoute(p.prefix)) {
    throw new TemplateError(
      "The glob grammar routes by scheme and host (or, with no scheme, by the first segment), so a template must spell that out before its first variable",
    );
  }
  const holes = p.tail.filter((t): t is Hole => t.kind === "hole");
  const shallow = holes.length === 1 && !holes[0].many &&
    !literals.some((t) => t.text.includes("/"));
  const path = p.prefix +
    p.tail.map((t) => t.kind === "literal" ? t.text : shallow ? "*" : "**")
      .join("");
  return `${path}?fn=${shallow ? "ls" : "find"}&format=uris`;
}
