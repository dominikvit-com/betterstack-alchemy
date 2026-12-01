import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { enabled, forFile, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });
const rejected = (() => {
  // `failNext` is per mock account, and tests in one file run concurrently: its own account.
  const bound = forFile(`${import.meta.path}.rejected`);
  return { ...bound, test: Test.make({ providers: bound.providers() }).test };
})();

const options = {
  tags: ["provider:betterstack:incidents", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const offline = { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.incidents);

/** Escalation policies need a paid plan; the live test team refuses them (see EscalationPolicy.test.ts). */
const policies = mode === "offline" || process.env.BETTERSTACK_TEST_ESCALATION_POLICIES === "1";

/** The live group, or `undefined` once it is gone. */
const getGroup = (id: string) =>
  sdk(Incidents.getEscalationPolicyGroup({ id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("escalation-policy-group");

      // Create
      const created = yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicyGroup("Group", { name: groupName, sortIndex: 5 }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(groupName);
      expect(created.sortIndex).toEqual(5);
      expect((yield* getGroup(created.id))?.name).toEqual(groupName);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicyGroup("Group", { name: groupName, sortIndex: 5 }),
      );
      expect(writes()).toEqual(before);

      // Update in place; removing sortIndex clears it with null
      const renamed = `${groupName}-renamed`;
      const updated = yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicyGroup("Group", { name: renamed }),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getGroup(created.id);
      expect(live?.name).toEqual(renamed);
      expect(live?.sortIndex).toBeNull();

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.EscalationPolicyGroup);
      expect((yield* provider.list()).map((group) => group.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.name).toEqual(renamed);

      // Delete
      yield* stack.destroy();
      expect(yield* getGroup(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "a generated name is kept across updates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicyGroup("Generated", {}),
      );
      expect(created.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      const updated = yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicyGroup("Generated", { sortIndex: 2 }),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.name).toEqual(created.name);
      yield* stack.destroy();
      expect(yield* getGroup(created.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId replaces the group",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicyGroup("Team", { teamId: "t1001" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicyGroup("Team", { teamId: "t1002" }),
      );
      expect(second.teamId).toEqual("t1002");
      expect(first.teamId).toEqual("t1001");
      const left = (team: string) =>
        mock
          .all("incidents", "escalation_policy_group")
          .filter((record) => !record.deleted && record.attributes.team_id === team);
      expect(left("t1001")).toEqual([]);
      expect(left("t1002").map((record) => record.id)).toEqual([second.id]);
      yield* stack.destroy();
    }),
  offline,
);

run(
  "a group deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("escalation-policy-group-oob");
      const first = yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicyGroup("Oob", { name: groupName }),
      );
      yield* sdk(Incidents.deleteEscalationPolicyGroup({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicyGroup("Oob", { name: groupName, sortIndex: 1 }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getGroup(again.id))?.sortIndex).toEqual(1);
      yield* stack.destroy();
      expect(yield* getGroup(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.incidents)(
  "an existing group with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("escalation-policy-group-adopt");
      const outside = yield* sdk(Incidents.createEscalationPolicyGroup({ name: groupName }));
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.EscalationPolicyGroup("Adopt", { name: groupName, sortIndex: 3 }),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getGroup(outside.id))?.sortIndex).toEqual(3);
      yield* stack.destroy();
      expect(yield* getGroup(outside.id)).toBeUndefined();
    }),
  options,
);

rejected.test.provider.skipIf(!enabled.incidents)(
  "a blank name fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The spec has no minLength, so the mock is steered offline; the live API answers
      // 422 {"errors":{"name":["can't be blank"]}}. (A fractional or non-numeric sortIndex is
      // silently coerced by the live API, so it can't be the failure case.)
      if (mode === "offline")
        rejected.mock.failNext({ operationId: "create_escalation_policy_group" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Incidents.EscalationPolicyGroup("Bad", { name: "" })),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(!enabled.incidents || !policies)(
  "a policy joins the group through escalationPolicyGroupId and leaves it with null",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Live-safe: the policy's only step posts instructions (reaches nobody).
      const policy = {
        name: name("escalation-policy-group-member"),
        steps: [{ type: "instructions" as const, waitBefore: 0, instructionsComment: "Runbook." }],
      };
      const { group, member } = yield* stack.deploy(
        Effect.gen(function* () {
          const group = yield* BetterStack.Incidents.EscalationPolicyGroup("Payments", {
            name: name("escalation-policy-group-ref"),
          });
          const member = yield* BetterStack.Incidents.EscalationPolicy("Member", {
            ...policy,
            escalationPolicyGroupId: group.id,
          });
          return { group, member };
        }),
      );
      expect(member.escalationPolicyGroupId).toEqual(group.id);
      expect(
        (yield* sdk(Incidents.getEscalationPolicy({ id: member.id }))).escalationPolicyGroupId,
      ).toEqual(group.id);
      const { alone } = yield* stack.deploy(
        Effect.gen(function* () {
          yield* BetterStack.Incidents.EscalationPolicyGroup("Payments", {
            name: name("escalation-policy-group-ref"),
          });
          const alone = yield* BetterStack.Incidents.EscalationPolicy("Member", policy);
          return { alone };
        }),
      );
      expect(alone.id).toEqual(member.id);
      expect(
        (yield* sdk(Incidents.getEscalationPolicy({ id: member.id }))).escalationPolicyGroupId,
      ).toBeNull();
      yield* stack.destroy();
      expect(yield* getGroup(group.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "the documented example deploys (offline: it pages people)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { payments, policy } = yield* stack.deploy(
        Effect.gen(function* () {
          const payments = yield* BetterStack.Incidents.EscalationPolicyGroup("payments", {
            name: "Payments",
          });
          const policy = yield* BetterStack.Incidents.EscalationPolicy("payments-on-call", {
            name: "Payments on-call",
            escalationPolicyGroupId: payments.id,
            steps: [
              { type: "escalation", waitBefore: 0, stepMembers: [{ type: "current_on_call" }] },
            ],
          });
          return { payments, policy };
        }),
      );
      expect(policy.escalationPolicyGroupId).toEqual(payments.id);
      yield* stack.destroy();
    }),
  offline,
);
