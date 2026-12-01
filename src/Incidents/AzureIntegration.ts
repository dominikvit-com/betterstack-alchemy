import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";
import {
  ALERTING_NULL_ON_REMOVE,
  type IntegrationLookup,
  matchByName,
} from "./integrationFields.ts";

/** Props of {@link AzureIntegration}. */
export interface AzureIntegrationProps
  extends Omit<Incidents.CreateIncidentsAzureIntegrationRequest, "teamId" | "name">, TeamProp {
  /** Integration name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link AzureIntegration}: the integration as the API returns it, with its `webhookUrl`. */
export interface AzureIntegrationAttributes extends Incidents.IncidentsAzureIntegration {}

/** Props for {@link AzureIntegration.lookup}. */
export interface AzureIntegrationLookup extends IntegrationLookup {}

export type AzureIntegration = Resource<
  "BetterStack.Incidents.AzureIntegration",
  AzureIntegrationProps,
  AzureIntegrationAttributes,
  never,
  Providers,
  AzureIntegrationLookup
>;

/**
 * An Azure integration turns alerts from Azure Monitor into Better Stack
 * incidents. Better Stack gives you a `webhookUrl` (a secret, `Redacted`):
 * in Azure, add a **Webhook** action with that URL to the action group your
 * alert rules use. Fired alerts open an incident, resolved alerts resolve
 * it.
 *
 * Every prop updates in place except `teamId`, which replaces the
 * integration (and gives it a new `webhookUrl`). `name` defaults to a
 * generated unique name. Removing `escalationPolicyId` or `teamWait` clears
 * them. Without an escalation policy, `call`/`sms`/`email`/`push`/
 * `criticalAlert` decide how the current on-call person is alerted.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-azure-integrations/
 *
 * ### Creating a Azure integration
 * **Example:** Alert through an escalation policy
 * ```typescript
 * const integration = yield* BetterStack.Incidents.AzureIntegration("azure", {
 *   name: "Azure alerts",
 *   escalationPolicyId: policyId,
 * });
 * ```
 *
 * ### Pasting the webhook URL into Azure
 * The URL is a secret: export it from the stack and paste it into
 * Azure, or hand it to whatever provisions Azure.
 *
 * **Example:** A stack output
 * ```typescript
 * const integration = yield* BetterStack.Incidents.AzureIntegration("alerts", { escalationPolicyId: policyId });
 * return { webhookUrl: integration.webhookUrl };
 * ```
 *
 * ### Pausing
 * **Example:** Stop opening incidents during maintenance
 * ```typescript
 * yield* BetterStack.Incidents.AzureIntegration("azure", { name: "Azure alerts", paused: true });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const AzureIntegration = Resource<AzureIntegration>(
  "BetterStack.Incidents.AzureIntegration",
);

export const AzureIntegrationProvider = () =>
  crud(AzureIntegration, {
    ops: {
      create: Incidents.createIncidentsAzureIntegration,
      read: Incidents.getIncidentsAzureIntegration,
      update: Incidents.updateIncidentsAzureIntegration,
      delete: Incidents.deleteIncidentsAzureIntegration,
      list: Incidents.listIncidentsAzureIntegration,
    },
    key: (integration) => ({ id: integration.id }),
    physicalName: { prop: "name" },
    nullOnRemove: ALERTING_NULL_ON_REMOVE,
    adoptBy: { match: matchByName },
    stables: ["id", "teamId", "teamName", "webhookUrl"],
  });
