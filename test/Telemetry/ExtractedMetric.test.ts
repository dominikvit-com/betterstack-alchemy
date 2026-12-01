import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as BetterStack from "../../src/index.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });

// Each test holds a source (plan quota): live, one at a time.
const options = {
  tags: ["provider:betterstack:telemetry", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
  exclusive: mode === "live" ? "betterstack-telemetry-source" : false,
};
const offlineOptions = { tags: ["provider:betterstack:telemetry", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.telemetry);
const offline = test.provider.skipIf(mode !== "offline");

/** The rule as its source lists it (there is no get), or `undefined`. */
const findMetric = (sourceId: string, id: string) =>
  sdk(
    Telemetry.listExtractedMetric.items({ sourceId }).pipe(
      Stream.filter((m) => m.id === id),
      Stream.runHead,
    ),
  ).pipe(
    Effect.map((head) => (head._tag === "Some" ? head.value : undefined)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

const duration = "JSONExtract(raw, 'message_json', 'duration_ms', 'Nullable(Float64)')";

/** A source and the metrics of the JSDoc example on it (or on a second source). */
const withMetrics = (
  tag: string,
  metric: Omit<BetterStack.Telemetry.ExtractedMetricProps, "sourceId">,
  on: "first" | "second" = "first",
) =>
  Effect.gen(function* () {
    const app = yield* BetterStack.Telemetry.Source("app", {
      name: name(`source-for-metrics-${tag}`),
      platform: "http",
    });
    // The second source is created in the deploy that moves the metric to it.
    const other =
      on === "second"
        ? yield* BetterStack.Telemetry.Source("other", {
            name: name(`source-for-metrics-${tag}-other`),
            platform: "http",
          })
        : app;
    const durationMetric = yield* BetterStack.Telemetry.ExtractedMetric("duration", {
      sourceId: (on === "second" ? other : app).id,
      ...metric,
    });
    const label = yield* BetterStack.Telemetry.ExtractedMetric("log-type", {
      sourceId: app.id,
      name: "log_type",
      sqlExpression: "JSONExtract(raw, 'message_json', 'log_type', 'Nullable(String)')",
    });
    return { duration: durationMetric, label };
  });

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = {
        name: "duration_ms",
        sqlExpression: duration,
        aggregations: ["avg", "max", "min"],
      };

      // Create
      const { duration: created, label } = yield* stack.deploy(withMetrics("main", props));
      expect(created.id).toEqual(expect.any(String));
      expect(created.sourceId).toEqual(expect.any(String));
      expect(created.aggregations).toEqual(["avg", "max", "min"]);
      expect((yield* findMetric(created.sourceId, created.id))?.sqlExpression).toEqual(duration);
      expect((yield* findMetric(label.sourceId, label.id))?.name).toEqual("log_type");

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(withMetrics("main", props));
      expect(writes()).toEqual(before);

      // Update in place
      const { duration: updated } = yield* stack.deploy(
        withMetrics("main", { ...props, aggregations: ["avg", "max"] }),
      );
      expect(updated.id).toEqual(created.id);
      expect((yield* findMetric(created.sourceId, created.id))?.aggregations).toEqual([
        "avg",
        "max",
      ]);

      // list (every source's rules) and lookup
      const provider = yield* Provider.findProvider(BetterStack.Telemetry.ExtractedMetric);
      const listed = yield* provider.list();
      expect(listed.find((m) => m.id === created.id)?.sourceId).toEqual(created.sourceId);
      const found = yield* provider.lookup!({ sourceId: created.sourceId, id: created.id });
      expect(found?.aggregations).toEqual(["avg", "max"]);

      // Delete
      yield* stack.destroy();
      expect(yield* findMetric(created.sourceId, created.id)).toBeUndefined();
    }),
  options,
);

run(
  "a rule deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { name: "duration_ms", sqlExpression: duration, aggregations: ["avg"] };
      const { duration: first } = yield* stack.deploy(withMetrics("oob", props));
      yield* sdk(Telemetry.deleteExtractedMetric({ sourceId: first.sourceId, id: first.id }));
      const { duration: again } = yield* stack.deploy(
        withMetrics("oob", { ...props, aggregations: ["avg", "sum"] }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* findMetric(again.sourceId, again.id))?.aggregations).toEqual(["avg", "sum"]);
      yield* stack.destroy();
    }),
  options,
);

run(
  "an unknown aggregation type fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          withMetrics("bad", { name: "duration_ms", sqlExpression: duration, type: "not_a_type" }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "moving a rule to another source replaces it; buildType is compared against the previous deploy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = {
        name: "duration_ms",
        sqlExpression: duration,
        buildType: "historical_logs",
      } as const;
      const { duration: first } = yield* stack.deploy(withMetrics("move", props));
      const before = writes();
      yield* stack.deploy(withMetrics("move", props));
      expect(writes()).toEqual(before);
      const { duration: moved } = yield* stack.deploy(withMetrics("move", props, "second"));
      expect(moved.sourceId).not.toEqual(first.sourceId);
      expect(moved.id).not.toEqual(first.id);
      expect(yield* findMetric(first.sourceId, first.id)).toBeUndefined();
      yield* stack.destroy();
    }),
  offlineOptions,
);
