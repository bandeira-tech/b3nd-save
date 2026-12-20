import { type AppModel, fromJsonBytes, jsonBytes } from "../model.ts";

export const bookmarks: AppModel = {
  name: "bookmarks",
  text: ["title", "url"],
  sizes: { tenant: 400, member: 20, team: 40 },
  make: (w) => ({
    title: `${w.topic()} ${w.topic()}`,
    url: `https://example.com/${w.topic()}/${w.topic()}`,
  }),
  edit: (w, was) => ({ ...was, title: `${was.title} ${w.topic()}` }),
  encode: jsonBytes,
  decode: fromJsonBytes,
};
