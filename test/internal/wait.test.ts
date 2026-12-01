/**
 * `waitFor` is bounded by elapsed time on the `Clock`, not by a number of
 * polls: a slow read uses the budget up instead of stretching it.
 */
import { expect, it } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { waitFor } from "../../src/internal/wait.ts";

const options = { tags: ["unit", "provider:betterstack:internal"], timeout: 30_000 };

it.effect(
  "a read slower than the interval times out at the budget, not after timeout/interval polls",
  () =>
    Effect.gen(function* () {
      let reads = 0;
      // Every read takes 1 s; polls every 100 ms; budget 3 s.
      const read = Effect.sleep("1 second").pipe(
        Effect.andThen(Effect.sync(() => ++reads)),
        Effect.as({ status: "provisioning" }),
      );
      const fiber = yield* Effect.forkChild(
        Effect.flip(
          waitFor(
            read,
            { until: () => false, timeout: "3 seconds", interval: "100 millis" },
            {
              resourceType: "Test",
              phase: "create",
            },
          ),
        ),
      );
      yield* TestClock.adjust("120 seconds");
      const error = yield* Fiber.join(fiber);
      expect(error._tag).toEqual("WaitTimeout");
      // About 3 s of reads (the last one at the deadline), never 30 polls of 1.1 s each.
      expect(reads).toBeLessThanOrEqual(4);
      expect(reads).toBeGreaterThanOrEqual(3);
    }),
  options,
);

it.effect(
  "a state that settles inside the budget is returned",
  () =>
    Effect.gen(function* () {
      let reads = 0;
      const read = Effect.sync(() => ++reads).pipe(
        Effect.map((n) => ({ status: n >= 3 ? "running" : "provisioning" })),
      );
      const fiber = yield* Effect.forkChild(
        waitFor(
          read,
          { until: (s) => s?.status === "running", timeout: "1 minute", interval: "5 seconds" },
          {
            resourceType: "Test",
            phase: "create",
          },
        ),
      );
      yield* TestClock.adjust("1 minute");
      expect((yield* Fiber.join(fiber))?.status).toEqual("running");
      expect(reads).toEqual(3);
    }),
  options,
);

it.effect(
  "one read slower than the whole budget still gets a second read",
  () =>
    Effect.gen(function* () {
      let reads = 0;
      const read = Effect.sync(() => ++reads).pipe(
        Effect.tap((n) => (n === 1 ? Effect.sleep("5 seconds") : Effect.void)),
        Effect.map((n) => ({ status: n >= 2 ? "running" : "provisioning" })),
      );
      const fiber = yield* Effect.forkChild(
        waitFor(
          read,
          { until: (s) => s?.status === "running", timeout: "3 seconds", interval: "100 millis" },
          { resourceType: "Test", phase: "create" },
        ),
      );
      yield* TestClock.adjust("10 seconds");
      expect((yield* Fiber.join(fiber))?.status).toEqual("running");
      expect(reads).toEqual(2);
    }),
  options,
);
