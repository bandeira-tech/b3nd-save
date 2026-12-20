/**
 * What every app in the arena is, as both architectures see it: a record
 * shape, how the app makes and edits one, and how the app encodes one as
 * the bytes it writes to a b3nd node. The custom backend of architecture A
 * stores the fields in columns of its own; architecture B stores the bytes.
 */

import type { Words } from "../fixture.ts";

export type Fields = Record<string, string | string[] | number>;

/** A leaf beside a record that is not text: a status, a link. */
export interface Sibling {
  /** Appended to the record's URI: `.status`, `/links/<to>`. */
  suffix: string;
  payload: Uint8Array;
}

export interface AppModel {
  /** The app's name, also its collection segment and its A route. */
  name: string;
  /** Fields a search reads, in A's columns and in B's declaration. */
  text: string[];
  /** Seed records per space: a tenant's own, a member's, a team's. */
  sizes: { tenant: number; member: number; team: number };
  make(w: Words, now: number): Fields;
  edit(w: Words, was: Fields, now: number): Fields;
  /** The bytes the app writes to a b3nd node for one record. */
  encode(fields: Fields): Uint8Array;
  /** Reads those bytes back (the app's own codec). */
  decode(bytes: Uint8Array): Fields;
  /** Leaves written beside a new record. */
  siblings?(w: Words, id: string): Sibling[];
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** The JSON codec most apps use. */
export const jsonBytes = (fields: Fields): Uint8Array =>
  enc.encode(JSON.stringify(fields));
export const fromJsonBytes = (bytes: Uint8Array): Fields =>
  JSON.parse(dec.decode(bytes));
