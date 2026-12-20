import { type AppModel, fromJsonBytes, jsonBytes } from "../model.ts";

export const tasks: AppModel = {
  name: "tasks",
  text: ["title", "body", "due"],
  sizes: { tenant: 400, member: 30, team: 50 },
  make: (w) => ({
    title: `${w.topic()} ${w.topic()}`,
    body: w.sentence(3 + w.int(0, 6)),
    due: w.date(),
  }),
  edit: (w, was) => ({ ...was, due: w.date() }),
  encode: jsonBytes,
  decode: fromJsonBytes,
};
