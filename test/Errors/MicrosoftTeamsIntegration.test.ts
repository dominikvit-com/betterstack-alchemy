import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as BetterStack from "../../src/index.ts";
import * as Errors from "../../src/sdk/services/errors.ts";
import { mock, mode, name, providers, sdk } from "../support/index.ts";

/*
 * Offline only: the API cannot create a Microsoft Teams integration (it is connected
 * in the web app), and the live team has none connected.
 * Integrations are seeded into the mock as if connected in the UI.
 */
const { test } = Test.make({ providers: providers() });
const run = test.provider.skipIf(mode !== "offline");
const options = { tags: ["provider:betterstack:errors", "unit"], timeout: 60_000 };

const notifications = {
  spikes: true,
  spikeProtection: true,
  newReleases: false,
  newErrors: true,
  occurrenceMilestones: true,
  occurrenceThreshold: false,
  automaticallyReopened: true,
  affectedUsersThreshold: false,
};

/** A Microsoft Teams integration as connected in the web app (wire attributes). */
const seed = (channel: string) =>
  mock.seed("errors", "Errors.MicrosoftTeamsIntegration", {
    microsoft_teams_team_name: "Acme",
    microsoft_teams_channel_name: channel,
    routes: [],
    tag_filter: [],
    notifications: {
      spikes: true,
      spike_protection: true,
      new_releases: true,
      new_errors: true,
      occurrence_milestones: true,
      occurrence_threshold: false,
      automatically_reopened: true,
      affected_users_threshold: false,
    },
    occurrence_threshold_count: 10,
    occurrence_threshold_interval: "minute",
    affected_users_threshold_count: 10,
  }).id;

const get = (id: string) => sdk(Errors.getErrorsMicrosoftTeamsIntegration({ id }));

const writes = () => mock.requests().filter((r) => r.method !== "GET").length;

run(
  "takes over a connected integration, converges it, no-ops, and forgets it on destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const id = seed("#errors");

      // Take over and apply the declared settings, application ids as strings.
      const props = <Id>(applicationId: Id) => ({
        integrationId: id,
        routes: [
          {
            applications: [{ applicationId, environments: ["production"] }],
            channels: [{ id: "19:abc@thread.tacv2" }],
          },
        ],
        notifications,
        occurrenceThresholdCount: 50,
      });
      const { app, integration } = yield* stack.deploy(
        Effect.gen(function* () {
          const app = yield* BetterStack.Errors.Application("api-errors", {
            name: name("microsoft-teams-integration-app"),
            platform: "bun_errors",
          });
          const integration = yield* BetterStack.Errors.MicrosoftTeamsIntegration(
            "slack",
            props(app.id),
          );
          return { app, integration };
        }),
      );
      expect(integration.id).toEqual(id);
      expect(integration.microsoftTeamsChannelName).toEqual("#errors");
      expect(integration.routes).toEqual([
        {
          applications: [{ applicationId: app.id, environments: ["production"] }],
          channels: [{ id: "19:abc@thread.tacv2" }],
        },
      ]);
      const live = yield* get(id);
      expect(live.routes?.[0]?.channels?.[0]?.id).toEqual("19:abc@thread.tacv2");
      expect(live.occurrenceThresholdCount).toEqual(50);
      expect(live.notifications?.newReleases).toEqual(false);
      // The wire carries the application id as a string in the request.
      const patch = mock
        .requests({ operationId: "update_errors_microsoft_teams_integration" })
        .at(-1);
      expect((patch!.body as { routes: unknown }).routes).toEqual([
        {
          applications: [{ application_id: app.id, environments: ["production"] }],
          channels: [{ id: "19:abc@thread.tacv2" }],
        },
      ]);

      // The API answers integer application ids and names each channel; the
      // request sends strings and ids only. Make the mock answer like the API.
      mock.update("errors", "Errors.MicrosoftTeamsIntegration", id, {
        routes: [
          {
            applications: [{ application_id: Number(app.id), environments: ["production"] }],
            channels: [{ id: "19:abc@thread.tacv2", name: "errors" }],
          },
        ],
      });
      // No-op redeploy: those answers compare equal to what was sent.
      const before = writes();
      yield* stack.deploy(
        Effect.gen(function* () {
          const app = yield* BetterStack.Errors.Application("api-errors", {
            name: name("microsoft-teams-integration-app"),
            platform: "bun_errors",
          });
          return yield* BetterStack.Errors.MicrosoftTeamsIntegration("slack", props(app.id));
        }),
      );
      expect(writes()).toEqual(before);

      // Update in place
      const updated = yield* stack.deploy(
        Effect.gen(function* () {
          const app = yield* BetterStack.Errors.Application("api-errors", {
            name: name("microsoft-teams-integration-app"),
            platform: "bun_errors",
          });
          return yield* BetterStack.Errors.MicrosoftTeamsIntegration("slack", {
            ...props(app.id),
            occurrenceThresholdCount: 75,
            affectedUsersThresholdCount: 5,
          });
        }),
      );
      expect(updated.id).toEqual(id);
      expect((yield* get(id)).occurrenceThresholdCount).toEqual(75);
      expect((yield* get(id)).affectedUsersThresholdCount).toEqual(5);

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Errors.MicrosoftTeamsIntegration);
      expect((yield* provider.list()).map((i) => i.id)).toContain(id);
      expect((yield* provider.lookup!({ id }))?.routes?.[0]?.applications).toEqual([
        { applicationId: app.id, environments: ["production"] },
      ]);

      // Destroy forgets it: nothing is deleted remotely.
      yield* stack.destroy();
      expect((yield* get(id)).occurrenceThresholdCount).toEqual(75);
      expect(mock.requests({ method: "DELETE", operationId: /microsoft_teams/ })).toEqual([]);
    }),
  options,
);

run(
  "changing integrationId takes over the other integration; the first keeps its settings",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = seed("#first");
      const second = seed("#second");
      yield* stack.deploy(
        BetterStack.Errors.MicrosoftTeamsIntegration("slack", {
          integrationId: first,
          occurrenceThresholdCount: 11,
        }),
      );
      const moved = yield* stack.deploy(
        BetterStack.Errors.MicrosoftTeamsIntegration("slack", {
          integrationId: second,
          occurrenceThresholdCount: 22,
        }),
      );
      expect(moved.id).toEqual(second);
      expect(moved.microsoftTeamsChannelName).toEqual("#second");
      expect((yield* get(second)).occurrenceThresholdCount).toEqual(22);
      expect((yield* get(first)).occurrenceThresholdCount).toEqual(11);
      yield* stack.destroy();
      expect((yield* get(second)).occurrenceThresholdCount).toEqual(22);
    }),
  options,
);

run(
  "an integration changed out of band is converged again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const id = seed("#drift");
      yield* stack.deploy(
        BetterStack.Errors.MicrosoftTeamsIntegration("slack", {
          integrationId: id,
          occurrenceThresholdCount: 30,
        }),
      );
      yield* sdk(
        Errors.updateErrorsMicrosoftTeamsIntegration({ id, occurrenceThresholdCount: 99 }),
      );
      yield* stack.deploy(
        BetterStack.Errors.MicrosoftTeamsIntegration("slack", {
          integrationId: id,
          occurrenceThresholdCount: 30,
          affectedUsersThresholdCount: 4,
        }),
      );
      expect((yield* get(id)).occurrenceThresholdCount).toEqual(30);
      yield* stack.destroy();
    }),
  options,
);

run(
  "an integration that doesn't exist fails the deploy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const exit = yield* Effect.exit(
        stack.deploy(
          BetterStack.Errors.MicrosoftTeamsIntegration("slack", { integrationId: "999999" }),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(exit)).toContain("does not exist");
      yield* stack.destroy();
    }),
  options,
);

run(
  "an unknown occurrenceThresholdInterval fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const id = seed("#bad");
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Errors.MicrosoftTeamsIntegration("slack", {
            integrationId: id,
            occurrenceThresholdInterval: "fortnight",
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);
