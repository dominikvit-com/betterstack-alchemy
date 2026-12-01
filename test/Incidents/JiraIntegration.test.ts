import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as BetterStack from "../../src/index.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { mock, mode, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });

/**
 * Offline only: a Jira integration can only be connected through OAuth in
 * the Better Stack web app, and the live team has none connected. The mock
 * is seeded with connected integrations instead (`mock.seed`).
 */
const run = test.provider.skipIf(mode !== "offline");
const options = { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 };

const RESOURCE = "incidents_jira_integration";

/** A Jira integration as if connected in the web app. */
const connected = (projectKey: string) =>
  mock.seed("incidents", RESOURCE, {
    name: `Jira ${projectKey}`,
    automatic_issue_creation: false,
    jira_project_key: projectKey,
    jira_issue_type_id: "10001",
    jira_fields: {},
  }).id;

const getIntegration = (id: string) =>
  sdk(Incidents.getIncidentsJiraIntegration({ id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen. */
const writes = () => mock.requests().filter((r) => r.method !== "GET");

run(
  "takes over a connected integration, updates it, and destroy only forgets it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const integrationId = connected("OPS");

      // Take over: no create request, only a PATCH of what differs.
      const since = mock.mark();
      const managed = yield* stack.deploy(
        BetterStack.Incidents.JiraIntegration("Jira", {
          integrationId,
          automaticIssueCreation: true,
          jiraProjectKey: "OPS",
        }),
      );
      expect(managed.id).toEqual(integrationId);
      expect(managed.automaticIssueCreation).toEqual(true);
      const taken = mock.requests({ since }).filter((r) => r.method !== "GET");
      expect(taken.map((r) => r.method)).toEqual(["PATCH"]);
      expect(taken[0]!.body).toEqual({ automatic_issue_creation: true });

      // No-op redeploy: no write
      const before = writes().length;
      yield* stack.deploy(
        BetterStack.Incidents.JiraIntegration("Jira", {
          integrationId,
          automaticIssueCreation: true,
          jiraProjectKey: "OPS",
        }),
      );
      expect(writes().length).toEqual(before);

      // Update in place
      const updated = yield* stack.deploy(
        BetterStack.Incidents.JiraIntegration("Jira", {
          integrationId,
          automaticIssueCreation: true,
          jiraProjectKey: "OPS",
          jiraIssueTypeId: "10004",
          jiraFields: { labels: [{ label: "incident", value: "incident" }] },
        }),
      );
      expect(updated.id).toEqual(integrationId);
      const live = yield* getIntegration(integrationId);
      expect(live?.jiraIssueTypeId).toEqual("10004");
      expect(live?.jiraFields).toEqual({ labels: [{ label: "incident", value: "incident" }] });

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.JiraIntegration);
      expect((yield* provider.list()).map((integration) => integration.id)).toContain(
        integrationId,
      );
      expect((yield* provider.lookup!({ id: integrationId }))?.jiraIssueTypeId).toEqual("10004");

      // Destroy forgets: no DELETE, the integration keeps its last settings.
      const beforeDestroy = mock.mark();
      yield* stack.destroy();
      expect(mock.requests({ since: beforeDestroy }).filter((r) => r.method === "DELETE")).toEqual(
        [],
      );
      expect((yield* getIntegration(integrationId))?.jiraIssueTypeId).toEqual("10004");
    }),
  options,
);

run(
  "changing integrationId manages the other integration and leaves the first as it is",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = connected("ONE");
      const second = connected("TWO");
      yield* stack.deploy(
        BetterStack.Incidents.JiraIntegration("Jira", {
          integrationId: first,
          automaticIssueCreation: true,
        }),
      );
      const moved = yield* stack.deploy(
        BetterStack.Incidents.JiraIntegration("Jira", {
          integrationId: second,
          automaticIssueCreation: true,
        }),
      );
      expect(moved.id).toEqual(second);
      expect((yield* getIntegration(second))?.automaticIssueCreation).toEqual(true);
      // The first one is not deleted, and keeps what it was set to.
      expect((yield* getIntegration(first))?.automaticIssueCreation).toEqual(true);
      expect(mock.requests().filter((r) => r.method === "DELETE")).toEqual([]);
      yield* stack.destroy();
    }),
  options,
);

run(
  "the JSDoc example deploys",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      mock.seed(
        "incidents",
        RESOURCE,
        { name: "Jira", automatic_issue_creation: false, jira_fields: {} },
        { id: "12345" },
      );
      const jira = yield* stack.deploy(
        BetterStack.Incidents.JiraIntegration("jira", {
          integrationId: "12345",
          automaticIssueCreation: true,
          jiraProjectKey: "OPS",
          jiraIssueTypeId: "10004",
          jiraFields: { labels: [{ label: "incident", value: "incident" }] },
        }),
      );
      expect(jira.jiraProjectKey).toEqual("OPS");
      yield* stack.destroy();
    }),
  options,
);

run(
  "an integration that is not connected (or was disconnected) fails the deploy, nothing is created",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const integrationId = connected("GONE");
      yield* stack.deploy(
        BetterStack.Incidents.JiraIntegration("Jira", { integrationId, jiraProjectKey: "GONE" }),
      );
      // Disconnected in the web app.
      mock.remove("incidents", RESOURCE, integrationId);
      const exit = yield* Effect.exit(
        stack.deploy(
          BetterStack.Incidents.JiraIntegration("Jira", {
            integrationId,
            jiraProjectKey: "GONE",
            automaticIssueCreation: true,
          }),
        ),
      );
      expect(Exit.isFailure(exit)).toEqual(true);
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause) as { _tag?: string; key?: unknown };
        expect(error._tag).toEqual("TakeOverTargetNotFound");
        expect(error.key).toEqual({ id: integrationId });
      }
      expect(mock.requests().filter((r) => r.method === "POST")).toEqual([]);
      yield* stack.destroy();
    }),
  options,
);

run(
  "a project key Jira refuses fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const integrationId = connected("BAD");
      // The mock can't know the Jira projects: steer it; the live API refuses unknown keys.
      mock.failNext(
        {
          operationId: "update_incidents_jira_integration",
          path: new RegExp(`/${integrationId}$`),
        },
        { status: 422 },
      );
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Incidents.JiraIntegration("Jira", {
            integrationId,
            jiraProjectKey: "NOPE",
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);
