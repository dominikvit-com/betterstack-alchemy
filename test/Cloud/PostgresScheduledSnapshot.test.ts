import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const waits =
  mode === "offline"
    ? Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } })
    : Layer.empty;
const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 3_600_000 : 60_000,
};
// The parent instance bills: live only behind BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(!enabled.cloudBillable);
const offline = test.provider.skipIf(mode !== "offline");

const team = mode === "offline" ? { teamId: "t1" } : {};

/** The schedule, or `undefined` once it (or its instance) is gone. */
const getSchedule = (postgresId: string, id: string) =>
  sdk(Cloud.getPostgresScheduledSnapshot({ postgresId, id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** An instance (logical id `parent`) with a snapshot schedule. */
const stackOf = (
  suffix: string,
  frequency: "hourly" | "daily" | "weekly" | "monthly",
  parent = "Db",
) =>
  Effect.gen(function* () {
    const db = yield* BetterStack.Cloud.Postgres(parent, {
      ...team,
      name: name(`pg-snap-${suffix}-${parent.toLowerCase()}`),
      type: "PG1",
    });
    const schedule = yield* BetterStack.Cloud.PostgresScheduledSnapshot("Schedule", {
      postgresId: db.id,
      frequency,
    });
    return { db, schedule };
  });

run(
  "create, no-op, update frequency in place, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { db, schedule } = yield* stack.deploy(stackOf("main", "daily"));
      expect(schedule.id).toEqual(expect.any(String));
      expect(schedule.postgresId).toEqual(db.id);
      expect(schedule.frequency).toEqual("daily");
      expect((yield* getSchedule(db.id, schedule.id))?.frequency).toEqual("daily");

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(stackOf("main", "daily"));
      expect(writes()).toEqual(before);

      // Update in place
      const updated = yield* stack.deploy(stackOf("main", "hourly"));
      expect(updated.schedule.id).toEqual(schedule.id);
      expect((yield* getSchedule(db.id, schedule.id))?.frequency).toEqual("hourly");

      // list (per instance) and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.PostgresScheduledSnapshot);
      expect((yield* provider.list()).map((item) => item.id)).toContain(schedule.id);
      expect((yield* provider.lookup!({ postgresId: db.id, id: schedule.id }))?.frequency).toEqual(
        "hourly",
      );

      // Delete
      yield* stack.destroy();
      expect(yield* getSchedule(db.id, schedule.id)).toBeUndefined();
    }),
  options,
);

offline(
  "moving the schedule to another instance replaces it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(stackOf("move", "weekly", "Db"));
      const second = yield* stack.deploy(stackOf("move", "weekly", "Other"));
      expect(second.db.id).not.toEqual(first.db.id);
      expect(second.schedule.id).not.toEqual(first.schedule.id);
      expect(second.schedule.postgresId).toEqual(second.db.id);
      expect(yield* getSchedule(first.db.id, first.schedule.id)).toBeUndefined();
      yield* stack.destroy();
    }),
  options,
);

run(
  "a schedule deleted out of band is created again on the next change",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { db, schedule } = yield* stack.deploy(stackOf("oob", "daily"));
      yield* sdk(Cloud.deletePostgresScheduledSnapshot({ postgresId: db.id, id: schedule.id }));
      const again = yield* stack.deploy(stackOf("oob", "weekly"));
      expect(again.schedule.id).not.toEqual(schedule.id);
      expect((yield* getSchedule(db.id, again.schedule.id))?.frequency).toEqual("weekly");
      yield* stack.destroy();
    }),
  options,
);

run(
  "deleting the instance removes its schedules",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { db, schedule } = yield* stack.deploy(stackOf("parent", "monthly"));
      yield* sdk(Cloud.deletePostgres({ id: db.id }));
      expect(yield* getSchedule(db.id, schedule.id)).toBeUndefined();
      const provider = yield* Provider.findProvider(BetterStack.Cloud.PostgresScheduledSnapshot);
      expect(yield* provider.lookup!({ postgresId: db.id, id: schedule.id })).toBeUndefined();
      expect((yield* provider.list()).map((item) => item.id)).not.toContain(schedule.id);
      // Destroy succeeds although both are already gone.
      yield* stack.destroy();
    }),
  options,
);

run(
  "an unknown frequency fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(stack.deploy(stackOf("bad", "yearly" as "daily")));
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);
