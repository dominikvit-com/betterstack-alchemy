import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

/** Offline: poll every few milliseconds, give up after 2 seconds (the timeout cases rely on it). */
const waits =
  mode === "offline"
    ? Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } })
    : Layer.empty;

const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });

// A schedule needs a cluster, whose control plane is billable: live runs need
// BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(!enabled.cloudBillable);
const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 3_600_000 : 60_000,
};

const team = mode === "offline" ? { teamId: "t1" } : {};

/** The schedule, found in its cluster's list (there is no get), or `undefined` once gone. */
const getSchedule = (kubernetesClusterId: string, id: string) =>
  sdk(Cloud.listKubernetesScheduledSnapshot({ kubernetesClusterId })).pipe(
    Effect.map((list) => list.data?.find((s) => String(s.id) === id)),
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
 * A cluster (and optionally a second one) with one schedule on the one `on`
 * names. The second one is created in the deploy that moves the schedule to
 * it: its id is unresolved when the schedule is planned, and it is replaced.
 */
const scheduleStack = (
  suffix: string,
  props: Omit<BetterStack.Cloud.KubernetesScheduledSnapshotProps, "kubernetesClusterId">,
  options: { readonly second?: boolean; readonly on?: "first" | "second" } = {},
) =>
  Effect.gen(function* () {
    const first = yield* BetterStack.Cloud.KubernetesCluster("K8s", {
      ...team,
      name: name(`kubernetes-schedule-${suffix}`),
    });
    const second = options.second
      ? yield* BetterStack.Cloud.KubernetesCluster("K8s2", {
          ...team,
          name: name(`kubernetes-schedule-${suffix}-2`),
        })
      : undefined;
    const cluster = options.on === "second" && second !== undefined ? second : first;
    const schedule = yield* BetterStack.Cloud.KubernetesScheduledSnapshot("Daily", {
      kubernetesClusterId: cluster.id,
      ...props,
    });
    return { cluster, schedule };
  });

run(
  "create, no-op, update, replace, list, lookup and delete (read through the list)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create
      const { cluster, schedule } = yield* stack.deploy(
        scheduleStack("main", { frequency: "daily" }),
      );
      expect(schedule.id).toEqual(expect.any(String));
      expect(schedule.kubernetesClusterId).toEqual(cluster.id);
      expect(schedule.frequency).toEqual("daily");
      expect((yield* getSchedule(cluster.id, schedule.id))?.frequency).toEqual("daily");

      // No-op redeploy: no write reaches the API
      const before = writes(schedule.id);
      yield* stack.deploy(scheduleStack("main", { frequency: "daily" }));
      expect(writes(schedule.id)).toEqual(before);

      // Update in place
      const updated = yield* stack.deploy(scheduleStack("main", { frequency: "weekly" }));
      expect(updated.schedule.id).toEqual(schedule.id);
      expect(updated.schedule.frequency).toEqual("weekly");
      expect((yield* getSchedule(cluster.id, schedule.id))?.frequency).toEqual("weekly");
      if (mode === "offline") {
        // Read through the list: there is no get endpoint.
        expect(
          mock.requests().filter((r) => r.operationId === "list_kubernetes_scheduled_snapshot")
            .length,
        ).toBeGreaterThan(0);
      }

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.KubernetesScheduledSnapshot);
      expect((yield* provider.list()).map((s) => `${s.kubernetesClusterId}/${s.id}`)).toContain(
        `${cluster.id}/${schedule.id}`,
      );
      const found = yield* provider.lookup!({
        kubernetesClusterId: cluster.id,
        id: schedule.id,
      });
      expect(found?.frequency).toEqual("weekly");
      expect(
        yield* provider.lookup!({ kubernetesClusterId: cluster.id, id: "does-not-exist" }),
      ).toBeUndefined();

      // Replace: moved to the other cluster
      const moved = yield* stack.deploy(
        scheduleStack("main", { frequency: "weekly" }, { second: true, on: "second" }),
      );
      expect(moved.schedule.kubernetesClusterId).not.toEqual(cluster.id);
      expect(yield* getSchedule(cluster.id, schedule.id)).toBeUndefined();
      expect(
        (yield* getSchedule(moved.schedule.kubernetesClusterId, moved.schedule.id))?.frequency,
      ).toEqual("weekly");

      // Delete
      yield* stack.destroy();
      expect(
        yield* getSchedule(moved.schedule.kubernetesClusterId, moved.schedule.id),
      ).toBeUndefined();
    }),
  options,
);

run(
  "a schedule deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(scheduleStack("oob", { frequency: "hourly" }));
      yield* sdk(
        Cloud.deleteKubernetesScheduledSnapshot({
          kubernetesClusterId: first.cluster.id,
          id: first.schedule.id,
        }),
      );
      expect(yield* getSchedule(first.cluster.id, first.schedule.id)).toBeUndefined();
      const again = yield* stack.deploy(scheduleStack("oob", { frequency: "monthly" }));
      expect((yield* getSchedule(again.cluster.id, again.schedule.id))?.frequency).toEqual(
        "monthly",
      );
      yield* stack.destroy();
      expect(yield* getSchedule(again.cluster.id, again.schedule.id)).toBeUndefined();
    }),
  options,
);

run(
  "a schedule is gone with its cluster",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { cluster, schedule } = yield* stack.deploy(
        scheduleStack("parent", { frequency: "daily" }),
      );
      yield* sdk(Cloud.deleteKubernetesCluster({ id: cluster.id }));
      expect(yield* getSchedule(cluster.id, schedule.id)).toBeUndefined();
      yield* stack.destroy();
    }),
  options,
);

run(
  "an unknown frequency is refused with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The mock validates the enum itself.
      const error = yield* Effect.flip(
        stack.deploy(scheduleStack("rejected", { frequency: "every-minute" })),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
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
          const cluster = yield* BetterStack.Cloud.KubernetesCluster("k8s", {});
          yield* BetterStack.Cloud.KubernetesScheduledSnapshot("daily", {
            kubernetesClusterId: cluster.id,
            frequency: "daily",
          });
        }),
      );
      expect(Object.keys(plan.resources).sort()).toEqual(["daily", "k8s"]);
      // The JSDoc lookup example, type-checked only: a lookup resolves during a deploy
      // (see the list and lookup cases above), and this id doesn't exist.
      void BetterStack.Cloud.KubernetesScheduledSnapshot.lookup({
        kubernetesClusterId: "42",
        id: "7",
      });
    }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 },
);
