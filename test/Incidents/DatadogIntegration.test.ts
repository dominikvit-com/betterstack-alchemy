import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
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
 * the probe below pins the refusal.
 */
const paid = mode === "offline" || process.env.BETTERSTACK_TEST_PAID_INTEGRATIONS === "1";
const run = test.provider.skipIf(!enabled.incidents || !paid);
const PLAN_REFUSAL =
  "You can't add a Datadog webhook. Please upgrade your account to add Datadog webhooks.";

/** The live integration, or `undefined` once it is gone. */
const getIntegration = (id: string) =>
  sdk(Incidents.getIncidentsDatadogIntegration({ id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** Nobody is alerted: no channel on, no escalation policy (live rule). */
const quiet = { call: false, sms: false, email: false, push: false, criticalAlert: false };

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const integrationName = name("datadog-integration");

      // Create: the webhook URL to paste into Datadog is a Redacted attribute.
      const created = yield* stack.deploy(
        BetterStack.Incidents.DatadogIntegration("Integration", {
          name: integrationName,
          paused: true,
          ...quiet,
        }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(integrationName);
      expect(created.paused).toEqual(true);
      expect(Redacted.isRedacted(created.webhookUrl)).toEqual(true);
      const webhookUrl = created.webhookUrl as Redacted.Redacted<string>;
      const url = Redacted.value(webhookUrl);
      expect(url).toMatch(/^https:\/\//);
      expect((yield* getIntegration(created.id))?.name).toEqual(integrationName);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(
        BetterStack.Incidents.DatadogIntegration("Integration", {
          name: integrationName,
          paused: true,
          ...quiet,
        }),
      );
      expect(writes()).toEqual(before);

      // Update in place: same id, same webhook URL; teamWait set
      const renamed = `${integrationName}-renamed`;
      const updated = yield* stack.deploy(
        BetterStack.Incidents.DatadogIntegration("Integration", {
          name: renamed,
          paused: true,
          teamWait: 300,
          alertingRule: "alert_and_warn",
          ...quiet,
        }),
      );
      expect(updated.id).toEqual(created.id);
      expect(Redacted.value(updated.webhookUrl as Redacted.Redacted<string>)).toEqual(url);
      const live = yield* getIntegration(created.id);
      expect(live?.name).toEqual(renamed);
      expect(live?.teamWait).toEqual(300);
      expect(live?.alertingRule).toEqual("alert_and_warn");

      // Removing teamWait clears it with null
      yield* stack.deploy(
        BetterStack.Incidents.DatadogIntegration("Integration", {
          name: renamed,
          paused: true,
          ...quiet,
        }),
      );
      expect((yield* getIntegration(created.id))?.teamWait).toBeNull();

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.DatadogIntegration);
      expect((yield* provider.list()).map((integration) => integration.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.name).toEqual(renamed);

      // Delete
      yield* stack.destroy();
      expect(yield* getIntegration(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "a generated name is kept across updates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(
        BetterStack.Incidents.DatadogIntegration("Generated", { paused: true, ...quiet }),
      );
      expect(created.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      const updated = yield* stack.deploy(
        BetterStack.Incidents.DatadogIntegration("Generated", {
          paused: true,
          ...quiet,
          teamWait: 60,
        }),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.name).toEqual(created.name);
      yield* stack.destroy();
      expect(yield* getIntegration(created.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "alertingRule updates in place (JSDoc example)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(BetterStack.Incidents.DatadogIntegration("warnings", {}));
      const second = yield* stack.deploy(
        BetterStack.Incidents.DatadogIntegration("warnings", { alertingRule: "alert_and_warn" }),
      );
      expect(second.id).toEqual(first.id);
      expect(second.alertingRule).toEqual("alert_and_warn");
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
        BetterStack.Incidents.DatadogIntegration("Team", { teamId: "t1001", paused: true }),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.DatadogIntegration("Team", { teamId: "t1002", paused: true }),
      );
      expect(second.teamId).toEqual("t1002");
      // Ids are per team in the mock: check by team that the first one is gone.
      const left = (team: string) =>
        mock
          .all("incidents", "incidents_datadog_integration")
          .filter((record) => !record.deleted && record.attributes.team_id === team);
      expect(left("t1001")).toEqual([]);
      expect(left("t1002").map((record) => record.id)).toEqual([second.id]);
      expect(first.teamId).toEqual("t1001");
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
        Incidents.createEscalationPolicy({ name: name("datadog-integration-policy") }),
      );
      const policyId = String(policy.id);
      // The JSDoc example: the webhook URL as a stack output.
      const { webhookUrl } = yield* stack.deploy(
        Effect.gen(function* () {
          const integration = yield* BetterStack.Incidents.DatadogIntegration("alerts", {
            escalationPolicyId: policyId,
          });
          return { webhookUrl: integration.webhookUrl };
        }),
      );
      expect(Redacted.isRedacted(webhookUrl)).toEqual(true);
      const provider = yield* Provider.findProvider(BetterStack.Incidents.DatadogIntegration);
      const [created] = (yield* provider.list()).filter(
        (integration) => integration.escalationPolicyId === policyId,
      );
      expect(created).toBeDefined();
      yield* stack.deploy(BetterStack.Incidents.DatadogIntegration("alerts", {}));
      expect((yield* getIntegration(created!.id))?.escalationPolicyId).toBeNull();
      yield* stack.destroy();
      expect(yield* getIntegration(created!.id)).toBeUndefined();
      yield* sdk(Incidents.deleteEscalationPolicy({ id: policyId }));
    }),
  offline,
);

run(
  "an integration deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const integrationName = name("datadog-integration-oob");
      const first = yield* stack.deploy(
        BetterStack.Incidents.DatadogIntegration("Integration", {
          name: integrationName,
          paused: true,
          ...quiet,
        }),
      );
      yield* sdk(Incidents.deleteIncidentsDatadogIntegration({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.DatadogIntegration("Integration", {
          name: integrationName,
          paused: true,
          ...quiet,
          teamWait: 120,
        }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getIntegration(again.id))?.teamWait).toEqual(120);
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
      const integrationName = name("datadog-integration-adopt");
      const outside = yield* sdk(
        Incidents.createIncidentsDatadogIntegration({
          name: integrationName,
          paused: true,
          ...quiet,
        }),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.DatadogIntegration("Integration", {
          name: integrationName,
          paused: true,
          ...quiet,
          teamWait: 600,
        }),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getIntegration(outside.id))?.teamWait).toEqual(600);
      yield* stack.destroy();
      expect(yield* getIntegration(outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "an unknown alertingRule fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Incidents.DatadogIntegration("Bad", {
            name: name("datadog-integration-bad"),
            paused: true,
            ...quiet,
            alertingRule: "page_everyone",
          }),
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
          BetterStack.Incidents.DatadogIntegration("Gated", {
            name: name("datadog-integration-gated"),
            paused: true,
            ...quiet,
          }),
        ),
      );
      expect(error._tag).toEqual("Forbidden");
      expect(error.message).toEqual(PLAN_REFUSAL);
      // The list is not plan-gated: the refused create left nothing behind.
      const provider = yield* Provider.findProvider(BetterStack.Incidents.DatadogIntegration);
      const left = (yield* provider.list()).filter(
        (integration) => integration.name === name("datadog-integration-gated"),
      );
      expect(left).toEqual([]);
      yield* stack.destroy();
    }),
  options,
);
