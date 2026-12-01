import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";
import type { IntegrationLookup } from "./integrationFields.ts";

/** Props of {@link LinearIntegration}: which connected integration to manage, and its settings. */
export interface LinearIntegrationProps
  extends Omit<Incidents.UpdateIncidentsLinearIntegrationRequest, "id" | "teamId">, TeamProp {
  /**
   * Id of a Linear integration already connected in the Better Stack web
   * app (**Integrations → Linear**, which signs in to Linear with OAuth).
   * Changing it manages another integration; the previous one is left as it
   * is.
   */
  integrationId: string;
}

/** Attributes of {@link LinearIntegration}: the integration as the API returns it. */
export interface LinearIntegrationAttributes extends Incidents.IncidentsLinearIntegration {}

/** Props for {@link LinearIntegration.lookup}. */
export interface LinearIntegrationLookup extends IntegrationLookup {}

export type LinearIntegration = Resource<
  "BetterStack.Incidents.LinearIntegration",
  LinearIntegrationProps,
  LinearIntegrationAttributes,
  never,
  Providers,
  LinearIntegrationLookup
>;

/**
 * A Linear integration creates Linear issues for your incidents.
 * **Take-over resource:** the API cannot create or delete a Linear
 * integration, because connecting one signs in to Linear with OAuth in a
 * browser. Connect it once in the Better Stack web app, then name it here
 * by `integrationId`: deploying configures that integration (team, status,
 * assignee, project, labels, priority, automatic creation and closure), and
 * destroying only forgets it — the integration stays connected, with the
 * settings it had last.
 *
 * Deploying fails when no integration has that id (it is never created).
 * Every setting updates in place, and every Linear id is checked against the
 * integration's Linear workspace. Removing `linearAssigneeId`,
 * `linearStatusId`, `linearProjectId` or `linearResolvedStatusId` clears it;
 * removing another setting leaves its current value. `linearLabels`
 * replaces the whole list (one label per Linear label group).
 * `automaticIssueClosure: true` needs `linearResolvedStatusId`.
 *
 * @see https://betterstack.com/docs/uptime/integrations/linear/
 *
 * ### Configuring a connected Linear integration
 * **Example:** High-priority issues, closed when the incident resolves
 * ```typescript
 * yield* BetterStack.Incidents.LinearIntegration("linear", {
 *   integrationId: "12345",
 *   linearTeamId: "4f1c0e3a-team",
 *   linearPriority: "high",
 *   linearLabels: [{ id: "9b2d-incident-label" }],
 *   automaticIssueCreation: true,
 *   automaticIssueClosure: true,
 *   linearResolvedStatusId: "c7aa-done-status",
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const LinearIntegration = Resource<LinearIntegration>(
  "BetterStack.Incidents.LinearIntegration",
);

export const LinearIntegrationProvider = () =>
  crud(LinearIntegration, {
    // No create and no delete: the integration is connected in the web app.
    ops: {
      read: Incidents.getIncidentsLinearIntegration,
      update: Incidents.updateIncidentsLinearIntegration,
      list: Incidents.listIncidentsLinearIntegration,
    },
    key: (integration) => ({ id: integration.id }),
    takeOver: (props) => ({ id: props.integrationId }),
    replaceOn: ["integrationId"],
    nullOnRemove: [
      "linearAssigneeId",
      "linearStatusId",
      "linearProjectId",
      "linearResolvedStatusId",
    ],
    stables: ["id", "teamId", "teamName"],
  });
