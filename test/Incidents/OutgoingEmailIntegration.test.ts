import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

/**
 * Offline only. The API description does not say whether creating an
 * outgoing e-mail integration (or changing its recipients) e-mails the
 * recipients, so no live test creates one, not even with `@example.com`
 * addresses (AGENTS.md: nothing may notify a human).
 */
const run = test.provider.skipIf(mode !== "offline");
const options = { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 };

/** The integration, or `undefined` once it is gone. */
const getIntegration = (id: string) =>
  sdk(Incidents.getIncidentsOutgoingEmailIntegration({ id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen. */
const writes = () => mock.requests().filter((r) => r.method !== "GET").length;

const props = (
  overrides: Partial<BetterStack.Incidents.OutgoingEmailIntegrationProps> = {},
): BetterStack.Incidents.OutgoingEmailIntegrationProps => ({
  name: name("outgoing-email-integration"),
  recipients: [{ email: "status@example.com" }],
  onIncidentStarted: true,
  onIncidentResolved: true,
  onIncidentAcknowledged: false,
  onIncidentReopened: false,
  onIncidentComment: false,
  templates: [
    { incidentStage: "started", subject: "[ACME] $NAME is down", title: null, body: null },
  ],
  ...overrides,
});

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const created = yield* stack.deploy(
        BetterStack.Incidents.OutgoingEmailIntegration("Customer", props()),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.recipients).toEqual([{ email: "status@example.com" }]);
      expect(created.templates?.[0]?.subject).toEqual("[ACME] $NAME is down");
      expect((yield* getIntegration(created.id))?.onIncidentStarted).toEqual(true);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(BetterStack.Incidents.OutgoingEmailIntegration("Customer", props()));
      expect(writes()).toEqual(before);

      // Update in place: the recipients list is replaced; removing templates keeps them
      const updated = yield* stack.deploy(
        BetterStack.Incidents.OutgoingEmailIntegration(
          "Customer",
          props({
            recipients: [{ email: "ops@example.com" }, { email: "cto@example.com" }],
            onIncidentComment: true,
            templates: undefined,
          }),
        ),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getIntegration(created.id);
      expect(live?.recipients?.map((r) => r.email)).toEqual(["ops@example.com", "cto@example.com"]);
      expect(live?.onIncidentComment).toEqual(true);
      expect(live?.templates?.[0]?.subject).toEqual("[ACME] $NAME is down");

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.OutgoingEmailIntegration);
      expect((yield* provider.list()).map((integration) => integration.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.onIncidentComment).toEqual(true);

      yield* stack.destroy();
      expect(yield* getIntegration(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "the JSDoc example deploys, with a generated name kept across updates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(
        BetterStack.Incidents.OutgoingEmailIntegration("customer-updates", {
          name: "ACME status e-mails",
          recipients: [{ email: "oncall@acme.example" }],
          onIncidentStarted: true,
          onIncidentResolved: true,
          onIncidentAcknowledged: false,
          onIncidentReopened: false,
          onIncidentComment: false,
          templates: [
            { incidentStage: "started", subject: "[ACME] $NAME is down", title: null, body: null },
          ],
        }),
      );
      expect(created.name).toEqual("ACME status e-mails");
      const generated = yield* stack.deploy(
        BetterStack.Incidents.OutgoingEmailIntegration("Generated", props({ name: undefined })),
      );
      const again = yield* stack.deploy(
        BetterStack.Incidents.OutgoingEmailIntegration(
          "Generated",
          props({ name: undefined, onIncidentComment: true }),
        ),
      );
      expect(generated.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      expect(again.id).toEqual(generated.id);
      expect(again.name).toEqual(generated.name);
      yield* stack.destroy();
    }),
  options,
);

run(
  "changing teamId replaces the integration",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Incidents.OutgoingEmailIntegration("Team", props({ teamId: "t1001" })),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.OutgoingEmailIntegration("Team", props({ teamId: "t1002" })),
      );
      expect(first.teamId).toEqual("t1001");
      expect(second.teamId).toEqual("t1002");
      const left = (team: string) =>
        mock
          .all("incidents", "incidents_outgoing_email_integration")
          .filter((record) => !record.deleted && record.attributes.team_id === team);
      expect(left("t1001")).toEqual([]);
      expect(left("t1002").map((record) => record.id)).toEqual([second.id]);
      yield* stack.destroy();
    }),
  options,
);

run(
  "an integration deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const base = props({ name: name("outgoing-email-integration-oob") });
      const first = yield* stack.deploy(
        BetterStack.Incidents.OutgoingEmailIntegration("Customer", base),
      );
      yield* sdk(Incidents.deleteIncidentsOutgoingEmailIntegration({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.OutgoingEmailIntegration("Customer", {
          ...base,
          onIncidentReopened: true,
        }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getIntegration(again.id))?.onIncidentReopened).toEqual(true);
      yield* stack.destroy();
      expect(yield* getIntegration(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(mode !== "offline")(
  "an existing integration with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const integrationName = name("outgoing-email-integration-adopt");
      const outside = yield* sdk(
        Incidents.createIncidentsOutgoingEmailIntegration({
          name: integrationName,
          recipients: [{ email: "status@example.com" }],
        }),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.OutgoingEmailIntegration(
          "Customer",
          props({ name: integrationName, onIncidentComment: true }),
        ),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getIntegration(outside.id))?.onIncidentComment).toEqual(true);
      yield* stack.destroy();
      expect(yield* getIntegration(outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "an unknown template stage fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Incidents.OutgoingEmailIntegration(
            "Bad",
            props({
              name: name("outgoing-email-integration-bad"),
              templates: [{ incidentStage: "escalated", subject: "x" }],
            }),
          ),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);
