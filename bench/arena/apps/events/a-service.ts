/**
 * Architecture A: the events backend. It takes events as fields and keeps
 * them in columns; statuses and links live in tables of its own and are
 * never searched.
 */
import { serveApp } from "../../a/kit.ts";

await serveApp({
  app: "events",
  columns: ["person", "date", "start", "answers"],
  toColumns: (f) => [
    String(f.person),
    String(f.date),
    String(f.start),
    (f.answers as string[]).join(" "),
  ],
  extraTables: [
    "CREATE TABLE statuses (place TEXT, id TEXT, state TEXT, PRIMARY KEY (place, id))",
    "CREATE TABLE links (place TEXT, id TEXT, link TEXT, data TEXT, PRIMARY KEY (place, id, link))",
  ],
  putExtra: (db, place, id, body) => {
    for (const s of body.siblings ?? []) {
      if (s.suffix === ".status") {
        db.prepare("INSERT OR REPLACE INTO statuses VALUES (?, ?, ?)")
          .run(place, id, JSON.parse(s.json).state);
      } else {
        db.prepare("INSERT OR REPLACE INTO links VALUES (?, ?, ?, ?)")
          .run(place, id, s.suffix.slice("/links/".length), s.json);
      }
    }
  },
  deleteExtra: (db, place, id) => {
    db.prepare("DELETE FROM statuses WHERE place = ? AND id = ?").run(
      place,
      id,
    );
    db.prepare("DELETE FROM links WHERE place = ? AND id = ?").run(place, id);
  },
});
