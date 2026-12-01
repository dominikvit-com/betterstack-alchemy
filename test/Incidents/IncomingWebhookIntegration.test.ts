import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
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
 * the probe below pins the refusal. Live runs never send a request to the URL.
 */
const paid = mode === "offline" || process.env.BETTERSTACK_TEST_PAID_INTEGRATIONS === "1";
const run = test.provider.skipIf(!enabled.incidents || !paid);
const PLAN_REFUSAL =
  "Cannot add incoming webhook. Please upgrade your account to create incidents via incoming webhooks.";

/** The live integration, or `undefined` once it is gone. */
const getIntegration = (id: string) =>
  sdk(Incidents.getIncidentsIncomingWebhookIntegration({ id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** Nobody is alerted: no channel on, no escalation policy (live rule). */
const quiet = { call: false, sms: false, email: false, push: false, criticalAlert: false };

// Shared shapes from integrationFields.ts (the JSDoc examples).
const cause: AlertField = {
  fieldTarget: "json",
  targetField: "message",
  matchType: "match_everything",
};
const firing: AlertRule = {
  ruleTarget: "json",
  targetField: "status",
  matchType: "equals",
  content: "firing",
};

const rules = (overrides: Partial<BetterStack.Incidents.IncomingWebhookIntegrationProps> = {}) => ({
  name: name("incoming-webhook-integration"),
  paused: true,
  ...quiet,
  startedRuleType: "any" as const,
  startedRules: [firing],
  causeField: cause,
  titleField: { fieldTarget: "json", targetField: "title", matchType: "match_everything" },
  ...overrides,
});

// The JSDoc example: the request a CI job sends.
const request = (url: string) =>
  new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      status: "firing",
      alert: { id: "deploy-42" },
      title: "Deploy failed",
      message: "…",
    }),
  });

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create: the URL to send requests to is a Redacted attribute.
      const created = yield* stack.deploy(
        BetterStack.Incidents.IncomingWebhookIntegration("Hook", rules()),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.startedRuleType).toEqual("any");
      expect(created.startedRules).toEqual([firing]);
      expect(created.causeField?.targetField).toEqual("message");
      expect(Redacted.isRedacted(created.url)).toEqual(true);
      const webhookUrl = created.url as Redacted.Redacted<string>;
      const url = Redacted.value(webhookUrl);
      expect(url).toMatch(/^https:\/\//);
      // Built, never sent.
      expect(request(Redacted.value(webhookUrl)).url).toEqual(url);
      expect((yield* getIntegration(created.id))?.titleField?.targetField).toEqual("title");

      // No-op redeploy (rules and fields included): no write reaches the API
      const before = writes();
      yield* stack.deploy(BetterStack.Incidents.IncomingWebhookIntegration("Hook", rules()));
      expect(writes()).toEqual(before);

      // Update in place: resolve by rule, with alert id fields; drop titleField (cleared with null)
      const alertId: AlertField = {
        fieldTarget: "json",
        targetField: "alert.id",
        matchType: "match_everything",
      };
      const resolved: AlertRule = { ...firing, content: "resolved" };
      const updated = yield* stack.deploy(
        BetterStack.Incidents.IncomingWebhookIntegration(
          "Hook",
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
      expect(Redacted.value(updated.url as Redacted.Redacted<string>)).toEqual(url);
      const live = yield* getIntegration(created.id);
      expect(live?.resolvedRuleType).toEqual("any");
      expect(live?.resolvedRules).toMatchObject([resolved]);
      expect(live?.startedAlertIdField?.targetField).toEqual("alert.id");
      expect(live?.titleField).toBeNull();

      // list and lookup
      const provider = yield* Provider.findProvider(
        BetterStack.Incidents.IncomingWebhookIntegration,
      );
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
      const hook = yield* stack.deploy(
        Effect.gen(function* () {
          const alertId: AlertField = {
            fieldTarget: "json",
            targetField: "alert.id",
            matchType: "match_everything",
          };
          const hook = yield* BetterStack.Incidents.IncomingWebhookIntegration("alerts", {
            name: name("incoming-webhook-integration-example"),
            startedRuleType: "any",
            startedRules: [
              { ruleTarget: "json", targetField: "status", matchType: "equals", content: "firing" },
            ],
            resolvedRuleType: "any",
            resolvedRules: [
              {
                ruleTarget: "json",
                targetField: "status",
                matchType: "equals",
                content: "resolved",
              },
            ],
            startedAlertIdField: alertId,
            resolvedAlertIdField: alertId,
            causeField: {
              fieldTarget: "json",
              targetField: "message",
              matchType: "match_everything",
            },
            titleField: {
              fieldTarget: "json",
              targetField: "title",
              matchType: "match_everything",
            },
          });
          return hook;
        }),
      );
      expect(hook.resolvedAlertIdField?.targetField).toEqual("alert.id");
      yield* stack.destroy();
      expect(yield* getIntegration(hook.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "how the API echoes rules and fields is not a change: an update sends only what changed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = rules({ name: name("incoming-webhook-integration-echo") });
      const created = yield* stack.deploy(
        BetterStack.Incidents.IncomingWebhookIntegration("Echo", props),
      );
      // The API returns every member of a field, with `null`s and its role
      // (and timestamps on every rule, which the mock already adds).
      mock.update("incidents", "incidents_incoming_webhook_integration", created.id, {
        cause_field: {
          name: null,
          special_type: "cause",
          field_target: "json",
          target_field: "message",
          match_type: "match_everything",
          content: null,
          content_before: null,
          content_after: null,
        },
      });
      const since = mock.mark();
      const updated = yield* stack.deploy(
        BetterStack.Incidents.IncomingWebhookIntegration("Echo", { ...props, teamWait: 60 }),
      );
      const patches = mock.requests({ since }).filter((r) => r.method === "PATCH");
      expect(patches.map((r) => r.body)).toEqual([{ team_wait: 60 }]);
      // The attributes read like the props.
      expect(updated.causeField).toEqual(cause);
      expect(updated.startedRules).toEqual([firing]);
      yield* stack.destroy();
    }),
  offline,
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId replaces the integration",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Incidents.IncomingWebhookIntegration("Team", { teamId: "t1001" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.IncomingWebhookIntegration("Team", { teamId: "t1002" }),
      );
      expect(first.teamId).toEqual("t1001");
      expect(second.teamId).toEqual("t1002");
      const left = (team: string) =>
        mock
          .all("incidents", "incidents_incoming_webhook_integration")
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
        Incidents.createEscalationPolicy({ name: name("incoming-webhook-integration-policy") }),
      );
      const policyId = String(policy.id);
      const created = yield* stack.deploy(
        BetterStack.Incidents.IncomingWebhookIntegration("Escalating", {
          escalationPolicyId: policyId,
        }),
      );
      expect(created.escalationPolicyId).toEqual(policyId);
      yield* stack.deploy(BetterStack.Incidents.IncomingWebhookIntegration("Escalating", {}));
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
      const props = rules({ name: name("incoming-webhook-integration-oob") });
      const first = yield* stack.deploy(
        BetterStack.Incidents.IncomingWebhookIntegration("Hook", props),
      );
      yield* sdk(Incidents.deleteIncidentsIncomingWebhookIntegration({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.IncomingWebhookIntegration("Hook", { ...props, teamWait: 120 }),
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
      const integrationName = name("incoming-webhook-integration-adopt");
      const outside = yield* sdk(
        Incidents.createIncidentsIncomingWebhookIntegration({
          name: integrationName,
          paused: true,
          ...quiet,
        }),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.IncomingWebhookIntegration("Hook", rules({ name: integrationName })),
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
          BetterStack.Incidents.IncomingWebhookIntegration(
            "Bad",
            rules({ name: name("incoming-webhook-integration-bad"), startedRuleType: "sometimes" }),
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
          BetterStack.Incidents.IncomingWebhookIntegration(
            "Gated",
            rules({ name: name("incoming-webhook-integration-gated") }),
          ),
        ),
      );
      expect(error._tag).toEqual("Forbidden");
      expect(error.message).toEqual(PLAN_REFUSAL);
      // The list is not plan-gated: the refused create left nothing behind.
      const provider = yield* Provider.findProvider(
        BetterStack.Incidents.IncomingWebhookIntegration,
      );
      const left = (yield* provider.list()).filter(
        (integration) => integration.name === name("incoming-webhook-integration-gated"),
      );
      expect(left).toEqual([]);
      yield* stack.destroy();
    }),
  options,
);
