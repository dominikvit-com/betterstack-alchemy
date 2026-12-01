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
 * the probe below pins the refusal. The URL points at example.com, which
 * reaches nobody, and no incident is ever opened.
 */
const paid = mode === "offline" || process.env.BETTERSTACK_TEST_PAID_INTEGRATIONS === "1";
const run = test.provider.skipIf(!enabled.incidents || !paid);
const PLAN_REFUSAL =
  "You can't add a Splunk OnCall integration. Please upgrade your account to add Splunk OnCall webhooks.";

/** The live integration, or `undefined` once it is gone. */
const getIntegration = (id: string) =>
  sdk(Incidents.getIncidentsSplunkOnCallIntegration({ id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

const DUMMY_URL = "https://example.com/alchemy-test/splunk-on-call/routing-key";
const props = (
  overrides: Partial<BetterStack.Incidents.SplunkOnCallIntegrationProps> = {},
): BetterStack.Incidents.SplunkOnCallIntegrationProps => ({
  name: name("splunk-on-call-integration"),
  url: Redacted.make(DUMMY_URL),
  notifyAlongsidePrimaryResponder: false,
  ...overrides,
});

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create: the endpoint URL (it carries the API key) stays Redacted.
      const created = yield* stack.deploy(
        BetterStack.Incidents.SplunkOnCallIntegration("PagerDuty", props()),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.notifyAlongsidePrimaryResponder).toEqual(false);
      expect(Redacted.isRedacted(created.url)).toEqual(true);
      expect(Redacted.value(created.url as Redacted.Redacted<string>)).toEqual(DUMMY_URL);
      expect((yield* getIntegration(created.id))?.name).toEqual(name("splunk-on-call-integration"));

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(BetterStack.Incidents.SplunkOnCallIntegration("PagerDuty", props()));
      expect(writes()).toEqual(before);

      // Update in place, the secret URL included
      const newUrl = `${DUMMY_URL}-2`;
      const updated = yield* stack.deploy(
        BetterStack.Incidents.SplunkOnCallIntegration(
          "PagerDuty",
          props({ notifyAlongsidePrimaryResponder: true, url: Redacted.make(newUrl) }),
        ),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getIntegration(created.id);
      expect(live?.notifyAlongsidePrimaryResponder).toEqual(true);
      expect(Redacted.value(live?.url as Redacted.Redacted<string>)).toEqual(newUrl);

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.SplunkOnCallIntegration);
      expect((yield* provider.list()).map((integration) => integration.id)).toContain(created.id);
      expect(
        (yield* provider.lookup!({ id: created.id }))?.notifyAlongsidePrimaryResponder,
      ).toEqual(true);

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
        BetterStack.Incidents.SplunkOnCallIntegration("Generated", props({ name: undefined })),
      );
      expect(created.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      const updated = yield* stack.deploy(
        BetterStack.Incidents.SplunkOnCallIntegration(
          "Generated",
          props({ name: undefined, notifyAlongsidePrimaryResponder: true }),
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
        BetterStack.Incidents.SplunkOnCallIntegration("Team", props({ teamId: "t1001" })),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.SplunkOnCallIntegration("Team", props({ teamId: "t1002" })),
      );
      expect(first.teamId).toEqual("t1001");
      expect(second.teamId).toEqual("t1002");
      const left = (team: string) =>
        mock
          .all("incidents", "incidents_splunk_on_call_integration")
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
      process.env.SPLUNK_ON_CALL_URL ??= DUMMY_URL;
      const created = yield* stack.deploy(
        BetterStack.Incidents.SplunkOnCallIntegration("victorops", {
          name: "Splunk On-Call",
          url: Redacted.make(process.env.SPLUNK_ON_CALL_URL ?? ""),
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
      const base = props({ name: name("splunk-on-call-integration-oob") });
      const first = yield* stack.deploy(
        BetterStack.Incidents.SplunkOnCallIntegration("PagerDuty", base),
      );
      yield* sdk(Incidents.deleteIncidentsSplunkOnCallIntegration({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.SplunkOnCallIntegration("PagerDuty", {
          ...base,
          notifyAlongsidePrimaryResponder: true,
        }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getIntegration(again.id))?.notifyAlongsidePrimaryResponder).toEqual(true);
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
      const integrationName = name("splunk-on-call-integration-adopt");
      const outside = yield* sdk(
        Incidents.createIncidentsSplunkOnCallIntegration({
          name: integrationName,
          url: Redacted.make(DUMMY_URL),
        }),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.SplunkOnCallIntegration(
          "PagerDuty",
          props({ name: integrationName, notifyAlongsidePrimaryResponder: true }),
        ),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getIntegration(outside.id))?.notifyAlongsidePrimaryResponder).toEqual(true);
      yield* stack.destroy();
      expect(yield* getIntegration(outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "a URL that is not a URL fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The spec has no format for `url`: steer the mock; the live API validates it.
      if (mode === "offline") {
        mock.failNext(
          { operationId: "create_incidents_splunk_on_call_integration" },
          { status: 422 },
        );
      }
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Incidents.SplunkOnCallIntegration(
            "Bad",
            props({
              name: name("splunk-on-call-integration-bad"),
              url: Redacted.make("not a url"),
            }),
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
          BetterStack.Incidents.SplunkOnCallIntegration(
            "Gated",
            props({ name: name("splunk-on-call-integration-gated") }),
          ),
        ),
      );
      expect(error._tag).toEqual("Forbidden");
      expect(error.message).toEqual(PLAN_REFUSAL);
      // The list is not plan-gated: the refused create left nothing behind.
      const provider = yield* Provider.findProvider(BetterStack.Incidents.SplunkOnCallIntegration);
      const left = (yield* provider.list()).filter(
        (integration) => integration.name === name("splunk-on-call-integration-gated"),
      );
      expect(left).toEqual([]);
      yield* stack.destroy();
    }),
  options,
);
