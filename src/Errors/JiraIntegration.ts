import { Resource } from "alchemy/Resource";
import { stringifyApplicationIds } from "../internal/applicationIds.ts";
import { crud } from "../internal/crud.ts";
import { mapItems, mapOutput } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Errors from "../sdk/services/errors.ts";

/** Props of {@link JiraIntegration}: the integration to take over, and the settings to apply. */
export interface JiraIntegrationProps
  extends Omit<Errors.UpdateErrorsJiraIntegrationRequest, "id" | "teamId">, TeamProp {
  /**
   * The id of the Jira integration to take over: one connected in the Better
   * Stack web app (Errors → Integrations → Jira), from
   * [List Jira integrations](https://betterstack.com/docs/errors/api/integrations/jira/list/).
   * Changing it takes over that integration instead; the previous one keeps
   * its settings.
   */
  integrationId: string;
}

/** Attributes of {@link JiraIntegration}: the integration as the API returns it. */
export interface JiraIntegrationAttributes extends Omit<
  Errors.ErrorsJiraIntegration,
  "applications"
> {
  /** Applications whose errors this integration posts, each with its environments (ids as strings). */
  applications?: Errors.UpdateErrorsJiraIntegrationRequestApplicationsList | undefined;
}

/** Props for {@link JiraIntegration.lookup}. */
export interface JiraIntegrationLookup {
  /** The integration's id. */
  id: string;
  /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type JiraIntegration = Resource<
  "BetterStack.Errors.JiraIntegration",
  JiraIntegrationProps,
  JiraIntegrationAttributes,
  never,
  Providers,
  JiraIntegrationLookup
>;

/**
 * An Error tracking Jira integration: which errors are filed as Jira work
 * items, in which Jira space, and with which work type and fields.
 *
 * The API cannot create or delete one: connect Jira in the Better Stack web
 * app first (it needs Atlassian's OAuth consent), then this resource **takes
 * over** the integration named by `integrationId` and applies the settings
 * you declare. Destroying the resource only forgets it; the integration and
 * its settings stay in Better Stack. A missing `integrationId` fails the
 * deploy.
 *
 * `applications` and `tagFilter` are replaced as a whole on update;
 * `notifications` changes only the toggles sent, and only the toggles you
 * declare are compared with what the API answers. Changing `jiraProjectKey`
 * needs `jiraIssueTypeId` in the same deploy, and clears `jiraFields` unless
 * they are declared too.
 *
 * @see https://betterstack.com/docs/errors/api/integrations/jira/update/
 *
 * ### Configuring a connected Jira integration
 * **Example:** File production errors of one application as Jira bugs
 * ```typescript
 * const errors = yield* BetterStack.Errors.Application("api-errors", {
 *   platform: "bun_errors",
 * });
 * yield* BetterStack.Errors.JiraIntegration("jira", {
 *   integrationId: "12345",
 *   applications: [{ applicationId: errors.id, environments: ["production"] }],
 *   jiraProjectKey: "OPS",
 *   jiraIssueTypeId: "10004",
 *   occurrenceThresholdCount: 10,
 *   occurrenceThresholdInterval: "hour",
 * });
 * ```
 *
 * @resource
 * @product Errors
 */
export const JiraIntegration = Resource<JiraIntegration>("BetterStack.Errors.JiraIntegration");

const normalize = ({ applications, ...integration }: Errors.ErrorsJiraIntegration) => ({
  ...integration,
  applications: stringifyApplicationIds(applications),
});

export const JiraIntegrationProvider = () =>
  crud(JiraIntegration, {
    ops: {
      read: mapOutput(Errors.getErrorsJiraIntegration, normalize),
      update: Errors.updateErrorsJiraIntegration,
      list: mapItems(Errors.listErrorsJiraIntegration, normalize),
    },
    key: (integration) => ({ id: integration.id }),
    takeOver: (props) => ({ id: props.integrationId }),
    // The API merges `notifications`: only the declared toggles are compared.
    compare: { notifications: "subset" },
    replaceOn: ["integrationId"],
    stables: ["id", "teamId"],
    // Never deleted, so nothing to nuke.
    nuke: { skip: true },
  });
