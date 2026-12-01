import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { enabled, isolated, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
/** A free-plan account of its own (`plan: "free"` must not reach the other tests). */
const freePlan = isolated("free-plan");
const adopting = Test.make({ providers: providers(), adopt: true });

/**
 * Escalation policies need a paid plan. The live test team (free plan) refuses
 * every create with `403 Forbidden: Cannot create escalation policy. Please
 * upgrade your account to use escalation policies.`, so the live lifecycle runs
 * only with `BETTERSTACK_TEST_ESCALATION_POLICIES=1` (on a team that has them);
 * the probe below asserts the refusal otherwise.
 */
const gated = mode === "live" && process.env.BETTERSTACK_TEST_ESCALATION_POLICIES !== "1";

const options = {
  tags: ["provider:betterstack:incidents", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const offline = { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.incidents || gated);

/** The live policy, or `undefined` once it is gone. */
const getPolicy = (id: string) =>
  sdk(Incidents.getEscalationPolicy({ id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** A live-safe step: it posts a note into the incident timeline and reaches nobody. */
const note = (comment: string) =>
  ({ type: "instructions", waitBefore: 0, instructionsComment: comment }) as const;

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const policyName = name("escalation-policy");

      // Create
      const created = yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicy("Policy", {
          name: policyName,
          steps: [note("Open the runbook.")],
        }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(policyName);
      expect(created.steps?.map((step) => step.type)).toEqual(["instructions"]);
      expect(created.steps?.[0]?.instructionsComment).toEqual("Open the runbook.");
      expect((yield* getPolicy(created.id))?.name).toEqual(policyName);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicy("Policy", {
          name: policyName,
          steps: [note("Open the runbook.")],
        }),
      );
      expect(writes()).toEqual(before);

      // Update in place: steps replace the old ones, repeat settings change
      const updated = yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicy("Policy", {
          name: policyName,
          repeatCount: 2,
          repeatDelay: 300,
          steps: [note("Open the runbook."), note("Check the status page.")],
        }),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getPolicy(created.id);
      expect(live?.repeatCount).toEqual(2);
      expect(live?.repeatDelay).toEqual(300);
      expect(live?.steps?.map((step) => step.instructionsComment)).toEqual([
        "Open the runbook.",
        "Check the status page.",
      ]);

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.EscalationPolicy);
      expect((yield* provider.list()).map((policy) => policy.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.repeatCount).toEqual(2);

      // Delete
      yield* stack.destroy();
      expect(yield* getPolicy(created.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId replaces the policy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicy("Team", { teamId: "t1001", steps: [note("a")] }),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicy("Team", { teamId: "t1002", steps: [note("a")] }),
      );
      expect(first.teamId).toEqual("t1001");
      expect(second.teamId).toEqual("t1002");
      const left = (team: string) =>
        mock
          .all("incidents", "escalation_policy")
          .filter((record) => !record.deleted && record.attributes.team_id === team);
      expect(left("t1001")).toEqual([]);
      expect(left("t1002").map((record) => record.id)).toEqual([second.id]);
      yield* stack.destroy();
    }),
  offline,
);

run(
  "a policy deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const policyName = name("escalation-policy-oob");
      const first = yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicy("Oob", { name: policyName, steps: [note("a")] }),
      );
      yield* sdk(Incidents.deleteEscalationPolicy({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicy("Oob", { name: policyName, steps: [note("b")] }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getPolicy(again.id))?.steps?.[0]?.instructionsComment).toEqual("b");
      yield* stack.destroy();
      expect(yield* getPolicy(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.incidents || gated)(
  "an existing policy with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const policyName = name("escalation-policy-adopt");
      const outside = yield* sdk(
        Incidents.createEscalationPolicy({ name: policyName, steps: [note("outside")] }),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicy("Adopt", {
          name: policyName,
          steps: [note("managed")],
        }),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getPolicy(outside.id))?.steps?.[0]?.instructionsComment).toEqual("managed");
      yield* stack.destroy();
      expect(yield* getPolicy(outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "an unknown step type fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Incidents.EscalationPolicy("Bad", {
            name: name("escalation-policy-bad"),
            steps: [{ type: "not-a-step-type", waitBefore: 0 }],
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

run(
  "a policy hands over to another policy by reference, and the fallback clears with null",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const checkoutName = name("escalation-policy-checkout");
      const { platform, checkout } = yield* stack.deploy(
        Effect.gen(function* () {
          const platform = yield* BetterStack.Incidents.EscalationPolicy("Platform", {
            name: name("escalation-policy-platform"),
            steps: [note("Platform runbook.")],
          });
          // Live-safe: instructions, then hand the incident to the platform policy.
          const checkout = yield* BetterStack.Incidents.EscalationPolicy("Checkout", {
            name: checkoutName,
            fallbackEscalationPolicyId: platform.id,
            steps: [
              note("Check the payments dashboard."),
              {
                type: "resolve_remove",
                waitBefore: 300,
                actionType: "escalate_to_policy",
                escalationPolicyId: platform.id,
              },
            ],
          });
          return { platform, checkout };
        }),
      );
      expect(checkout.fallbackEscalationPolicyId).toEqual(platform.id);
      const live = yield* getPolicy(checkout.id);
      expect(live?.fallbackEscalationPolicyId).toEqual(platform.id);
      expect(live?.steps?.[1]?.escalationPolicyId).toEqual(platform.id);
      expect(live?.steps?.[1]?.actionType).toEqual("escalate_to_policy");

      // Dropping the fallback clears it; the steps stay as configured.
      yield* stack.deploy(
        Effect.gen(function* () {
          const platform = yield* BetterStack.Incidents.EscalationPolicy("Platform", {
            name: name("escalation-policy-platform"),
            steps: [note("Platform runbook.")],
          });
          return yield* BetterStack.Incidents.EscalationPolicy("Checkout", {
            name: checkoutName,
            steps: [
              note("Check the payments dashboard."),
              {
                type: "resolve_remove",
                waitBefore: 300,
                actionType: "escalate_to_policy",
                escalationPolicyId: platform.id,
              },
            ],
          });
        }),
      );
      const cleared = yield* getPolicy(checkout.id);
      expect(cleared?.fallbackEscalationPolicyId).toBeNull();
      expect(cleared?.steps?.length).toEqual(2);
      yield* stack.destroy();
      expect(yield* getPolicy(checkout.id)).toBeUndefined();
      expect(yield* getPolicy(platform.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "an escalation step pages an on-call schedule by reference (offline: it reaches people)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { schedule, high, policy } = yield* stack.deploy(
        Effect.gen(function* () {
          const schedule = yield* BetterStack.Incidents.OnCallSchedule("primary", {
            name: "Primary on-call",
          });
          const high = yield* BetterStack.Incidents.Severity("high", {
            name: "High",
            call: true,
            push: true,
          });
          const policy = yield* BetterStack.Incidents.EscalationPolicy("on-call", {
            name: "On-call, then the whole team",
            repeatCount: 3,
            repeatDelay: 300,
            steps: [
              {
                type: "escalation",
                waitBefore: 0,
                severityId: high.id,
                stepMembers: [{ type: "current_on_call", id: schedule.id }],
              },
              {
                type: "escalation",
                waitBefore: 600,
                severityId: high.id,
                stepMembers: [{ type: "entire_team" }],
              },
            ],
          });
          return { schedule, high, policy };
        }),
      );
      const live = yield* sdk(Incidents.getEscalationPolicy({ id: policy.id }));
      expect(live.steps?.[0]?.stepMembers).toEqual([{ type: "current_on_call", id: schedule.id }]);
      expect(live.steps?.[0]?.severityId).toEqual(high.id);
      expect(live.steps?.[1]?.waitBefore).toEqual(600);
      yield* stack.destroy();
    }),
  offline,
);

test.provider.skipIf(mode !== "offline")(
  "the documented hand-over example deploys",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { platform, checkout } = yield* stack.deploy(
        Effect.gen(function* () {
          const platform = yield* BetterStack.Incidents.EscalationPolicy("platform", {
            name: "Platform on-call",
            steps: [
              { type: "escalation", waitBefore: 0, stepMembers: [{ type: "current_on_call" }] },
            ],
          });
          const checkout = yield* BetterStack.Incidents.EscalationPolicy("checkout", {
            name: "Checkout",
            fallbackEscalationPolicyId: platform.id,
            steps: [
              {
                type: "instructions",
                waitBefore: 0,
                instructionsComment: "Check the payments dashboard.",
              },
              {
                type: "resolve_remove",
                waitBefore: 300,
                actionType: "escalate_to_policy",
                escalationPolicyId: platform.id,
              },
            ],
          });
          return { platform, checkout };
        }),
      );
      expect(checkout.fallbackEscalationPolicyId).toEqual(platform.id);
      yield* stack.destroy();
    }),
  offline,
);

freePlan.test.provider.skipIf(!enabled.incidents || (mode === "live" && !gated))(
  "a plan without escalation policies refuses the create with a typed Forbidden",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Offline a free-plan account of its own answers the live team's refusal; live it is the real one.
      if (mode === "offline") freePlan.mock.configure({ plan: "free" });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Incidents.EscalationPolicy("Probe", {
            name: name("escalation-policy-probe"),
            steps: [note("Probe.")],
          }),
        ),
      );
      expect(error._tag).toEqual("Forbidden");
      expect((error as { body?: { errors?: unknown } }).body?.errors).toEqual(
        "Cannot create escalation policy. Please upgrade your account to use escalation policies.",
      );
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "steps the API answers with ids and defaults are not sent again when the name changes",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { name: name("escalation-subset"), steps: [note("Open the runbook.")] };
      const created = yield* stack.deploy(BetterStack.Incidents.EscalationPolicy("Policy", props));
      const mark = mock.mark();
      yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicy("Policy", {
          ...props,
          name: name("escalation-subset-2"),
        }),
      );
      const patches = mock
        .requests({ since: mark })
        .filter((r) => r.method === "PATCH" && r.path.endsWith(`/${created.id}`));
      expect(patches).toHaveLength(1);
      expect(Object.keys(patches[0]!.body as object)).toEqual(["name"]);
      yield* stack.destroy();
    }),
  { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 },
);
