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
 * the probe below pins the refusal. The URL is on example.com and every
 * event toggle is off, so nothing could be sent anywhere that matters.
 */
const paid = mode === "offline" || process.env.BETTERSTACK_TEST_PAID_INTEGRATIONS === "1";
const run = test.provider.skipIf(!enabled.incidents || !paid);
const PLAN_REFUSAL =
  "Cannot add outgoing webhook. Please upgrade your account to create an outgoing webhook.";

/** The live integration, or `undefined` once it is gone. */
const getIntegration = (id: string) =>
  sdk(Incidents.getIncidentsOutgoingWebhookIntegration({ id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

const silent = {
  onIncidentStarted: false,
  onIncidentAcknowledged: false,
  onIncidentResolved: false,
  onIncidentReopened: false,
  onIncidentComment: false,
  notifyAlongsidePrimaryResponder: false,
};

const props = (
  overrides: Partial<BetterStack.Incidents.OutgoingWebhookIntegrationProps> = {},
): BetterStack.Incidents.OutgoingWebhookIntegrationProps => ({
  name: name("outgoing-webhook-integration"),
  url: "https://example.com/alchemy-test/outgoing-webhook",
  triggerType: "incident_change",
  ...silent,
  customWebhookTemplateAttributes: {
    httpMethod: "post",
    headersTemplate: [{ name: "Content-Type", value: "application/json" }],
    bodyTemplate: '{"incident":"$INCIDENT_ID"}',
    authUsername: "better-stack",
    authPassword: Redacted.make("not-a-real-password"),
  },
  ...overrides,
});

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const created = yield* stack.deploy(
        BetterStack.Incidents.OutgoingWebhookIntegration("Hook", props()),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.triggerType).toEqual("incident_change");
      expect(created.url).toEqual("https://example.com/alchemy-test/outgoing-webhook");
      // The template is write-only: never in the attributes, only its id.
      expect("customWebhookTemplateAttributes" in created).toEqual(false);
      expect("relationships" in created).toEqual(false);

      // No-op redeploy (write-only template included): no write reaches the API
      const before = writes();
      yield* stack.deploy(BetterStack.Incidents.OutgoingWebhookIntegration("Hook", props()));
      expect(writes()).toEqual(before);

      // Update in place: URL and a toggle
      const updated = yield* stack.deploy(
        BetterStack.Incidents.OutgoingWebhookIntegration(
          "Hook",
          props({
            url: "https://example.com/alchemy-test/outgoing-webhook-2",
            onIncidentComment: true,
            paused: true,
          }),
        ),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getIntegration(created.id);
      expect(live?.paused).toEqual(true);
      expect(live?.url).toEqual("https://example.com/alchemy-test/outgoing-webhook-2");
      expect(live?.onIncidentComment).toEqual(true);

      // list and lookup
      const provider = yield* Provider.findProvider(
        BetterStack.Incidents.OutgoingWebhookIntegration,
      );
      expect((yield* provider.list()).map((integration) => integration.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.onIncidentComment).toEqual(true);

      yield* stack.destroy();
      expect(yield* getIntegration(created.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "a template change edits the saved template in place (its id is sent)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const base = props({ name: name("outgoing-webhook-integration-template") });
      const created = yield* stack.deploy(
        BetterStack.Incidents.OutgoingWebhookIntegration("Template", base),
      );
      // Better Stack saves the template and links it as a JSON:API relationship
      // (`relationships.custom_webhook_template`, the template under `included`).
      const templateId = created.customWebhookTemplateId;
      expect(templateId).toEqual(expect.any(String));
      const since = mock.mark();
      const updated = yield* stack.deploy(
        BetterStack.Incidents.OutgoingWebhookIntegration("Template", {
          ...base,
          customWebhookTemplateAttributes: {
            ...base.customWebhookTemplateAttributes,
            bodyTemplate: '{"incident":"$INCIDENT_ID","cause":"$CAUSE"}',
          },
        }),
      );
      const patches = mock.requests({ since }).filter((r) => r.method === "PATCH");
      expect(patches.length).toEqual(1);
      const sent = (patches[0]!.body as Record<string, any>).custom_webhook_template_attributes;
      expect(sent.id).toEqual(templateId);
      expect(sent.body_template).toEqual('{"incident":"$INCIDENT_ID","cause":"$CAUSE"}');
      expect(updated.customWebhookTemplateId).toEqual(templateId);
      yield* stack.destroy();
    }),
  offline,
);

test.provider.skipIf(mode !== "offline")(
  "changing triggerType or teamId replaces the integration",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Incidents.OutgoingWebhookIntegration("Replace", props({ teamId: "t1001" })),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.OutgoingWebhookIntegration(
          "Replace",
          props({ teamId: "t1001", triggerType: "on_call_change" }),
        ),
      );
      expect(second.triggerType).toEqual("on_call_change");
      const left = (team: string) =>
        mock
          .all("incidents", "incidents_outgoing_webhook_integration")
          .filter((record) => !record.deleted && record.attributes.team_id === team);
      expect(left("t1001").map((record) => record.id)).toEqual([second.id]);
      expect(left("t1001").map((record) => record.id)).not.toContain(first.id);
      const third = yield* stack.deploy(
        BetterStack.Incidents.OutgoingWebhookIntegration(
          "Replace",
          props({ teamId: "t1002", triggerType: "on_call_change" }),
        ),
      );
      expect(third.teamId).toEqual("t1002");
      expect(left("t1001")).toEqual([]);
      yield* stack.destroy();
    }),
  offline,
);

test.provider.skipIf(mode !== "offline")(
  "the JSDoc examples deploy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { opsHook, onCall } = yield* stack.deploy(
        Effect.gen(function* () {
          const opsHook = yield* BetterStack.Incidents.OutgoingWebhookIntegration("ops-hook", {
            name: "Incidents to ops tooling",
            url: "https://ops.example.com/hooks/better-stack",
            triggerType: "incident_change",
            onIncidentStarted: true,
            onIncidentResolved: true,
            onIncidentAcknowledged: false,
            onIncidentReopened: false,
            onIncidentComment: false,
            customWebhookTemplateAttributes: {
              httpMethod: "post",
              headersTemplate: [{ name: "Content-Type", value: "application/json" }],
              bodyTemplate: '{"incident":"$INCIDENT_ID","status":"$STATUS","cause":"$CAUSE"}',
              authUsername: "better-stack",
              authPassword: Redacted.make(process.env.OPS_HOOK_PASSWORD ?? ""),
            },
          });
          const onCall = yield* BetterStack.Incidents.OutgoingWebhookIntegration("on-call", {
            url: "https://bot.example.com/on-call",
            triggerType: "on_call_change",
          });
          return { opsHook, onCall };
        }),
      );
      expect(opsHook.onIncidentStarted).toEqual(true);
      expect(onCall.triggerType).toEqual("on_call_change");
      yield* stack.destroy();
    }),
  offline,
);

run(
  "an integration deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const base = props({ name: name("outgoing-webhook-integration-oob") });
      const first = yield* stack.deploy(
        BetterStack.Incidents.OutgoingWebhookIntegration("Hook", base),
      );
      yield* sdk(Incidents.deleteIncidentsOutgoingWebhookIntegration({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.OutgoingWebhookIntegration("Hook", {
          ...base,
          metadataApiVersion: "v2",
        }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getIntegration(again.id))?.metadataApiVersion).toEqual("v2");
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
      const integrationName = name("outgoing-webhook-integration-adopt");
      const outside = yield* sdk(
        Incidents.createIncidentsOutgoingWebhookIntegration({
          name: integrationName,
          url: "https://example.com/alchemy-test/outgoing-webhook-adopt",
          triggerType: "incident_change",
          ...silent,
        }),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.OutgoingWebhookIntegration(
          "Hook",
          props({
            name: integrationName,
            url: "https://example.com/alchemy-test/outgoing-webhook-adopted",
          }),
        ),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getIntegration(outside.id))?.url).toEqual(
        "https://example.com/alchemy-test/outgoing-webhook-adopted",
      );
      yield* stack.destroy();
      expect(yield* getIntegration(outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "an unknown triggerType fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Incidents.OutgoingWebhookIntegration(
            "Bad",
            props({ name: name("outgoing-webhook-integration-bad"), triggerType: "deploy_change" }),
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
          BetterStack.Incidents.OutgoingWebhookIntegration(
            "Gated",
            props({ name: name("outgoing-webhook-integration-gated") }),
          ),
        ),
      );
      expect(error._tag).toEqual("Forbidden");
      expect(error.message).toEqual(PLAN_REFUSAL);
      // The list is not plan-gated: the refused create left nothing behind.
      const provider = yield* Provider.findProvider(
        BetterStack.Incidents.OutgoingWebhookIntegration,
      );
      const left = (yield* provider.list()).filter(
        (integration) => integration.name === name("outgoing-webhook-integration-gated"),
      );
      expect(left).toEqual([]);
      yield* stack.destroy();
    }),
  options,
);
