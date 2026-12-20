import { type AppModel, fromJsonBytes, jsonBytes } from "../model.ts";

export const notes: AppModel = {
  name: "notes",
  text: ["title", "body"],
  sizes: { tenant: 2000, member: 50, team: 120 },
  make: (w, now) => ({
    title: `${w.person()} ${w.topic()} ${w.topic()}`,
    body: w.sentence(6 + w.int(0, 19)),
    updatedAt: now,
  }),
  edit: (w, was, now) => ({
    ...was,
    body: `${was.body} ${w.sentence(w.int(1, 4))}`,
    updatedAt: now,
  }),
  encode: jsonBytes,
  decode: fromJsonBytes,
};
