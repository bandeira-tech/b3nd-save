/**
 * The apps in the arena. Each ships its model (shared by both
 * architectures: how it makes and encodes a record), an A backend
 * (`a-service.ts`) and a B declaration (`declaration.json`).
 */
import type { IndexDeclaration } from "../../../src/search/declaration.ts";
import type { AppModel } from "./model.ts";
import { notes } from "./notes/model.ts";
import { events } from "./events/model.ts";
import { contacts } from "./contacts/model.ts";
import { tasks } from "./tasks/model.ts";
import { bookmarks } from "./bookmarks/model.ts";

export interface AppEntry {
  model: AppModel;
  /** Path of the A backend, from this directory. */
  aService: string;
  declaration: IndexDeclaration;
}

const declared = async (app: string): Promise<IndexDeclaration> =>
  JSON.parse(
    await Deno.readTextFile(
      new URL(`./${app}/declaration.json`, import.meta.url),
    ),
  );

const entry = async (model: AppModel): Promise<AppEntry> => ({
  model,
  aService: new URL(`./${model.name}/a-service.ts`, import.meta.url).pathname,
  declaration: await declared(model.name),
});

/** Running from the start. */
export const APPS: AppEntry[] = await Promise.all(
  [notes, events, contacts, tasks].map(entry),
);

/** Added mid-run, to both architectures. */
export const LATE_APPS: AppEntry[] = await Promise.all([bookmarks].map(entry));
