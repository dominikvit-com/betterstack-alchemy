import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";
import type { IntegrationLookup } from "./integrationFields.ts";

/** Props of {@link JiraIntegration}: which connected integration to manage, and its settings. */
export interface JiraIntegrationProps
  extends Omit<Incidents.UpdateIncidentsJiraIntegrationRequest, "id" | "teamId">, TeamProp {
  /**
   * Id of a Jira integration already connected in the Better Stack web app
   * (**Integrations → Jira**, which signs in to Jira with OAuth). Get it from
   * the integration's URL or `JiraIntegration.lookup`/the list API.
   * Changing it manages another integration; the previous one is left as it
   * is.
   */
  integrationId: string;
}

/** Attributes of {@link JiraIntegration}: the integration as the API returns it. */
export interface JiraIntegrationAttributes extends Incidents.IncidentsJiraIntegration {}

/** Props for {@link JiraIntegration.lookup}. */
export interface JiraIntegrationLookup extends IntegrationLookup {}

export type JiraIntegration = Resource<
  "BetterStack.Incidents.JiraIntegration",
  JiraIntegrationProps,
  JiraIntegrationAttributes,
  never,
  Providers,
  JiraIntegrationLookup
>;

/**
 * A Jira integration creates Jira issues for your incidents and keeps them
 * in sync. **Take-over resource:** the API cannot create or delete a Jira
 * integration, because connecting one signs in to Jira with OAuth in a
 * browser. Connect it once in the Better Stack web app, then name it here
 * by `integrationId`: deploying configures that integration (project,
 * issue type, extra fields, automatic issue creation), and destroying only
 * forgets it — the integration stays connected, with the settings it had
 * last.
 *
 * Deploying fails when no integration has that id (it is never created).
 * Every setting updates in place; changing `integrationId` or `teamId`
 * moves management to another integration. Removing a setting from the
 * config leaves its current value.
 *
 * @see https://betterstack.com/docs/uptime/jira/
 * @see https://betterstack.com/docs/uptime/api/single-jira-integration/
 *
 * ### Configuring a connected Jira integration
 * **Example:** Issues in the `OPS` project for every incident
 * ```typescript
 * yield* BetterStack.Incidents.JiraIntegration("jira", {
 *   integrationId: "12345",
 *   automaticIssueCreation: true,
 *   jiraProjectKey: "OPS",
 *   jiraIssueTypeId: "10004",
 *   jiraFields: { labels: [{ label: "incident", value: "incident" }] },
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const JiraIntegration = Resource<JiraIntegration>("BetterStack.Incidents.JiraIntegration");

export const JiraIntegrationProvider = () =>
  crud(JiraIntegration, {
    // No create and no delete: the integration is connected in the web app.
    ops: {
      read: Incidents.getIncidentsJiraIntegration,
      update: Incidents.updateIncidentsJiraIntegration,
      list: Incidents.listIncidentsJiraIntegration,
    },
    key: (integration) => ({ id: integration.id }),
    takeOver: (props) => ({ id: props.integrationId }),
    replaceOn: ["integrationId"],
    stables: ["id", "teamId", "teamName"],
  });
