/**
 * The JSDoc examples of the `Errors` and `Account` resources, so
 * `bun run typecheck` checks them. The default stack deploys an application
 * (in a group), a release of it, and prints the environment a Sentry SDK
 * reads; the other snippets are exported for type-checking only (they need a
 * connected integration, invite people or create a team).
 *
 *   BETTERSTACK_API_TOKEN=… bunx alchemy deploy examples/error-tracking/alchemy.run.ts
 */
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";

export default Alchemy.Stack(
  "BetterStackErrorTracking",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // Errors.ApplicationGroup + Errors.Application
    const group = yield* BetterStack.Errors.ApplicationGroup("production", {
      name: "Production apps",
      sortIndex: 1,
    });
    const errors = yield* BetterStack.Errors.Application("api-errors", {
      name: "API",
      platform: "bun_errors",
      applicationGroupId: group.id,
    });
    yield* BetterStack.Errors.Application("web-errors", {
      platform: "next_js_errors",
      applicationGroupId: group.id,
    });
    // The environment a Sentry SDK reads (a Cloud.Service's or a Worker's env).
    const env = {
      SENTRY_DSN: errors.dsn,
      SENTRY_ENVIRONMENT: "production",
    };

    // Errors.Release
    yield* BetterStack.Errors.Release("v1", {
      applicationId: errors.id,
      version: "v1.2.3",
      environment: ["production"],
    });

    const existingApp = BetterStack.Errors.Application.lookup({ id: "123456" });
    const existingGroup = BetterStack.Errors.ApplicationGroup.lookup({ id: "123" });

    return { applicationId: errors.id, env, existingApp: existingApp.name, existingGroup };
  }),
);

/** Take-over integrations: each needs an integration connected in the web app first. */
export const integrations = Effect.gen(function* () {
  const errors = yield* BetterStack.Errors.Application("api-errors", {
    platform: "bun_errors",
  });
  yield* BetterStack.Errors.SlackIntegration("slack", {
    integrationId: "12345",
    applications: [{ applicationId: errors.id, environments: ["production"] }],
    postUpdates: "thread_based",
    occurrenceThresholdCount: 50,
    occurrenceThresholdInterval: "hour",
  });
  yield* BetterStack.Errors.JiraIntegration("jira", {
    integrationId: "12345",
    applications: [{ applicationId: errors.id, environments: ["production"] }],
    jiraProjectKey: "OPS",
    jiraIssueTypeId: "10004",
    jiraFields: { labels: [{ label: "outage", value: "outage" }] },
  });
  yield* BetterStack.Errors.LinearIntegration("linear", {
    integrationId: "12345",
    applications: [{ applicationId: errors.id }],
    linearPriority: "urgent",
    autoResolve: true,
    syncComments: true,
  });
  yield* BetterStack.Errors.MicrosoftTeamsIntegration("teams", {
    integrationId: "12345",
    routes: [
      {
        applications: [{ applicationId: errors.id, environments: ["production"] }],
        channels: [{ id: "19:abc123@thread.tacv2" }],
      },
    ],
  });
});

/** Account: teams and members (a global API token; inviting e-mails people). */
export const account = Effect.gen(function* () {
  const team = yield* BetterStack.Account.Team("platform", {
    name: "Platform team",
    incidentGroupingPeriod: 600,
    incidentGroupingMetadataScope: ["environment"],
  });
  yield* BetterStack.Errors.Application("api-errors", {
    platform: "bun_errors",
    teamId: team.id,
  });
  yield* BetterStack.Account.Team("preview", { name: "Preview team" }).pipe(
    RemovalPolicy.destroy(),
  );
  yield* BetterStack.Account.TeamMember("ada", {
    email: "ada@example.com",
    role: "team_lead",
  });
  yield* BetterStack.Account.TeamMember("grace", {
    email: "grace@example.com",
    roleId: "206",
  });
  const existing = BetterStack.Account.TeamMember.lookup({ email: "ada@example.com" });
  return existing.role;
});
