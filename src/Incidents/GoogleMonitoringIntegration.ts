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

/** Props of {@link GoogleMonitoringIntegration}. */
export interface GoogleMonitoringIntegrationProps
  extends
    Omit<Incidents.CreateIncidentsGoogleMonitoringIntegrationRequest, "teamId" | "name">,
    TeamProp {
  /** Integration name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link GoogleMonitoringIntegration}: the integration as the API returns it, with its `webhookUrl`. */
export interface GoogleMonitoringIntegrationAttributes
  extends Incidents.IncidentsGoogleMonitoringIntegration {}

/** Props for {@link GoogleMonitoringIntegration.lookup}. */
export interface GoogleMonitoringIntegrationLookup extends IntegrationLookup {}

export type GoogleMonitoringIntegration = Resource<
  "BetterStack.Incidents.GoogleMonitoringIntegration",
  GoogleMonitoringIntegrationProps,
  GoogleMonitoringIntegrationAttributes,
  never,
  Providers,
  GoogleMonitoringIntegrationLookup
>;

/**
 * Receives alerts from Google Cloud Monitoring and opens Better Stack
 * incidents. Better Stack gives you a `webhookUrl` (a secret, `Redacted`):
 * in Google Cloud, create a notification channel of type **Webhooks** with
 * that URL and add it to your alerting policies. An open incident in Google
 * Cloud opens one here, a closed one resolves it.
 *
 * Every prop updates in place except `teamId`, which replaces the
 * integration (and gives it a new `webhookUrl`). `name` defaults to a
 * generated unique name. Removing `escalationPolicyId` or `teamWait` clears
 * them. Without an escalation policy, `call`/`sms`/`email`/`push`/
 * `criticalAlert` decide how the current on-call person is alerted.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-google-monitoring-integrations/
 *
 * ### Creating a Google Cloud Monitoring integration
 * **Example:** Alert through an escalation policy
 * ```typescript
 * const integration = yield* BetterStack.Incidents.GoogleMonitoringIntegration("google-monitoring", {
 *   name: "Google Cloud Monitoring alerts",
 *   escalationPolicyId: policyId,
 * });
 * ```
 *
 * ### Pasting the webhook URL into Google Cloud Monitoring
 * The URL is a secret: export it from the stack and paste it into
 * Google Cloud Monitoring, or hand it to whatever provisions Google Cloud Monitoring.
 *
 * **Example:** A stack output
 * ```typescript
 * const integration = yield* BetterStack.Incidents.GoogleMonitoringIntegration("alerts", { escalationPolicyId: policyId });
 * return { webhookUrl: integration.webhookUrl };
 * ```
 *
 * ### Pausing
 * **Example:** Stop opening incidents during maintenance
 * ```typescript
 * yield* BetterStack.Incidents.GoogleMonitoringIntegration("google-monitoring", { name: "Google Cloud Monitoring alerts", paused: true });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const GoogleMonitoringIntegration = Resource<GoogleMonitoringIntegration>(
  "BetterStack.Incidents.GoogleMonitoringIntegration",
);

export const GoogleMonitoringIntegrationProvider = () =>
  crud(GoogleMonitoringIntegration, {
    ops: {
      create: Incidents.createIncidentsGoogleMonitoringIntegration,
      read: Incidents.getIncidentsGoogleMonitoringIntegration,
      update: Incidents.updateIncidentsGoogleMonitoringIntegration,
      delete: Incidents.deleteIncidentsGoogleMonitoringIntegration,
      list: Incidents.listIncidentsGoogleMonitoringIntegration,
    },
    key: (integration) => ({ id: integration.id }),
    physicalName: { prop: "name" },
    nullOnRemove: ALERTING_NULL_ON_REMOVE,
    adoptBy: { match: matchByName },
    stables: ["id", "teamId", "teamName", "webhookUrl"],
  });
