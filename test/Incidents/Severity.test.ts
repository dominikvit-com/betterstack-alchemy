import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { enabled, forFile, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:incidents", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const offline = { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.incidents);

/** Escalation policies need a paid plan; the live test team refuses them (see EscalationPolicy.test.ts). */
const policies = mode === "offline" || process.env.BETTERSTACK_TEST_ESCALATION_POLICIES === "1";
const rejected = (() => {
  // `failNext` is per mock account, and tests in one file run concurrently: its own account.
  const bound = forFile(`${import.meta.path}.rejected`);
  return { ...bound, test: Test.make({ providers: bound.providers() }).test };
})();

/** The live severity, or `undefined` once it is gone. */
const getSeverity = (id: string) =>
  sdk(Incidents.getSeverity({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** Live-safe channels: nothing that could reach a person. */
const quiet = { call: false, sms: false, email: false, push: false, criticalAlert: false } as const;

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const severityName = name("severity");

      // Create
      const created = yield* stack.deploy(
        BetterStack.Incidents.Severity("Low", { name: severityName, ...quiet }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(severityName);
      expect(created.email).toEqual(false);
      expect(created.call).toEqual(false);
      expect((yield* getSeverity(created.id))?.name).toEqual(severityName);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(BetterStack.Incidents.Severity("Low", { name: severityName, ...quiet }));
      expect(writes()).toEqual(before);

      // Update in place: rename. (Switching a channel on stays offline: a live severity must stay quiet.)
      const renamed = `${severityName}-renamed`;
      const updated = yield* stack.deploy(
        BetterStack.Incidents.Severity("Low", {
          ...quiet,
          name: renamed,
          ...(mode === "offline" ? { email: true } : {}),
        }),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getSeverity(created.id);
      expect(live?.name).toEqual(renamed);
      expect(live?.email).toEqual(mode === "offline");

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.Severity);
      expect((yield* provider.list()).map((severity) => severity.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.name).toEqual(renamed);
      // Names are unique ignoring case (as adoption treats them): so is the lookup by name.
      expect((yield* provider.lookup!({ name: renamed.toUpperCase() }))?.id).toEqual(created.id);

      // Delete
      yield* stack.destroy();
      expect(yield* getSeverity(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "a generated name is kept across updates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(BetterStack.Incidents.Severity("Generated", quiet));
      expect(created.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      const updated = yield* stack.deploy(
        BetterStack.Incidents.Severity("Generated", { ...quiet, sms: false }),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.name).toEqual(created.name);
      yield* stack.destroy();
      expect(yield* getSeverity(created.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId replaces the severity",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Incidents.Severity("Team", { ...quiet, teamId: "t1001" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.Severity("Team", { ...quiet, teamId: "t1002" }),
      );
      expect(first.teamId).toEqual("t1001");
      expect(second.teamId).toEqual("t1002");
      const left = (team: string) =>
        mock
          .all("incidents", "severity")
          .filter((record) => !record.deleted && record.attributes.team_id === team);
      expect(left("t1001")).toEqual([]);
      expect(left("t1002").map((record) => record.id)).toEqual([second.id]);
      yield* stack.destroy();
    }),
  offline,
);

run(
  "a severity deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const severityName = name("severity-oob");
      const first = yield* stack.deploy(
        BetterStack.Incidents.Severity("Oob", { name: severityName, ...quiet }),
      );
      yield* sdk(Incidents.deleteSeverity({ id: first.id }));
      // A changed prop makes the engine reconcile, which observes the object gone.
      const again = yield* stack.deploy(
        BetterStack.Incidents.Severity("Oob", { name: `${severityName}-2`, ...quiet }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getSeverity(again.id))?.name).toEqual(`${severityName}-2`);
      yield* stack.destroy();
      expect(yield* getSeverity(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.incidents)(
  "an existing severity with the same name (any case) is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const severityName = name("severity-adopt");
      const outside = yield* sdk(
        Incidents.createSeverity({ name: severityName.toUpperCase(), ...quiet }),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.Severity("Adopt", { name: severityName, ...quiet }),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getSeverity(outside.id))?.name).toEqual(severityName);
      yield* stack.destroy();
      expect(yield* getSeverity(outside.id)).toBeUndefined();
    }),
  options,
);

rejected.test.provider.skipIf(!enabled.incidents)(
  "a blank name fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The spec has no minLength, so the mock is steered offline; the live API rejects a blank
      // name. (A non-boolean channel such as "yes" is silently coerced to true by the live API.)
      if (mode === "offline")
        rejected.mock.failNext({ operationId: "create_severity" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Incidents.Severity("Bad", { ...quiet, name: "" })),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(!enabled.incidents || !policies)(
  "an escalation policy step uses the severity by reference",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { severity, policy } = yield* stack.deploy(
        Effect.gen(function* () {
          const severity = yield* BetterStack.Incidents.Severity("Step", {
            name: name("severity-ref"),
            ...quiet,
          });
          // Live-safe: an instructions step reaches nobody.
          const policy = yield* BetterStack.Incidents.EscalationPolicy("Policy", {
            name: name("severity-ref-policy"),
            steps: [
              {
                type: "instructions",
                waitBefore: 0,
                severityId: severity.id,
                instructionsComment: "Check the dashboard.",
              },
            ],
          });
          return { severity, policy };
        }),
      );
      const live = yield* sdk(Incidents.getEscalationPolicy({ id: policy.id }));
      expect(live.steps?.[0]?.type).toEqual("instructions");
      expect(policy.steps?.length).toEqual(1);
      expect(severity.id).toEqual(expect.any(String));
      // Destroy deletes the policy before the severity it references.
      yield* stack.destroy();
      expect(yield* getSeverity(severity.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "the documented examples deploy (offline: they page people)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { low, policy, critical } = yield* stack.deploy(
        Effect.gen(function* () {
          const low = yield* BetterStack.Incidents.Severity("low", {
            name: "Low",
            email: true,
            push: false,
            sms: false,
            call: false,
          });
          const critical = yield* BetterStack.Incidents.Severity("critical", {
            name: "Critical",
            call: true,
            push: true,
            criticalAlert: true,
          });
          const policy = yield* BetterStack.Incidents.EscalationPolicy("on-call", {
            name: "On-call",
            steps: [
              {
                type: "escalation",
                waitBefore: 0,
                severityId: critical.id,
                stepMembers: [{ type: "current_on_call" }],
              },
            ],
          });
          return { low, policy, critical };
        }),
      );
      expect(low.email).toEqual(true);
      expect(policy.steps?.[0]?.severityId).toEqual(critical.id);
      yield* stack.destroy();
    }),
  offline,
);
