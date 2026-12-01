/**
 * The mock account a test file uses is bound when the file is registered and
 * rides in the test's context: `sdk()` and `mock.*` find it from anywhere in a
 * test body (deep async stacks, forked fibers, callbacks the runtime calls,
 * methods passed by reference), without scanning the call stack.
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { forFile, mock, mode, providers, sdk } from "./index.ts";

const { test } = Test.make({ providers: providers() });
const options = { tags: ["unit", "provider:betterstack:support"], timeout: 60_000 };
const here = forFile(import.meta.path);

/** A long chain of async hops, so no test-file frame is left on the stack. */
const deep = (n: number): Effect.Effect<void> =>
  n === 0
    ? Effect.void
    : Effect.promise(() => new Promise<void>((r) => setTimeout(r, 0))).pipe(
        Effect.flatMap(() => deep(n - 1)),
      );

test.provider.skipIf(mode !== "offline")(
  "200 concurrent sdk() and mock.* calls from deep async stacks all reach this file's account",
  () =>
    Effect.gen(function* () {
      const mark = here.mock.mark();
      const results = yield* Effect.forEach(
        Array.from({ length: 200 }, (_, i) => i),
        (i) =>
          deep(i % 7).pipe(
            // `sdk` and `mock` called from a callback the runtime invokes, not from this frame.
            Effect.flatMap(() => sdk(Incidents.listMonitorGroup({}))),
            Effect.flatMap(() => Effect.sync(() => mock.requests({ since: mark }).length)),
          ),
        { concurrency: "unbounded" },
      );
      expect(results.length).toEqual(200);
      expect(here.mock.requests({ since: mark, operationId: "list_monitor_group" }).length).toEqual(
        200,
      );
      // A method passed by reference: no frame of this file on its stack at all.
      const marked = yield* Effect.sync(mock.mark);
      expect(marked >= mark + 200).toEqual(true);
      // A forked fiber inherits the account.
      const forked = yield* Effect.forkChild(
        deep(3).pipe(Effect.flatMap(() => sdk(Incidents.createMonitorGroup({ name: "forked" })))),
      );
      const group = yield* Fiber.join(forked);
      expect(here.mock.get("incidents", "monitor_group", group.id)?.attributes.name).toEqual(
        "forked",
      );
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "forFile() names the same account for POSIX, Windows and file:// paths",
  () =>
    Effect.sync(() => {
      const posix = forFile("/repo/test/Cloud/Example.test.ts");
      const windows = forFile("C:\\repo\\test\\Cloud\\Example.test.ts");
      const url = forFile("file:///C:/repo/test/Cloud/Example.test.ts");
      const { id } = posix.mock.seed("incidents", "monitor_group", { name: "shared" });
      expect(windows.mock.get("incidents", "monitor_group", id)?.attributes.name).toEqual("shared");
      expect(url.mock.get("incidents", "monitor_group", id)?.attributes.name).toEqual("shared");
      posix.mock.reset();
    }),
  options,
);
