import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as BetterStack from "../../src/index.ts";
import * as Errors from "../../src/sdk/services/errors.ts";
import { mock, mode, name, providers, sdk } from "../support/index.ts";

/*
 * Offline only: the API cannot create a Linear integration (it is connected
 * in the web app), and the live team has none connected.
 * Integrations are seeded into the mock as if connected in the UI.
 */
const { test } = Test.make({ providers: providers() });
const run = test.provider.skipIf(mode !== "offline");
const options = { tags: ["provider:betterstack:errors", "unit"], timeout: 60_000 };

const notifications = {
  spikes: true,
  newErrors: true,
  automaticallyReopened: true,
  occurrenceMilestones: false,
  occurrenceThreshold: false,
  affectedUsersThreshold: false,
};

/** A Linear integration as connected in the web app (wire attributes). */
const seed = (channel: string) =>
  mock.seed("errors", "Errors.LinearIntegration", {
    name: channel,
    linear_team_id: "team-1",
    linear_assignee_id: "",
    linear_label_ids: [],
    linear_priority: "no_priority",
    linear_status_id: "",
    linear_project_id: "",
    linear_resolved_status_id: "",
    auto_resolve: false,
    auto_reopen: false,
    sync_comments: false,
    applications: [],
    tag_filter: [],
    notifications: {
      spikes: true,
      new_errors: true,
      automatically_reopened: true,
      occurrence_milestones: true,
      occurrence_threshold: false,
      affected_users_threshold: false,
    },
    occurrence_threshold_count: 10,
    occurrence_threshold_interval: "minute",
    affected_users_threshold_count: 10,
  }).id;

const get = (id: string) => sdk(Errors.getErrorsLinearIntegration({ id }));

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
        applications: [{ applicationId, environments: ["production"] }],
        notifications,
        linearPriority: "urgent" as const,
        occurrenceThresholdCount: 50,
      });
      const { app, integration } = yield* stack.deploy(
        Effect.gen(function* () {
          const app = yield* BetterStack.Errors.Application("api-errors", {
            name: name("linear-integration-app"),
            platform: "bun_errors",
          });
          const integration = yield* BetterStack.Errors.LinearIntegration("slack", props(app.id));
          return { app, integration };
        }),
      );
      expect(integration.id).toEqual(id);
      expect(integration.linearTeamId).toEqual("team-1");
      expect(integration.applications).toEqual([
        { applicationId: app.id, environments: ["production"] },
      ]);
      const live = yield* get(id);
      expect(live.linearPriority).toEqual("urgent");
      expect(live.occurrenceThresholdCount).toEqual(50);
      expect(live.notifications?.occurrenceMilestones).toEqual(false);
      // The wire carries the application id as a string in the request.
      const patch = mock.requests({ operationId: "update_errors_linear_integration" }).at(-1);
      expect((patch!.body as { applications: unknown }).applications).toEqual([
        { application_id: app.id, environments: ["production"] },
      ]);

      // The API answers the application id as an integer (the request sends a
      // string). Make the mock answer like the API.
      mock.update("errors", "Errors.LinearIntegration", id, {
        applications: [{ application_id: Number(app.id), environments: ["production"] }],
      });
      // No-op redeploy: the integer ids answered compare equal to the strings sent.
      const before = writes();
      yield* stack.deploy(
        Effect.gen(function* () {
          const app = yield* BetterStack.Errors.Application("api-errors", {
            name: name("linear-integration-app"),
            platform: "bun_errors",
          });
          return yield* BetterStack.Errors.LinearIntegration("slack", props(app.id));
        }),
      );
      expect(writes()).toEqual(before);

      // Update in place
      const updated = yield* stack.deploy(
        Effect.gen(function* () {
          const app = yield* BetterStack.Errors.Application("api-errors", {
            name: name("linear-integration-app"),
            platform: "bun_errors",
          });
          return yield* BetterStack.Errors.LinearIntegration("slack", {
            ...props(app.id),
            occurrenceThresholdCount: 75,
            syncComments: true,
          });
        }),
      );
      expect(updated.id).toEqual(id);
      expect((yield* get(id)).occurrenceThresholdCount).toEqual(75);
      expect((yield* get(id)).syncComments).toEqual(true);

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Errors.LinearIntegration);
      expect((yield* provider.list()).map((i) => i.id)).toContain(id);
      expect((yield* provider.lookup!({ id }))?.applications).toEqual([
        { applicationId: app.id, environments: ["production"] },
      ]);

      // Destroy forgets it: nothing is deleted remotely.
      yield* stack.destroy();
      expect((yield* get(id)).occurrenceThresholdCount).toEqual(75);
      expect(mock.requests({ method: "DELETE", operationId: /linear/ })).toEqual([]);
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
        BetterStack.Errors.LinearIntegration("slack", {
          integrationId: first,
          occurrenceThresholdCount: 11,
        }),
      );
      const moved = yield* stack.deploy(
        BetterStack.Errors.LinearIntegration("slack", {
          integrationId: second,
          occurrenceThresholdCount: 22,
        }),
      );
      expect(moved.id).toEqual(second);
      expect(moved.name).toEqual("#second");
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
        BetterStack.Errors.LinearIntegration("slack", {
          integrationId: id,
          occurrenceThresholdCount: 30,
        }),
      );
      yield* sdk(Errors.updateErrorsLinearIntegration({ id, occurrenceThresholdCount: 99 }));
      yield* stack.deploy(
        BetterStack.Errors.LinearIntegration("slack", {
          integrationId: id,
          occurrenceThresholdCount: 30,
          autoResolve: true,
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
        stack.deploy(BetterStack.Errors.LinearIntegration("slack", { integrationId: "999999" })),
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
          BetterStack.Errors.LinearIntegration("slack", {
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
