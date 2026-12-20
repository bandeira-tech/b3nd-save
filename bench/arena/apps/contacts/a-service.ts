/** Architecture A: the contacts backend, its own service and database. */
import { serveApp } from "../../a/kit.ts";

await serveApp({
  app: "contacts",
  columns: ["name", "phone", "email"],
  toColumns: (f) => [String(f.name), String(f.phone), String(f.email)],
});
