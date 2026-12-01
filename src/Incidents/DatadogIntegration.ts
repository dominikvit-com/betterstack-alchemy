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

/** Props of {@link DatadogIntegration}. */
export interface DatadogIntegrationProps
  extends Omit<Incidents.CreateIncidentsDatadogIntegrationRequest, "teamId" | "name">, TeamProp {
  /** Integration name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link DatadogIntegration}: the integration as the API returns it, with its `webhookUrl`. */
export interface DatadogIntegrationAttributes extends Incidents.IncidentsDatadogIntegration {}

/** Props for {@link DatadogIntegration.lookup}. */
export interface DatadogIntegrationLookup extends IntegrationLookup {}

export type DatadogIntegration = Resource<
  "BetterStack.Incidents.DatadogIntegration",
  DatadogIntegrationProps,
  DatadogIntegrationAttributes,
  never,
  Providers,
  DatadogIntegrationLookup
>;

/**
 * Receives alerts from Datadog and opens Better Stack incidents. Better
 * Stack gives you a `webhookUrl` (a secret, `Redacted`): in Datadog, add a
 * webhook with that URL in the **Webhooks** integration and mention it
 * (`@webhook-<name>`) in the monitors that should page. `alertingRule`
 * decides whether only `alert` or also `warn` states open incidents.
 *
 * Every prop updates in place except `teamId`, which replaces the
 * integration (and gives it a new `webhookUrl`). `name` defaults to a
 * generated unique name. Removing `escalationPolicyId` or `teamWait` clears
 * them. Without an escalation policy, `call`/`sms`/`email`/`push`/
 * `criticalAlert` decide how the current on-call person is alerted.
 *
 * @see https://betterstack.com/docs/uptime/datadog/
 * @see https://betterstack.com/docs/uptime/api/list-all-datadog-integrations/
 *
 * ### Creating a Datadog integration
 * **Example:** Alert through an escalation policy
 * ```typescript
 * const integration = yield* BetterStack.Incidents.DatadogIntegration("datadog", {
 *   name: "Datadog alerts",
 *   escalationPolicyId: policyId,
 * });
 * ```
 *
 * ### Pasting the webhook URL into Datadog
 * The URL is a secret: export it from the stack and paste it into
 * Datadog, or hand it to whatever provisions Datadog.
 *
 * **Example:** A stack output
 * ```typescript
 * const integration = yield* BetterStack.Incidents.DatadogIntegration("alerts", { escalationPolicyId: policyId });
 * return { webhookUrl: integration.webhookUrl };
 * ```
 *
 * ### Opening incidents on warnings too
 * **Example:** `alert_and_warn`
 * ```typescript
 * yield* BetterStack.Incidents.DatadogIntegration("warnings", { alertingRule: "alert_and_warn" });
 * ```
 *
 * ### Pausing
 * **Example:** Stop opening incidents during maintenance
 * ```typescript
 * yield* BetterStack.Incidents.DatadogIntegration("datadog", { name: "Datadog alerts", paused: true });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const DatadogIntegration = Resource<DatadogIntegration>(
  "BetterStack.Incidents.DatadogIntegration",
);

export const DatadogIntegrationProvider = () =>
  crud(DatadogIntegration, {
    ops: {
      create: Incidents.createIncidentsDatadogIntegration,
      read: Incidents.getIncidentsDatadogIntegration,
      update: Incidents.updateIncidentsDatadogIntegration,
      delete: Incidents.deleteIncidentsDatadogIntegration,
      list: Incidents.listIncidentsDatadogIntegration,
    },
    key: (integration) => ({ id: integration.id }),
    physicalName: { prop: "name" },
    nullOnRemove: ALERTING_NULL_ON_REMOVE,
    adoptBy: { match: matchByName },
    stables: ["id", "teamId", "teamName", "webhookUrl"],
  });
