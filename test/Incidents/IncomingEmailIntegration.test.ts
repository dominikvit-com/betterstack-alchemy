import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import type { AlertField, AlertRule } from "../../src/Incidents/integrationFields.ts";
import * as BetterStack from "../../src/index.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:incidents", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const offline = { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 };
/**
 * Live, the account's plan refuses every create of this integration with a
 * typed `Forbidden`: the lifecycle runs live only with
 * `BETTERSTACK_TEST_PAID_INTEGRATIONS=1` (on a plan that has it); otherwise
 * the probe below pins the refusal. Live runs never send an e-mail to the address.
 */
const paid = mode === "offline" || process.env.BETTERSTACK_TEST_PAID_INTEGRATIONS === "1";
const run = test.provider.skipIf(!enabled.incidents || !paid);
const PLAN_REFUSAL =
  "Cannot add e-mail integration. Please upgrade your account to create incidents via e-mail.";

/** The live integration, or `undefined` once it is gone. */
const getIntegration = (id: string) =>
  sdk(Incidents.getIncidentsIncomingEmailIntegration({ id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** Nobody is alerted: no channel on, no escalation policy (live rule). */
const quiet = { call: false, sms: false, email: false, push: false, criticalAlert: false };

// Shared shapes from integrationFields.ts (the JSDoc examples).
const cause: AlertField = { fieldTarget: "body", matchType: "match_everything" };
const firing: AlertRule = { ruleTarget: "subject", matchType: "contains", content: "[ALERT]" };

const rules = (overrides: Partial<BetterStack.Incidents.IncomingEmailIntegrationProps> = {}) => ({
  name: name("incoming-email-integration"),
  paused: true,
  ...quiet,
  startedRuleType: "any" as const,
  startedRules: [firing],
  causeField: cause,
  titleField: { fieldTarget: "subject", matchType: "match_everything" },
  ...overrides,
});

// The JSDoc example: a crontab MAILTO line from the deployed address.
const crontab = (address: string) => `MAILTO=${address}\n0 3 * * * /usr/local/bin/backup`;

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create: the address to send alerts to is an attribute.
      const created = yield* stack.deploy(
        BetterStack.Incidents.IncomingEmailIntegration("Inbox", rules()),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.startedRuleType).toEqual("any");
      expect(created.startedRules).toEqual([firing]);
      expect(created.causeField?.fieldTarget).toEqual("body");
      expect(created.emailAddress).toMatch(/@/);
      const inbox = created;
      const line = crontab(inbox.emailAddress ?? "");
      expect(line.startsWith(`MAILTO=${created.emailAddress}`)).toEqual(true);
      expect((yield* getIntegration(created.id))?.titleField?.fieldTarget).toEqual("subject");

      // No-op redeploy (rules and fields included): no write reaches the API
      const before = writes();
      yield* stack.deploy(BetterStack.Incidents.IncomingEmailIntegration("Inbox", rules()));
      expect(writes()).toEqual(before);

      // Update in place: resolve by rule, with alert id fields; drop titleField (cleared with null)
      const alertId: AlertField = {
        fieldTarget: "subject",
        matchType: "match_after",
        content: "] ",
      };
      const resolved: AlertRule = { ...firing, content: "[OK]" };
      const updated = yield* stack.deploy(
        BetterStack.Incidents.IncomingEmailIntegration(
          "Inbox",
          rules({
            titleField: undefined,
            resolvedRuleType: "any",
            resolvedRules: [resolved],
            startedAlertIdField: alertId,
            resolvedAlertIdField: alertId,
          }),
        ),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.emailAddress).toEqual(created.emailAddress);
      const live = yield* getIntegration(created.id);
      expect(live?.resolvedRuleType).toEqual("any");
      expect(live?.resolvedRules).toMatchObject([resolved]);
      expect(live?.startedAlertIdField?.content).toEqual("] ");
      expect(live?.titleField).toBeNull();

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.IncomingEmailIntegration);
      expect((yield* provider.list()).map((integration) => integration.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.resolvedRuleType).toEqual("any");

      // Delete
      yield* stack.destroy();
      expect(yield* getIntegration(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "the JSDoc example deploys",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const inbox = yield* stack.deploy(
        Effect.gen(function* () {
          const subjectId: AlertField = {
            fieldTarget: "subject",
            matchType: "match_after",
            content: "] ",
          };
          const inbox = yield* BetterStack.Incidents.IncomingEmailIntegration("legacy-alerts", {
            paused: true,
            ...quiet,
            startedRuleType: "any",
            startedRules: [{ ruleTarget: "subject", matchType: "contains", content: "[ALERT]" }],
            resolvedRuleType: "any",
            resolvedRules: [{ ruleTarget: "subject", matchType: "contains", content: "[OK]" }],
            startedAlertIdField: subjectId,
            resolvedAlertIdField: subjectId,
          });
          return inbox;
        }),
      );
      expect(inbox.resolvedRules?.[0]?.content).toEqual("[OK]");
      yield* stack.destroy();
      expect(yield* getIntegration(inbox.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId replaces the integration",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Incidents.IncomingEmailIntegration("Team", { teamId: "t1001" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.IncomingEmailIntegration("Team", { teamId: "t1002" }),
      );
      expect(first.teamId).toEqual("t1001");
      expect(second.teamId).toEqual("t1002");
      const left = (team: string) =>
        mock
          .all("incidents", "incidents_incoming_email_integration")
          .filter((record) => !record.deleted && record.attributes.team_id === team);
      expect(left("t1001")).toEqual([]);
      expect(left("t1002").map((record) => record.id)).toEqual([second.id]);
      yield* stack.destroy();
    }),
  offline,
);

test.provider.skipIf(mode !== "offline")(
  "references an escalation policy, and removing it clears it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const policy = yield* sdk(
        Incidents.createEscalationPolicy({ name: name("incoming-email-integration-policy") }),
      );
      const policyId = String(policy.id);
      const created = yield* stack.deploy(
        BetterStack.Incidents.IncomingEmailIntegration("Escalating", {
          escalationPolicyId: policyId,
        }),
      );
      expect(created.escalationPolicyId).toEqual(policyId);
      yield* stack.deploy(BetterStack.Incidents.IncomingEmailIntegration("Escalating", {}));
      expect((yield* getIntegration(created.id))?.escalationPolicyId).toBeNull();
      yield* stack.destroy();
      yield* sdk(Incidents.deleteEscalationPolicy({ id: policyId }));
    }),
  offline,
);

run(
  "an integration deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = rules({ name: name("incoming-email-integration-oob") });
      const first = yield* stack.deploy(
        BetterStack.Incidents.IncomingEmailIntegration("Inbox", props),
      );
      yield* sdk(Incidents.deleteIncidentsIncomingEmailIntegration({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.IncomingEmailIntegration("Inbox", { ...props, teamWait: 120 }),
      );
      expect(again.id).not.toEqual(first.id);
      const live = yield* getIntegration(again.id);
      expect(live?.teamWait).toEqual(120);
      expect(live?.startedRules).toMatchObject([firing]);
      yield* stack.destroy();
      expect(yield* getIntegration(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.incidents || !paid)(
  "an existing integration with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const integrationName = name("incoming-email-integration-adopt");
      const outside = yield* sdk(
        Incidents.createIncidentsIncomingEmailIntegration({
          name: integrationName,
          paused: true,
          ...quiet,
        }),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.IncomingEmailIntegration("Inbox", rules({ name: integrationName })),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getIntegration(outside.id))?.startedRules).toMatchObject([firing]);
      yield* stack.destroy();
      expect(yield* getIntegration(outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "an unknown startedRuleType fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Incidents.IncomingEmailIntegration(
            "Bad",
            rules({ name: name("incoming-email-integration-bad"), startedRuleType: "sometimes" }),
          ),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "live" || !enabled.incidents || paid)(
  "on a plan without the integration, create is a typed Forbidden",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Incidents.IncomingEmailIntegration(
            "Gated",
            rules({ name: name("incoming-email-integration-gated") }),
          ),
        ),
      );
      expect(error._tag).toEqual("Forbidden");
      expect(error.message).toEqual(PLAN_REFUSAL);
      // The list is not plan-gated: the refused create left nothing behind.
      const provider = yield* Provider.findProvider(BetterStack.Incidents.IncomingEmailIntegration);
      const left = (yield* provider.list()).filter(
        (integration) => integration.name === name("incoming-email-integration-gated"),
      );
      expect(left).toEqual([]);
      yield* stack.destroy();
    }),
  options,
);
