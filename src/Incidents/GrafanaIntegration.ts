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

/** Props of {@link GrafanaIntegration}. */
export interface GrafanaIntegrationProps
  extends Omit<Incidents.CreateIncidentsGrafanaIntegrationRequest, "teamId" | "name">, TeamProp {
  /** Integration name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link GrafanaIntegration}: the integration as the API returns it, with its `webhookUrl`. */
export interface GrafanaIntegrationAttributes extends Incidents.IncidentsGrafanaIntegration {}

/** Props for {@link GrafanaIntegration.lookup}. */
export interface GrafanaIntegrationLookup extends IntegrationLookup {}

export type GrafanaIntegration = Resource<
  "BetterStack.Incidents.GrafanaIntegration",
  GrafanaIntegrationProps,
  GrafanaIntegrationAttributes,
  never,
  Providers,
  GrafanaIntegrationLookup
>;

/**
 * A Grafana integration turns alerts from Grafana into Better Stack
 * incidents. Better Stack gives you a `webhookUrl` (a secret, `Redacted`):
 * in Grafana, create a contact point of type **Webhook** with that URL and
 * route your alert rules' notification policy to it. Firing alerts open an
 * incident, resolved alerts resolve it.
 *
 * Every prop updates in place except `teamId`, which replaces the
 * integration (and gives it a new `webhookUrl`). `name` defaults to a
 * generated unique name. Removing `escalationPolicyId` or `teamWait` clears
 * them. Without an escalation policy, `call`/`sms`/`email`/`push`/
 * `criticalAlert` decide how the current on-call person is alerted.
 *
 * @see https://betterstack.com/docs/uptime/grafana/
 * @see https://betterstack.com/docs/uptime/api/list-all-grafana-integrations/
 *
 * ### Creating a Grafana integration
 * **Example:** Alert through an escalation policy
 * ```typescript
 * const grafana = yield* BetterStack.Incidents.GrafanaIntegration("grafana", {
 *   name: "Grafana alerts",
 *   escalationPolicyId: policyId,
 * });
 * ```
 *
 * ### Wiring the webhook URL into Grafana
 * The URL is a secret: export it from the stack (`return { grafanaWebhookUrl:
 * grafana.webhookUrl }`) or hand it to whatever provisions Grafana.
 *
 * **Example:** A Grafana contact point provisioning file from the deployed URL
 * ```typescript
 * const contactPoint = (url: string) => ({
 *   apiVersion: 1,
 *   contactPoints: [
 *     {
 *       orgId: 1,
 *       name: "Better Stack",
 *       receivers: [{ uid: "better-stack", type: "webhook", settings: { url, httpMethod: "POST" } }],
 *     },
 *   ],
 * });
 * const provisioning = contactPoint(Redacted.value(webhookUrl));
 * ```
 *
 * ### Pausing
 * **Example:** Stop opening incidents during maintenance
 * ```typescript
 * yield* BetterStack.Incidents.GrafanaIntegration("grafana", { name: "Grafana alerts", paused: true });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const GrafanaIntegration = Resource<GrafanaIntegration>(
  "BetterStack.Incidents.GrafanaIntegration",
);

export const GrafanaIntegrationProvider = () =>
  crud(GrafanaIntegration, {
    ops: {
      create: Incidents.createIncidentsGrafanaIntegration,
      read: Incidents.getIncidentsGrafanaIntegration,
      update: Incidents.updateIncidentsGrafanaIntegration,
      delete: Incidents.deleteIncidentsGrafanaIntegration,
      list: Incidents.listIncidentsGrafanaIntegration,
    },
    key: (integration) => ({ id: integration.id }),
    physicalName: { prop: "name" },
    nullOnRemove: ALERTING_NULL_ON_REMOVE,
    adoptBy: { match: matchByName },
    stables: ["id", "teamId", "teamName", "webhookUrl"],
  });
