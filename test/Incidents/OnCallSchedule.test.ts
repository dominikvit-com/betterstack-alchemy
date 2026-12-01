import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { enabled, forFile, isolated, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
/** A free-plan account of its own (`plan: "free"` must not reach the other tests). */
const freePlan = isolated("free-plan");
const adopting = Test.make({ providers: providers(), adopt: true });
const refused = (() => {
  // `failNext` is per mock account, and tests in one file run concurrently: its own account.
  const bound = forFile(`${import.meta.path}.refused`);
  return { ...bound, test: Test.make({ providers: bound.providers() }).test };
})();

/**
 * The free plan includes one on-call schedule per team (the default one), so
 * the live test team refuses every create with `403 Forbidden: Your plan
 * includes one on-call schedule per team. Upgrade your plan to add more.` The
 * live lifecycle runs only with `BETTERSTACK_TEST_ON_CALL_SCHEDULES=1` (on a
 * team with room for more); the probe below asserts the refusal otherwise.
 */
const gated = mode === "live" && process.env.BETTERSTACK_TEST_ON_CALL_SCHEDULES !== "1";

const options = {
  tags: ["provider:betterstack:incidents", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const offline = { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.incidents || gated);

/** The live schedule, or `undefined` once it is gone. */
const getSchedule = (id: string) =>
  sdk(Incidents.getOnCallSchedule({ id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

// Live-safe: a schedule without a rotation has nobody on call and reaches nobody.
run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const scheduleName = name("on-call-schedule");

      // Create
      const created = yield* stack.deploy(
        BetterStack.Incidents.OnCallSchedule("Primary", { name: scheduleName }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(scheduleName);
      expect("relationships" in created).toEqual(false);
      expect((yield* getSchedule(created.id))?.name).toEqual(scheduleName);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(BetterStack.Incidents.OnCallSchedule("Primary", { name: scheduleName }));
      expect(writes()).toEqual(before);

      // Update in place
      const renamed = `${scheduleName}-renamed`;
      const updated = yield* stack.deploy(
        BetterStack.Incidents.OnCallSchedule("Primary", { name: renamed }),
      );
      expect(updated.id).toEqual(created.id);
      expect((yield* getSchedule(created.id))?.name).toEqual(renamed);

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.OnCallSchedule);
      expect((yield* provider.list()).map((schedule) => schedule.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.name).toEqual(renamed);

      // Delete
      yield* stack.destroy();
      expect(yield* getSchedule(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "a generated name is kept across updates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(BetterStack.Incidents.OnCallSchedule("Generated", {}));
      expect(created.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      const updated = yield* stack.deploy(
        BetterStack.Incidents.OnCallSchedule("Generated", { useExistingSlackGroup: false }),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.name).toEqual(created.name);
      yield* stack.destroy();
      expect(yield* getSchedule(created.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId replaces the schedule",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Incidents.OnCallSchedule("Team", { teamId: "t1001" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.OnCallSchedule("Team", { teamId: "t1002" }),
      );
      expect(first.teamId).toEqual("t1001");
      expect(second.teamId).toEqual("t1002");
      const left = (team: string) =>
        mock
          .all("incidents", "on_call_schedule")
          .filter((record) => !record.deleted && record.attributes.team_id === team);
      expect(left("t1001")).toEqual([]);
      expect(left("t1002").map((record) => record.id)).toEqual([second.id]);
      yield* stack.destroy();
    }),
  offline,
);

test.provider.skipIf(mode !== "offline")(
  "removing slackGroupHandle clears it with null (offline: needs a Slack workspace)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const scheduleName = name("on-call-schedule-slack");
      const created = yield* stack.deploy(
        BetterStack.Incidents.OnCallSchedule("Slack", {
          name: scheduleName,
          slackGroupHandle: "oncall-primary",
        }),
      );
      expect((yield* getSchedule(created.id))?.slackGroupHandle).toEqual("oncall-primary");
      yield* stack.deploy(BetterStack.Incidents.OnCallSchedule("Slack", { name: scheduleName }));
      const patch = mock
        .requests({ operationId: "update_on_call_schedule" })
        .filter((r) => r.path.includes(created.id))
        .at(-1);
      expect(patch?.body).toEqual({ slack_group_handle: null });
      expect((yield* getSchedule(created.id))?.slackGroupHandle).toBeNull();
      yield* stack.destroy();
    }),
  offline,
);

run(
  "a schedule deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const scheduleName = name("on-call-schedule-oob");
      const first = yield* stack.deploy(
        BetterStack.Incidents.OnCallSchedule("Oob", { name: scheduleName }),
      );
      yield* sdk(Incidents.deleteOnCallSchedule({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.OnCallSchedule("Oob", { name: `${scheduleName}-2` }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getSchedule(again.id))?.name).toEqual(`${scheduleName}-2`);
      yield* stack.destroy();
      expect(yield* getSchedule(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.incidents || gated)(
  "an existing schedule with the same name is adopted",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const scheduleName = name("on-call-schedule-adopt");
      const outside = yield* sdk(Incidents.createOnCallSchedule({ name: scheduleName }));
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.OnCallSchedule("Adopt", { name: scheduleName }),
      );
      expect(adopted.id).toEqual(outside.id);
      yield* stack.destroy();
      expect(yield* getSchedule(outside.id)).toBeUndefined();
    }),
  options,
);

refused.test.provider.skipIf(!enabled.incidents || gated)(
  "a blank name fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The spec has no minLength: the mock is steered offline.
      if (mode === "offline") {
        refused.mock.failNext({ operationId: "create_on_call_schedule" }, { status: 422 });
      }
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Incidents.OnCallSchedule("Bad", { name: "" })),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

freePlan.test.provider.skipIf(!enabled.incidents || (mode === "live" && !gated))(
  "a plan with no room for another schedule refuses the create with a typed Forbidden",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Offline a free-plan account of its own answers the live team's refusal; live it is the real one.
      // Offline: a free plan whose team already has its (default) schedule, like the live team.
      if (mode === "offline") {
        freePlan.mock.configure({ plan: "free" });
        freePlan.mock.seed("incidents", "on_call_schedule", { name: "Primary", team_id: "t1" });
      }
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Incidents.OnCallSchedule("Probe", { name: name("on-call-schedule-probe") }),
        ),
      );
      expect(error._tag).toEqual("Forbidden");
      expect((error as { body?: { errors?: unknown } }).body?.errors).toEqual(
        "Your plan includes one on-call schedule per team. Upgrade your plan to add more.",
      );
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "the documented example deploys (offline: the rotation and policy reach people)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { schedule, rotation, policy } = yield* stack.deploy(
        Effect.gen(function* () {
          const schedule = yield* BetterStack.Incidents.OnCallSchedule("primary", {
            name: "Primary on-call",
          });
          const rotation = yield* BetterStack.Incidents.OnCallRotation("primary-rotation", {
            scheduleId: schedule.id,
            users: ["alice@example.com", "bob@example.com"],
            rotationLength: 1,
            rotationInterval: "week",
            startRotationsAt: "2030-01-07T09:00:00Z",
          });
          const policy = yield* BetterStack.Incidents.EscalationPolicy("primary-policy", {
            name: "Primary on-call",
            steps: [
              {
                type: "escalation",
                waitBefore: 0,
                stepMembers: [{ type: "current_on_call", id: schedule.id }],
              },
            ],
          });
          return { schedule, rotation, policy };
        }),
      );
      expect(rotation.scheduleId).toEqual(schedule.id);
      expect(policy.steps?.[0]?.stepMembers?.[0]?.id).toEqual(schedule.id);
      yield* stack.destroy();
    }),
  offline,
);

test.provider.skipIf(mode !== "offline")(
  "a schedule this stack doesn't manage is looked up and paged by reference",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const outside = yield* sdk(
        Incidents.createOnCallSchedule({ name: name("on-call-schedule-lookup") }),
      );
      const policy = yield* stack.deploy(
        Effect.gen(function* () {
          const existing = BetterStack.Incidents.OnCallSchedule.lookup({ id: outside.id });
          return yield* BetterStack.Incidents.EscalationPolicy("Policy", {
            name: name("on-call-schedule-lookup-policy"),
            steps: [
              {
                type: "escalation",
                waitBefore: 0,
                stepMembers: [{ type: "current_on_call", id: existing.id }],
              },
            ],
          });
        }),
      );
      expect(policy.steps?.[0]?.stepMembers?.[0]?.id).toEqual(outside.id);
      yield* stack.destroy();
      expect((yield* getSchedule(outside.id))?.id).toEqual(outside.id);
    }),
  offline,
);
