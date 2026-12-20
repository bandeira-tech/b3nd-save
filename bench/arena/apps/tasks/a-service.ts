/** Architecture A: the tasks backend, its own service and database. */
import { serveApp } from "../../a/kit.ts";

await serveApp({
  app: "tasks",
  columns: ["title", "body", "due"],
  toColumns: (f) => [String(f.title), String(f.body), String(f.due)],
});
