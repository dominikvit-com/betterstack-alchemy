import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, forFile, mock, mode, name, providers, sdk } from "../support/index.ts";

/** Offline: poll every few milliseconds, give up after 2 seconds (the timeout cases rely on it). */
const waits =
  mode === "offline"
    ? Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } })
    : Layer.empty;

const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });
const rejected = (() => {
  // `failNext` is per mock account, and tests in one file run concurrently: its own account.
  const bound = forFile(`${import.meta.path}.rejected`);
  return {
    ...bound,
    test: Test.make({ providers: bound.providers().pipe(Layer.provide(waits)) }).test,
  };
})();

// A schedule needs a ClickHouse instance, which bills: live runs need BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(!enabled.cloudBillable);
const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 3_600_000 : 60_000,
};

const team = mode === "offline" ? { teamId: "t1" } : {};

/** The schedule, or `undefined` once it is gone. */
const getSchedule = (clickhouseId: string, id: string) =>
  sdk(Cloud.getClickhouseScheduledSnapshot({ clickhouseId, id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Writes addressed to one schedule (offline). */
const writes = (id: string) =>
  mode === "offline"
    ? mock
        .requests()
        .filter((r) => r.method !== "GET" && r.path.endsWith(`/scheduled-snapshots/${id}`)).length
    : 0;

/**
 * An instance (and optionally a second one) with one schedule on the one `on`
 * names. The second one is created in the deploy that moves the schedule to it:
 * its id is unresolved when the schedule is planned, and the schedule is replaced.
 */
const scheduleStack = (
  suffix: string,
  props: Omit<BetterStack.Cloud.ClickHouseScheduledSnapshotProps, "clickhouseId">,
  options: { readonly second?: boolean; readonly on?: "first" | "second" } = {},
) =>
  Effect.gen(function* () {
    const first = yield* BetterStack.Cloud.ClickHouse("Ch", {
      ...team,
      name: name(`clickhouse-schedule-${suffix}`),
      type: "CH1",
    });
    const second = options.second
      ? yield* BetterStack.Cloud.ClickHouse("Ch2", {
          ...team,
          name: name(`clickhouse-schedule-${suffix}-2`),
          type: "CH1",
        })
      : undefined;
    const clickhouse = options.on === "second" && second !== undefined ? second : first;
    const schedule = yield* BetterStack.Cloud.ClickHouseScheduledSnapshot("Daily", {
      clickhouseId: clickhouse.id,
      ...props,
    });
    return { clickhouse, schedule };
  });

run(
  "create, no-op, update, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create
      const { clickhouse, schedule } = yield* stack.deploy(
        scheduleStack("main", { frequency: "daily" }),
      );
      expect(schedule.id).toEqual(expect.any(String));
      expect(schedule.clickhouseId).toEqual(clickhouse.id);
      expect(schedule.frequency).toEqual("daily");
      expect((yield* getSchedule(clickhouse.id, schedule.id))?.frequency).toEqual("daily");

      // No-op redeploy: no write reaches the API
      const before = writes(schedule.id);
      yield* stack.deploy(scheduleStack("main", { frequency: "daily" }));
      expect(writes(schedule.id)).toEqual(before);

      // Update in place
      const updated = yield* stack.deploy(scheduleStack("main", { frequency: "hourly" }));
      expect(updated.schedule.id).toEqual(schedule.id);
      expect((yield* getSchedule(clickhouse.id, schedule.id))?.frequency).toEqual("hourly");

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.ClickHouseScheduledSnapshot);
      expect((yield* provider.list()).map((s) => s.id)).toContain(schedule.id);
      const found = yield* provider.lookup!({ clickhouseId: clickhouse.id, id: schedule.id });
      expect(found?.frequency).toEqual("hourly");

      // Replace: moved to another instance (the parent is create-only)
      const moved = yield* stack.deploy(
        scheduleStack("main", { frequency: "hourly" }, { second: true, on: "second" }),
      );
      // (Ids are only unique per instance in the mock, so compare the address.)
      expect(moved.schedule.clickhouseId).not.toEqual(clickhouse.id);
      expect(yield* getSchedule(clickhouse.id, schedule.id)).toBeUndefined();

      // Delete
      yield* stack.destroy();
      expect(yield* getSchedule(moved.clickhouse.id, moved.schedule.id)).toBeUndefined();
    }),
  options,
);

run(
  "a schedule deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(scheduleStack("oob", { frequency: "weekly" }));
      yield* sdk(
        Cloud.deleteClickhouseScheduledSnapshot({
          clickhouseId: first.clickhouse.id,
          id: first.schedule.id,
        }),
      );
      const again = yield* stack.deploy(scheduleStack("oob", { frequency: "monthly" }));
      expect(again.schedule.id).not.toEqual(first.schedule.id);
      expect((yield* getSchedule(again.clickhouse.id, again.schedule.id))?.frequency).toEqual(
        "monthly",
      );
      yield* stack.destroy();
      expect(yield* getSchedule(again.clickhouse.id, again.schedule.id)).toBeUndefined();
    }),
  options,
);

run(
  "a schedule is gone with its instance",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { clickhouse, schedule } = yield* stack.deploy(
        scheduleStack("parent", { frequency: "daily" }),
      );
      yield* sdk(Cloud.deleteClickhouse({ id: clickhouse.id }));
      expect(yield* getSchedule(clickhouse.id, schedule.id)).toBeUndefined();
      yield* stack.destroy();
    }),
  options,
);

rejected.test.provider.skipIf(!enabled.cloudBillable)(
  "an unknown frequency is refused with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The mock validates the enum itself.
      const error = yield* Effect.flip(
        stack.deploy(scheduleStack("rejected", { frequency: "every-minute" })),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "the documentation examples plan",
  (stack) =>
    Effect.gen(function* () {
      const plan = yield* stack.plan(
        Effect.gen(function* () {
          const analytics = yield* BetterStack.Cloud.ClickHouse("analytics", { type: "CH1" });
          yield* BetterStack.Cloud.ClickHouseScheduledSnapshot("daily", {
            clickhouseId: analytics.id,
            frequency: "daily",
          });
        }),
      );
      expect(Object.keys(plan.resources).sort()).toEqual(["analytics", "daily"]);
      // The JSDoc lookup example, type-checked only: a lookup resolves during a deploy
      // (see the list and lookup cases above), and this id doesn't exist.
      void BetterStack.Cloud.ClickHouseScheduledSnapshot.lookup({
        clickhouseId: "42",
        id: "7",
      });
    }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 },
);
