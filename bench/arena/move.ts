/**
 * Which b3nd-move the arena speaks: `released` is JSR 0.21, whose HTTP
 * binding carries a listing's rows as JSON; `nested` is the unreleased
 * branch `fix/nested-bytes-all-transports`, copied from its local
 * worktree by `deno task nested` into `.cache/` (not committed), whose
 * client asks for rows as nested frames
 * (`Accept: …; outputs-frame=2`); `nested-large` is the branch
 * `fix/nested-bytes-large-lists` (`deno task nested-large`), on which a
 * listing of any length nests (on `nested`, an unpaged find past 1,000
 * rows still crossed as JSON). Chosen by `--move=` (or `ARENA_MOVE` in a
 * worker), the same for every node and client of a run.
 */

const asked = Deno.args.find((a) => a.startsWith("--move="))?.slice(7) ??
  Deno.env.get("ARENA_MOVE") ?? "released";
if (asked !== "released" && asked !== "nested" && asked !== "nested-large") {
  throw new Error(`--move= is released, nested or nested-large, not ${asked}`);
}
export const MOVE: "released" | "nested" | "nested-large" = asked;

// The copies have no deno.json on purpose: a local folder whose deno.json
// names @bandeira-tech/b3nd-move@0.21.0 is taken by Deno for the JSR
// package itself, and "released" would then load the branch too.

const [service, client, codecs, errors] = MOVE === "nested"
  ? await Promise.all([
    import("b3nd-move-nested/http/service.ts"),
    import("b3nd-move-nested/http/client.ts"),
    import("b3nd-move-nested/codecs/http/mod.ts"),
    import("b3nd-move-nested/router/errors.ts"),
  ])
  : MOVE === "nested-large"
  ? await Promise.all([
    import("b3nd-move-nested-large/http/service.ts"),
    import("b3nd-move-nested-large/http/client.ts"),
    import("b3nd-move-nested-large/codecs/http/mod.ts"),
    import("b3nd-move-nested-large/router/errors.ts"),
  ])
  : await Promise.all([
    import("@bandeira-tech/b3nd-move/http/service"),
    import("@bandeira-tech/b3nd-move/http/client"),
    import("@bandeira-tech/b3nd-move/codecs/http"),
    import("@bandeira-tech/b3nd-move/router/errors"),
  ]);

export const httpApi = service.httpApi;
export const HttpClient = client.HttpClient;
export const httpOutputsFrame = codecs.httpOutputsFrame;
export const HttpError = errors.HttpError;
