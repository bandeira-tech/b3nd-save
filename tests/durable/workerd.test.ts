/**
 * The harness that runs the Worker in `workerd` must fail, and say why,
 * when it is handed something it cannot drive or a runtime stops
 * answering. None of this needs `workerd`.
 */

/// <reference lib="deno.ns" />

import { assert, assertRejects } from "@std/assert";
import { boundedPost, checkBinary, startWorkerd } from "./workerd.ts";

Deno.test("workerd harness - a wrapper script is refused before anything is started, saying what to pass", async () => {
  const dir = await Deno.makeTempDir({ prefix: "b3nd-workerd-test-" });
  try {
    // What `node_modules/.bin/workerd` is: a script that starts the binary.
    const shim = `${dir}/workerd`;
    await Deno.writeTextFile(shim, "#!/usr/bin/env node\nrequire('x');\n");
    await Deno.chmod(shim, 0o755);
    const error = await assertRejects(
      () =>
        startWorkerd({
          workerd: shim,
          entry: "worker.ts",
          compatibilityDate: "2026-06-01",
          requestMs: 1_000,
        }),
      Error,
      "is a script",
    );
    assert(error.message.includes("B3ND_WORKERD must name the workerd binary"));
    assert(error.message.includes("node_modules/.bin/workerd"));
    await assertRejects(
      () => checkBinary(`${dir}/nothing-here`),
      Error,
      "cannot read",
    );
    // A binary is let through: this one is not workerd, only not a script.
    await checkBinary(Deno.execPath());
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("workerd harness - requestMs is required, with no default", async () => {
  await assertRejects(
    () =>
      startWorkerd(
        {
          workerd: Deno.execPath(),
          entry: "worker.ts",
          compatibilityDate: "2026-06-01",
        } as unknown as Parameters<typeof startWorkerd>[0],
      ),
    Error,
    "requestMs is required",
  );
});

Deno.test("workerd harness - a request that is never answered fails at its bound, saying what was waited for", async () => {
  // A socket that takes the connection and says nothing: what a runtime
  // that never comes up looks like to its first request.
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const held: Deno.Conn[] = [];
  const accepting = (async () => {
    for await (const conn of listener) held.push(conn);
  })().catch(() => {});
  try {
    const { port } = listener.addr as Deno.NetAddr;
    const began = performance.now();
    const error = await assertRejects(
      () =>
        boundedPost(
          `http://127.0.0.1:${port}/conformance/search`,
          { seed: 1 },
          300,
          () => "nothing yet",
        ),
      Error,
      "did not answer POST /conformance/search within 300 ms",
    );
    const took = performance.now() - began;
    assert(took >= 250 && took < 5_000, `failed after ${took} ms`);
    assert(error.message.includes("B3ND_WORKERD must name the workerd binary"));
    assert(error.message.includes("It last wrote: nothing yet"));
  } finally {
    for (const conn of held) {
      try {
        conn.close();
      } catch {
        // Already closed by the request's abort.
      }
    }
    listener.close();
    await accepting;
  }
});
