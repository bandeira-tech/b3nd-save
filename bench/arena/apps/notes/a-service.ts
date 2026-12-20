/** Architecture A: the notes backend, its own service and database. */
import { serveApp } from "../../a/kit.ts";

await serveApp({
  app: "notes",
  columns: ["title", "body"],
  toColumns: (f) => [String(f.title), String(f.body)],
});
