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
 * the probe below pins the refusal. The routing key is a dummy that belongs
 * to no PagerDuty service, and no incident is ever opened.
 */
const paid = mode === "offline" || process.env.BETTERSTACK_TEST_PAID_INTEGRATIONS === "1";
const run = test.provider.skipIf(!enabled.incidents || !paid);
const PLAN_REFUSAL =
  "You can't add a PagerDuty integration. Please upgrade your account to add PagerDuty webhooks.";

/** The live integration, or `undefined` once it is gone. */
const getIntegration = (id: string) =>
  sdk(Incidents.getIncidentsOutgoingPagerdutyIntegration({ id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

const DUMMY_KEY = "0123456789abcdef0123456789abcdef";
const props = (
  overrides: Partial<BetterStack.Incidents.OutgoingPagerDutyIntegrationProps> = {},
): BetterStack.Incidents.OutgoingPagerDutyIntegrationProps => ({
  name: name("outgoing-pagerduty-integration"),
  key: Redacted.make(DUMMY_KEY),
  severity: "info",
  notifyAlongsidePrimaryResponder: false,
  ...overrides,
});

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create: the routing key stays Redacted in the attributes.
      const created = yield* stack.deploy(
        BetterStack.Incidents.OutgoingPagerDutyIntegration("PagerDuty", props()),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.severity).toEqual("info");
      expect(Redacted.isRedacted(created.key)).toEqual(true);
      expect(Redacted.value(created.key as Redacted.Redacted<string>)).toEqual(DUMMY_KEY);
      expect((yield* getIntegration(created.id))?.name).toEqual(
        name("outgoing-pagerduty-integration"),
      );

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(BetterStack.Incidents.OutgoingPagerDutyIntegration("PagerDuty", props()));
      expect(writes()).toEqual(before);

      // Update in place, the secret key included
      const newKey = "fedcba9876543210fedcba9876543210";
      const updated = yield* stack.deploy(
        BetterStack.Incidents.OutgoingPagerDutyIntegration(
          "PagerDuty",
          props({ severity: "critical", key: Redacted.make(newKey) }),
        ),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getIntegration(created.id);
      expect(live?.severity).toEqual("critical");
      expect(Redacted.value(live?.key as Redacted.Redacted<string>)).toEqual(newKey);

      // list and lookup
      const provider = yield* Provider.findProvider(
        BetterStack.Incidents.OutgoingPagerDutyIntegration,
      );
      expect((yield* provider.list()).map((integration) => integration.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.severity).toEqual("critical");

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
        BetterStack.Incidents.OutgoingPagerDutyIntegration("Generated", props({ name: undefined })),
      );
      expect(created.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      const updated = yield* stack.deploy(
        BetterStack.Incidents.OutgoingPagerDutyIntegration(
          "Generated",
          props({ name: undefined, severity: "warning" }),
        ),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.name).toEqual(created.name);
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId replaces the integration",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Incidents.OutgoingPagerDutyIntegration("Team", props({ teamId: "t1001" })),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.OutgoingPagerDutyIntegration("Team", props({ teamId: "t1002" })),
      );
      expect(first.teamId).toEqual("t1001");
      expect(second.teamId).toEqual("t1002");
      const left = (team: string) =>
        mock
          .all("incidents", "incidents_outgoing_pagerduty_integration")
          .filter((record) => !record.deleted && record.attributes.team_id === team);
      expect(left("t1001")).toEqual([]);
      expect(left("t1002").map((record) => record.id)).toEqual([second.id]);
      yield* stack.destroy();
    }),
  offline,
);

test.provider.skipIf(mode !== "offline")(
  "the JSDoc example deploys",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      process.env.PAGERDUTY_ROUTING_KEY ??= DUMMY_KEY;
      const created = yield* stack.deploy(
        BetterStack.Incidents.OutgoingPagerDutyIntegration("pagerduty", {
          name: "PagerDuty (payments)",
          key: Redacted.make(process.env.PAGERDUTY_ROUTING_KEY ?? ""),
          severity: "critical",
          notifyAlongsidePrimaryResponder: true,
        }),
      );
      expect(created.notifyAlongsidePrimaryResponder).toEqual(true);
      yield* stack.destroy();
    }),
  offline,
);

run(
  "an integration deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const base = props({ name: name("outgoing-pagerduty-integration-oob") });
      const first = yield* stack.deploy(
        BetterStack.Incidents.OutgoingPagerDutyIntegration("PagerDuty", base),
      );
      yield* sdk(Incidents.deleteIncidentsOutgoingPagerdutyIntegration({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.OutgoingPagerDutyIntegration("PagerDuty", {
          ...base,
          severity: "error",
        }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getIntegration(again.id))?.severity).toEqual("error");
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
      const integrationName = name("outgoing-pagerduty-integration-adopt");
      const outside = yield* sdk(
        Incidents.createIncidentsOutgoingPagerdutyIntegration({
          name: integrationName,
          key: Redacted.make(DUMMY_KEY),
          severity: "info",
        }),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.OutgoingPagerDutyIntegration(
          "PagerDuty",
          props({ name: integrationName, severity: "warning" }),
        ),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getIntegration(outside.id))?.severity).toEqual("warning");
      yield* stack.destroy();
      expect(yield* getIntegration(outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "an unknown severity fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Incidents.OutgoingPagerDutyIntegration(
            "Bad",
            props({ name: name("outgoing-pagerduty-integration-bad"), severity: "apocalyptic" }),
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
          BetterStack.Incidents.OutgoingPagerDutyIntegration(
            "Gated",
            props({ name: name("outgoing-pagerduty-integration-gated") }),
          ),
        ),
      );
      expect(error._tag).toEqual("Forbidden");
      expect(error.message).toEqual(PLAN_REFUSAL);
      // The list is not plan-gated: the refused create left nothing behind.
      const provider = yield* Provider.findProvider(
        BetterStack.Incidents.OutgoingPagerDutyIntegration,
      );
      const left = (yield* provider.list()).filter(
        (integration) => integration.name === name("outgoing-pagerduty-integration-gated"),
      );
      expect(left).toEqual([]);
      yield* stack.destroy();
    }),
  options,
);
