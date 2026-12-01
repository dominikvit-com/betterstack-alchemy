/**
 * Recovery after an interrupted create when the API's lists lag behind its
 * writes (mock knob `listLag`): the next deploy looks for the object it made
 * (by ownership marker, or by generated name) and must not create a second
 * one. One test per recovery path.
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import { isolated, mode } from "../support/index.ts";

const options = { tags: ["unit", "provider:betterstack:mock", "recovery"], timeout: 60_000 };
const waits = Layer.succeed(WaitBudgets, { "*": { timeout: "1 second", interval: "5 millis" } });

const marker = isolated("marker");
const markerTest = Test.make({
  providers: marker.providers().pipe(Layer.provide(waits)),
}).test;

markerTest.provider.skipIf(mode !== "offline")(
  "marker lookup after a create WaitTimeout, while the list still lags: no second instance",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      marker.mock.reset({ listLag: 3 });
      marker.mock.setPolls({ create_postgres: 1_000_000 });
      const program = BetterStack.Cloud.Postgres("Db", { teamId: "t1", type: "PG1" });
      const timedOut = yield* Effect.flip(stack.deploy(program));
      expect(timedOut._tag).toEqual("WaitTimeout");
      marker.mock.setPolls({ create_postgres: 1 });
      // The next deploy finds the first instance by its marker -- if the list shows it.
      yield* Effect.exit(stack.deploy(program));
      const instances = marker.mock.all("cloud", "postgres").filter((p) => !p.deleted);
      expect(instances.length).toEqual(1);
      yield* stack.destroy();
    }),
  options,
);

const named = isolated("named");
const namedTest = Test.make({
  providers: named.providers().pipe(Layer.provide(waits)),
}).test;

namedTest.provider.skipIf(mode !== "offline")(
  "name-based recovery after an interrupted create, while the list still lags: no duplicate",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      named.mock.reset({ listLag: 3 });
      // The group is created, then the update that follows the create fails.
      named.mock.failNext({ operationId: "update_monitor_group" }, { status: 422 });
      const program = BetterStack.Incidents.MonitorGroup("Group", { paused: true });
      yield* Effect.exit(stack.deploy(program));
      yield* Effect.exit(stack.deploy(program));
      const groups = named.mock.all("incidents", "monitor_group").filter((g) => !g.deleted);
      expect(groups.length).toEqual(1);
      yield* stack.destroy();
      expect(named.mock.all("incidents", "monitor_group").filter((g) => !g.deleted)).toEqual([]);
    }),
  options,
);
