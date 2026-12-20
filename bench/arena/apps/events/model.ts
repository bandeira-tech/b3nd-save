/**
 * Events are written in a byte schema of the app's own, not JSON:
 *
 *     "EV" 0x01 | u16 count | (u16 length, UTF-8 bytes) × count
 *
 * holding person, date, start, then the short answers. Beside each event
 * sit leaves that are not text: a dotted `{id}.status` and links.
 */

import type { AppModel, Fields } from "../model.ts";
import { jsonBytes } from "../model.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

export function encodeEvent(fields: Fields): Uint8Array {
  const strings = [
    String(fields.person),
    String(fields.date),
    String(fields.start),
    ...(fields.answers as string[]),
  ].map((s) => enc.encode(s));
  const size = 5 + strings.reduce((n, s) => n + 2 + s.length, 0);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([0x45, 0x56, 0x01]);
  view.setUint16(3, strings.length);
  let at = 5;
  for (const s of strings) {
    view.setUint16(at, s.length);
    out.set(s, at + 2);
    at += 2 + s.length;
  }
  return out;
}

export function decodeEvent(bytes: Uint8Array): Fields {
  if (bytes[0] !== 0x45 || bytes[1] !== 0x56 || bytes[2] !== 0x01) {
    throw new Error("not an event frame");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(3);
  const strings: string[] = [];
  let at = 5;
  for (let i = 0; i < count; i++) {
    const n = view.getUint16(at);
    strings.push(dec.decode(bytes.subarray(at + 2, at + 2 + n)));
    at += 2 + n;
  }
  const [person, date, start, ...answers] = strings;
  return { person, date, start, answers };
}

export const events: AppModel = {
  name: "events",
  text: ["person", "date", "start", "answers"],
  sizes: { tenant: 3000, member: 40, team: 80 },
  make: (w) => ({
    person: w.person(),
    date: w.date(),
    start: w.start(),
    answers: Array.from({ length: w.int(1, 3) }, () => w.topic()),
  }),
  edit: (w, was) => ({ ...was, date: w.date(), start: w.start() }),
  encode: encodeEvent,
  decode: decodeEvent,
  siblings: (w, _id) => {
    const out = [{
      suffix: ".status",
      payload: jsonBytes({ state: w.pick(["held", "done", "moved"]) }),
    }];
    if (w.rand() < 0.1) {
      out.push({
        suffix: `/links/l${w.int(0, 9999)}`,
        payload: jsonBytes({ to: `e${w.int(0, 99999)}` }),
      });
    }
    return out;
  },
};
