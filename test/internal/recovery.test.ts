/**
 * `crud`'s recovery paths, offline: interrupted creates found again by their
 * generated name or ownership marker, creates the server applied but answered
 * 5xx, replacements next to an older leftover generation, objects still
 * pending when found again, and deletes of objects already being destroyed.
 * Each test has a mock account of its own (they inject failures).
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import { forgetUnfinishedCreates } from "../../src/internal/crud.ts";
import { forFile, mode } from "../support/index.ts";

const offline = mode === "offline";
const options = { tags: ["provider:betterstack:internal", "unit"], timeout: 60_000 };

const account = (
  tag: string,
  budgets: Record<string, { timeout: string; interval: string }> = {},
) => {
  const bound = forFile(`${import.meta.path}.${tag}`);
  const live = (api: "incidents" | "cloud", resource: string) =>
    bound.mock.all(api, resource).filter((record) => !record.deleted);
  return {
    ...bound,
    live,
    test: Test.make({
      providers: bound.providers().pipe(
        Layer.provide(
          Layer.succeed(WaitBudgets, {
            "*": { timeout: "2 seconds", interval: "10 millis" },
            ...budgets,
          }),
        ),
      ),
    }).test.provider.skipIf(!offline),
  };
};

// The Cloud mock's account is team `t1`.
const team = { teamId: "t1" };

const paused = account("paused");
paused.test(
  "a create interrupted after the API made the object is found again by its generated name",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The group is created; the update that pauses it right after fails.
      paused.mock.failNext({ operationId: "update_monitor_group" }, { status: 422 });
      const program = BetterStack.Incidents.MonitorGroup("Paused", { paused: true });
      const error = yield* Effect.flip(stack.deploy(program));
      expect(error).toBeDefined();
      const [first] = paused.live("incidents", "monitor_group");
      expect(paused.live("incidents", "monitor_group")).toHaveLength(1);

      // The next deploy finishes that group instead of creating a second one.
      const recovered = yield* stack.deploy(program);
      expect(recovered.id).toEqual(first!.id);
      expect(recovered.paused).toEqual(true);
      expect(paused.live("incidents", "monitor_group")).toHaveLength(1);

      yield* stack.destroy();
      expect(paused.live("incidents", "monitor_group")).toHaveLength(0);
    }),
  options,
);

const orphan = account("orphan");
orphan.test(
  "destroy right after an interrupted create deletes the object it made",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      orphan.mock.failNext({ operationId: "update_monitor_group" }, { status: 422 });
      yield* Effect.flip(
        stack.deploy(BetterStack.Incidents.MonitorGroup("Paused", { paused: true })),
      );
      expect(orphan.live("incidents", "monitor_group")).toHaveLength(1);
      yield* stack.destroy();
      expect(orphan.live("incidents", "monitor_group")).toHaveLength(0);
    }),
  options,
);

const applied = account("applied");
applied.test(
  "a create the server applied but answered 502 converges to one object",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      applied.mock.failNext(
        { operationId: "create_monitor_group" },
        { status: 502, afterApply: true },
      );
      const created = yield* stack.deploy(BetterStack.Incidents.MonitorGroup("Group", {}));
      expect(applied.live("incidents", "monitor_group").map((r) => r.id)).toEqual([created.id]);
      // Sent once: the second attempt was a lookup, not another POST.
      expect(applied.mock.requests({ operationId: "create_monitor_group" })).toHaveLength(1);
      yield* stack.destroy();
      expect(applied.live("incidents", "monitor_group")).toHaveLength(0);
    }),
  options,
);

const appliedCloud = account("applied-cloud");
appliedCloud.test(
  "a Cloud create the server applied but answered 502 converges to one object (found by marker)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      appliedCloud.mock.failNext(
        { operationId: "create_placement_group" },
        { status: 502, afterApply: true },
      );
      const created = yield* stack.deploy(
        BetterStack.Cloud.PlacementGroup("Group", {
          ...team,
          name: "explicit-group",
          placementType: "spread",
        }),
      );
      expect(appliedCloud.live("cloud", "placement_group").map((r) => r.id)).toEqual([created.id]);
      expect(appliedCloud.mock.requests({ operationId: "create_placement_group" })).toHaveLength(1);
      yield* stack.destroy();
      expect(appliedCloud.live("cloud", "placement_group")).toHaveLength(0);
    }),
  options,
);

const explicit = account("explicit");
explicit.test(
  "a create nothing can recognise afterwards is never sent again after a 502",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      explicit.mock.failNext(
        { operationId: "create_monitor_group" },
        { status: 502, afterApply: true },
      );
      // An explicit name isn't this instance's alone: a second POST could make a second group.
      yield* Effect.flip(
        stack.deploy(BetterStack.Incidents.MonitorGroup("Group", { name: "Explicit group" })),
      );
      expect(explicit.mock.requests({ operationId: "create_monitor_group" })).toHaveLength(1);
      expect(explicit.live("incidents", "monitor_group")).toHaveLength(1);
      for (const record of explicit.live("incidents", "monitor_group")) {
        explicit.mock.remove("incidents", "monitor_group", record.id);
      }
      yield* stack.destroy();
    }),
  options,
);

const renamed = account("renamed");
renamed.test(
  "removing an explicit name generates one instead of keeping the old name",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Incidents.MonitorGroup("Group", { name: "Explicit group" }),
      );
      expect(first.name).toEqual("Explicit group");
      const second = yield* stack.deploy(BetterStack.Incidents.MonitorGroup("Group", {}));
      expect(second.id).toEqual(first.id);
      expect(second.name).not.toEqual("Explicit group");
      // A generated name: the stack's prefix plus the logical id and a suffix.
      expect(second.name).toMatch(/^internal-recovery-.*[a-z0-9]$/);
      yield* stack.destroy();
    }),
  options,
);

const leftover = account("leftover");
leftover.test(
  "a replacement never takes over an older leftover generation of the same resource",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Cloud.PlacementGroup("Group", { ...team, placementType: "compact" }),
      );
      const marker = leftover.mock.get("cloud", "placement_group", first.id)!.attributes
        .metadata as { alchemy: string };
      // An older generation of this resource that a failed delete left behind.
      const old = leftover.mock.seed("cloud", "placement_group", {
        name: "old-generation",
        placement_type: "spread",
        team_id: "t1",
        metadata: { alchemy: marker.alchemy.replace(/#[^#]*$/, "#0ldgeneration00") },
      }).id;
      const replaced = yield* stack.deploy(
        BetterStack.Cloud.PlacementGroup("Group", { ...team, placementType: "spread" }),
      );
      expect(replaced.id).not.toEqual(first.id);
      expect(replaced.id).not.toEqual(old);
      // The leftover is untouched; the first generation is gone.
      expect(
        leftover
          .live("cloud", "placement_group")
          .map((r) => r.id)
          .sort(),
      ).toEqual([old, replaced.id].sort());
      leftover.mock.remove("cloud", "placement_group", old);
      yield* stack.destroy();
    }),
  options,
);

const pending = account("pending");
pending.test(
  "an object found again while still provisioning is waited for, never committed pending",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Never settles within the 2-second budget.
      pending.mock.setPolls({ create_postgres: 1_000_000, delete_postgres: 0 });
      const program = BetterStack.Cloud.Postgres("Db", { ...team, type: "PG1" });
      const first = yield* Effect.flip(stack.deploy(program));
      expect(first._tag).toEqual("WaitTimeout");
      const [made] = pending.live("cloud", "postgres");
      expect(made!.attributes.status).toEqual("provisioning");

      // The next deploy finds it (marker) still provisioning: it waits again rather than
      // committing a database without its host and port.
      const second = yield* Effect.flip(stack.deploy(program));
      expect(second._tag).toEqual("WaitTimeout");
      expect(pending.live("cloud", "postgres")).toHaveLength(1);

      // Once it settles, the deploy commits it running.
      pending.mock.update("cloud", "postgres", made!.id, { status: "running" });
      const settled = yield* stack.deploy(program);
      expect(settled.id).toEqual(made!.id);
      expect(settled.status).toEqual("running");
      yield* stack.destroy();
      expect(pending.live("cloud", "postgres")).toHaveLength(0);
    }),
  options,
);

const destroyed = account("destroyed");
destroyed.test(
  "destroying an object the API already answers as destroyed sends no delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const lb = yield* stack.deploy(
        BetterStack.Cloud.LoadBalancer("Lb", { ...team, type: "LB1", algorithm: "round_robin" }),
      );
      // Destroyed out of band; the API keeps answering it as `destroyed` and refuses deletes.
      destroyed.mock.update("cloud", "load_balancer", lb.id, { status: "destroyed" });
      destroyed.mock.failNext(
        { operationId: "delete_load_balancer" },
        { status: 409, body: { error: { code: "conflict", message: "already destroyed" } } },
      );
      const mark = destroyed.mock.mark();
      yield* stack.destroy();
      expect(destroyed.mock.requests({ since: mark, operationId: "delete_load_balancer" })).toEqual(
        [],
      );
      destroyed.mock.remove("cloud", "load_balancer", lb.id);
    }),
  options,
);

const destroyedTyped = account("destroyed-typed");
destroyedTyped.test(
  "a delete answered with the typed 'already destroyed' conflict (KafkaDestroyed) counts as gone",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      destroyedTyped.mock.setPolls(0);
      const kafka = yield* stack.deploy(
        BetterStack.Cloud.Kafka("Kafka", { ...team, type: "KA1", brokerCount: 3 }),
      );
      // The delete goes through, but the API answers 409 `kafka_destroyed` (a destroy
      // already under way): that is the outcome destroy wants.
      destroyedTyped.mock.failNext(
        { operationId: "delete_kafka" },
        {
          status: 409,
          afterApply: true,
          body: { error: { code: "kafka_destroyed", message: "The cluster is already destroyed" } },
        },
      );
      yield* stack.destroy();
      expect(destroyedTyped.mock.requests({ operationId: "delete_kafka" })).toHaveLength(1);
      expect(destroyedTyped.live("cloud", "kafka").map((r) => r.id)).not.toContain(kafka.id);
    }),
  options,
);

const lagging = account("lagging");
lagging.test(
  "in the same process, an unfinished create is read by its key even when lists lag far behind",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Lists hide the new group for good: far beyond the recovery budget.
      lagging.mock.reset({ listLag: 1_000_000 });
      lagging.mock.failNext({ operationId: "update_monitor_group" }, { status: 422 });
      const program = BetterStack.Incidents.MonitorGroup("Paused", { paused: true });
      yield* Effect.flip(stack.deploy(program));
      const recovered = yield* stack.deploy(program);
      expect(lagging.live("incidents", "monitor_group").map((r) => r.id)).toEqual([recovered.id]);
      yield* stack.destroy();
      expect(lagging.live("incidents", "monitor_group")).toHaveLength(0);
    }),
  options,
);

// The opt-in lag tolerance for a cold start: keep looking for up to a second.
const coldStart = account("cold-start", {
  "*:recover": { timeout: "1 second", interval: "10 millis" },
});
coldStart.test(
  "after a restart (nothing remembered), recovery keeps listing for a while before creating again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Lists hide the new group for its next 3 reads; the recovery budget covers that.
      coldStart.mock.reset({ listLag: 3 });
      coldStart.mock.failNext({ operationId: "update_monitor_group" }, { status: 422 });
      const program = BetterStack.Incidents.MonitorGroup("Paused", { paused: true });
      yield* Effect.flip(stack.deploy(program));
      forgetUnfinishedCreates();
      const recovered = yield* stack.deploy(program);
      expect(coldStart.live("incidents", "monitor_group").map((r) => r.id)).toEqual([recovered.id]);
      yield* stack.destroy();
      expect(coldStart.live("incidents", "monitor_group")).toHaveLength(0);
    }),
  options,
);
