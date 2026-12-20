/**
 * B0's omnibar runs in a worker of its own: parsing and matching its
 * unpaged finds takes the event loop for hundreds of milliseconds, which
 * would otherwise land in every other architecture's timings.
 */
import "./measure.ts";
import { APPS, LATE_APPS } from "../apps/registry.ts";
import type { Person } from "../world.ts";
import { b0Backend, type Mode } from "./omnibar.ts";

interface Ask {
  id: number;
  url: string;
  timeoutMs: number;
  person: Person;
  q: string;
  apps: string[];
  places: string[];
  mode: Mode;
}

const entries = [...APPS, ...LATE_APPS];
const scope = self as unknown as {
  onmessage: (ev: MessageEvent<Ask>) => void;
  postMessage: (message: unknown) => void;
};
scope.onmessage = async (ev: MessageEvent<Ask>) => {
  const a = ev.data;
  const backend = b0Backend(() => a.url, a.timeoutMs);
  const answer = await backend.search(
    a.person,
    a.q,
    entries.filter((e) => a.apps.includes(e.model.name)),
    a.places,
    a.mode,
  );
  for (const h of answer.hits) delete h.fields;
  scope.postMessage({ id: a.id, answer });
};
