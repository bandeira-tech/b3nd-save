/** Architecture A: the bookmarks backend, its own service and database. */
import { serveApp } from "../../a/kit.ts";

await serveApp({
  app: "bookmarks",
  columns: ["title", "url"],
  toColumns: (f) => [String(f.title), String(f.url)],
});
