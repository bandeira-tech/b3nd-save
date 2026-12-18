/**
 * One set of URIs and one set of queries, shared by every backend test in
 * this folder. Each backend must select, for each query, exactly the URIs
 * the plan's own regular expression selects from the same set.
 */

import { matcher, type Params, plan, type TemplatePlan } from "./template.ts";

const P = "mutable://app/users";
export const NOTES = `${P}/{user}/notes/{id}`;

/** URIs chosen to trip a translation: case, depth, siblings, metacharacters. */
export const CORPUS: string[] = [
  `${P}/alice/notes/1`,
  `${P}/alice/notes/2`,
  `${P}/alice/notes/2/draft`,
  `${P}/alice/notes/10`,
  `${P}/alice/notes/a%20b`,
  `${P}/alice/notes/x.y`,
  `${P}/alice/notes/x_y`,
  `${P}/alice/notes/xzy`,
  `${P}/alice/notes/x%y`,
  `${P}/alice/notes/[1]`,
  `${P}/alice/notes/st*r`,
  `${P}/alice/notes/`,
  `${P}/alice/profile`,
  `${P}/alice/files/a/b.txt`,
  `${P}/alice/logs/2026-12-17.json`,
  `${P}/alice/logs/2026-12-18.json`,
  `${P}/alice/logs/2026/12.json`,
  `${P}/alice2/notes/1`,
  `${P}/Alice/notes/1`,
  `${P}/ALICE/notes/1`,
  `${P}/bob/notes/1`,
  `${P}/bob/notes/2`,
  `${P}/carol//notes/1`,
  `${P}/%C3%BClrich/notes/1`,
  `${P}/ülrich/notes/1`,
  `${P}/😀/notes/1`,
  `${P}/`,
  `mutable://app/users`,
  `mutable://app/usersX/alice/notes/1`,
  `mutable://app/other/alice/notes/1`,
  `immutable://app/users/alice/notes/1`,
];

/** Template and values. Between them they cover every branch of a translation. */
export const CASES: [string, Params][] = [
  [NOTES, { user: "alice" }], // one hole at the end
  [NOTES, {}], // two holes
  [NOTES, { id: "1" }], // a hole in the middle
  [NOTES, { user: "alice", id: "2" }], // no hole: one URI
  [NOTES, { user: "alice", id: "" }], // one URI that ends in "/"
  [NOTES, { user: "nobody" }], // matches nothing
  [NOTES, { user: "ülrich" }], // a value that needs encoding
  [`${P}/{user}/{+rest}`, { user: "alice" }], // everything under a prefix
  [`${P}/{user}/{+rest}`, {}], // one segment, then any depth
  [`${P}/{+rest}`, {}],
  [`${P}/alice/logs/{day}.json`, {}], // a hole inside a segment
  [`${P}/alice/notes/x{c}y`, {}],
  [`${P}/alice/notes/st*{r}`, {}], // a literal that is a metacharacter elsewhere
  [`${P}/alice/notes/[{n}]`, {}],
  [`{scheme}://app/users/alice/notes/1`, {}], // nothing literal before the hole
  [`{+all}`, {}], // everything
];

/** The URIs of {@link CORPUS} a plan names, by its own regular expression. */
export function expected(p: TemplatePlan): string[] {
  const match = matcher(p);
  return CORPUS.filter((uri) => match(uri) !== null).sort();
}

export const label = ([template, params]: [string, Params]) =>
  `${template} ${JSON.stringify(params)}`;

export const planOf = ([template, params]: [string, Params]) =>
  plan(template, params);
