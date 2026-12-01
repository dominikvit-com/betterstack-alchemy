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

/** Props of {@link PrometheusIntegration}. */
export interface PrometheusIntegrationProps
  extends Omit<Incidents.CreateIncidentsPrometheusIntegrationRequest, "teamId" | "name">, TeamProp {
  /** Integration name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link PrometheusIntegration}: the integration as the API returns it, with its `webhookUrl`. */
export interface PrometheusIntegrationAttributes extends Incidents.IncidentsPrometheusIntegration {}

/** Props for {@link PrometheusIntegration.lookup}. */
export interface PrometheusIntegrationLookup extends IntegrationLookup {}

export type PrometheusIntegration = Resource<
  "BetterStack.Incidents.PrometheusIntegration",
  PrometheusIntegrationProps,
  PrometheusIntegrationAttributes,
  never,
  Providers,
  PrometheusIntegrationLookup
>;

/**
 * A Prometheus integration turns alerts from Prometheus Alertmanager into
 * Better Stack incidents. Better Stack gives you a `webhookUrl` (a secret,
 * `Redacted`): in Alertmanager, add a receiver with a `webhook_configs`
 * entry pointing at that URL (with `send_resolved: true`) and route your
 * alerts to it. Firing alerts open an incident, resolved alerts resolve it.
 *
 * Every prop updates in place except `teamId`, which replaces the
 * integration (and gives it a new `webhookUrl`). `name` defaults to a
 * generated unique name. Removing `escalationPolicyId` or `teamWait` clears
 * them. Without an escalation policy, `call`/`sms`/`email`/`push`/
 * `criticalAlert` decide how the current on-call person is alerted.
 *
 * @see https://betterstack.com/docs/uptime/prometheus/
 * @see https://betterstack.com/docs/uptime/api/list-all-prometheus-integrations/
 *
 * ### Creating a Prometheus integration
 * **Example:** Alert through an escalation policy
 * ```typescript
 * const integration = yield* BetterStack.Incidents.PrometheusIntegration("prometheus", {
 *   name: "Prometheus alerts",
 *   escalationPolicyId: policyId,
 * });
 * ```
 *
 * ### Pasting the webhook URL into Prometheus
 * The URL is a secret: export it from the stack and paste it into
 * Prometheus, or hand it to whatever provisions Prometheus.
 *
 * **Example:** A stack output
 * ```typescript
 * const integration = yield* BetterStack.Incidents.PrometheusIntegration("alerts", { escalationPolicyId: policyId });
 * return { webhookUrl: integration.webhookUrl };
 * ```
 *
 * ### Wiring the webhook URL into Alertmanager
 * **Example:** An Alertmanager receiver from the deployed URL
 * ```typescript
 * const receiver = (url: string) => ({
 *   name: "better-stack",
 *   webhook_configs: [{ url, send_resolved: true }],
 * });
 * const alertmanager = {
 *   route: { receiver: "better-stack" },
 *   receivers: [receiver(Redacted.value(webhookUrl))],
 * };
 * ```
 *
 * ### Pausing
 * **Example:** Stop opening incidents during maintenance
 * ```typescript
 * yield* BetterStack.Incidents.PrometheusIntegration("prometheus", { name: "Prometheus alerts", paused: true });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const PrometheusIntegration = Resource<PrometheusIntegration>(
  "BetterStack.Incidents.PrometheusIntegration",
);

export const PrometheusIntegrationProvider = () =>
  crud(PrometheusIntegration, {
    ops: {
      create: Incidents.createIncidentsPrometheusIntegration,
      read: Incidents.getIncidentsPrometheusIntegration,
      update: Incidents.updateIncidentsPrometheusIntegration,
      delete: Incidents.deleteIncidentsPrometheusIntegration,
      list: Incidents.listIncidentsPrometheusIntegration,
    },
    key: (integration) => ({ id: integration.id }),
    physicalName: { prop: "name" },
    nullOnRemove: ALERTING_NULL_ON_REMOVE,
    adoptBy: { match: matchByName },
    stables: ["id", "teamId", "teamName", "webhookUrl"],
  });
