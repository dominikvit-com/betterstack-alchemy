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

/** Props of {@link ElasticIntegration}. */
export interface ElasticIntegrationProps
  extends Omit<Incidents.CreateIncidentsElasticIntegrationRequest, "teamId" | "name">, TeamProp {
  /** Integration name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link ElasticIntegration}: the integration as the API returns it, with its `webhookUrl`. */
export interface ElasticIntegrationAttributes extends Incidents.IncidentsElasticIntegration {}

/** Props for {@link ElasticIntegration.lookup}. */
export interface ElasticIntegrationLookup extends IntegrationLookup {}

export type ElasticIntegration = Resource<
  "BetterStack.Incidents.ElasticIntegration",
  ElasticIntegrationProps,
  ElasticIntegrationAttributes,
  never,
  Providers,
  ElasticIntegrationLookup
>;

/**
 * An Elastic integration turns alerts from Elastic (Kibana alerting) into
 * Better Stack incidents. Better Stack gives you a `webhookUrl` (a secret,
 * `Redacted`): in Kibana, create a **Webhook** connector with that URL and
 * use it as the action of your rules.
 *
 * Every prop updates in place except `teamId`, which replaces the
 * integration (and gives it a new `webhookUrl`). `name` defaults to a
 * generated unique name. Removing `escalationPolicyId` or `teamWait` clears
 * them. Without an escalation policy, `call`/`sms`/`email`/`push`/
 * `criticalAlert` decide how the current on-call person is alerted.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-elastic-integrations/
 *
 * ### Creating a Elastic integration
 * **Example:** Alert through an escalation policy
 * ```typescript
 * const integration = yield* BetterStack.Incidents.ElasticIntegration("elastic", {
 *   name: "Elastic alerts",
 *   escalationPolicyId: policyId,
 * });
 * ```
 *
 * ### Pasting the webhook URL into Elastic
 * The URL is a secret: export it from the stack and paste it into
 * Elastic, or hand it to whatever provisions Elastic.
 *
 * **Example:** A stack output
 * ```typescript
 * const integration = yield* BetterStack.Incidents.ElasticIntegration("alerts", { escalationPolicyId: policyId });
 * return { webhookUrl: integration.webhookUrl };
 * ```
 *
 * ### Pausing
 * **Example:** Stop opening incidents during maintenance
 * ```typescript
 * yield* BetterStack.Incidents.ElasticIntegration("elastic", { name: "Elastic alerts", paused: true });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const ElasticIntegration = Resource<ElasticIntegration>(
  "BetterStack.Incidents.ElasticIntegration",
);

export const ElasticIntegrationProvider = () =>
  crud(ElasticIntegration, {
    ops: {
      create: Incidents.createIncidentsElasticIntegration,
      read: Incidents.getIncidentsElasticIntegration,
      update: Incidents.updateIncidentsElasticIntegration,
      delete: Incidents.deleteIncidentsElasticIntegration,
      list: Incidents.listIncidentsElasticIntegration,
    },
    key: (integration) => ({ id: integration.id }),
    physicalName: { prop: "name" },
    nullOnRemove: ALERTING_NULL_ON_REMOVE,
    adoptBy: { match: matchByName },
    stables: ["id", "teamId", "teamName", "webhookUrl"],
  });
