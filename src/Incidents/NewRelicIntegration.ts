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

/** Props of {@link NewRelicIntegration}. */
export interface NewRelicIntegrationProps
  extends Omit<Incidents.CreateIncidentsNewRelicIntegrationRequest, "teamId" | "name">, TeamProp {
  /** Integration name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link NewRelicIntegration}: the integration as the API returns it, with its `webhookUrl`. */
export interface NewRelicIntegrationAttributes extends Incidents.IncidentsNewRelicIntegration {}

/** Props for {@link NewRelicIntegration.lookup}. */
export interface NewRelicIntegrationLookup extends IntegrationLookup {}

export type NewRelicIntegration = Resource<
  "BetterStack.Incidents.NewRelicIntegration",
  NewRelicIntegrationProps,
  NewRelicIntegrationAttributes,
  never,
  Providers,
  NewRelicIntegrationLookup
>;

/**
 * Receives alerts from New Relic and opens Better Stack incidents. Better
 * Stack gives you a `webhookUrl` (a secret, `Redacted`): in New Relic,
 * create a **Webhook** destination with that URL and send a workflow's
 * issues to it. `alertingRule` decides whether only critical alerts or also
 * warnings open incidents.
 *
 * Every prop updates in place except `teamId`, which replaces the
 * integration (and gives it a new `webhookUrl`). `name` defaults to a
 * generated unique name. Removing `escalationPolicyId` or `teamWait` clears
 * them. Without an escalation policy, `call`/`sms`/`email`/`push`/
 * `criticalAlert` decide how the current on-call person is alerted.
 *
 * @see https://betterstack.com/docs/uptime/new-relic/
 * @see https://betterstack.com/docs/uptime/api/list-all-new-relic-integrations/
 *
 * ### Creating a New Relic integration
 * **Example:** Alert through an escalation policy
 * ```typescript
 * const integration = yield* BetterStack.Incidents.NewRelicIntegration("new-relic", {
 *   name: "New Relic alerts",
 *   escalationPolicyId: policyId,
 * });
 * ```
 *
 * ### Pasting the webhook URL into New Relic
 * The URL is a secret: export it from the stack and paste it into
 * New Relic, or hand it to whatever provisions New Relic.
 *
 * **Example:** A stack output
 * ```typescript
 * const integration = yield* BetterStack.Incidents.NewRelicIntegration("alerts", { escalationPolicyId: policyId });
 * return { webhookUrl: integration.webhookUrl };
 * ```
 *
 * ### Opening incidents on warnings too
 * **Example:** `alert_and_warn`
 * ```typescript
 * yield* BetterStack.Incidents.NewRelicIntegration("warnings", { alertingRule: "alert_and_warn" });
 * ```
 *
 * ### Pausing
 * **Example:** Stop opening incidents during maintenance
 * ```typescript
 * yield* BetterStack.Incidents.NewRelicIntegration("new-relic", { name: "New Relic alerts", paused: true });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const NewRelicIntegration = Resource<NewRelicIntegration>(
  "BetterStack.Incidents.NewRelicIntegration",
);

export const NewRelicIntegrationProvider = () =>
  crud(NewRelicIntegration, {
    ops: {
      create: Incidents.createIncidentsNewRelicIntegration,
      read: Incidents.getIncidentsNewRelicIntegration,
      update: Incidents.updateIncidentsNewRelicIntegration,
      delete: Incidents.deleteIncidentsNewRelicIntegration,
      list: Incidents.listIncidentsNewRelicIntegration,
    },
    key: (integration) => ({ id: integration.id }),
    physicalName: { prop: "name" },
    nullOnRemove: ALERTING_NULL_ON_REMOVE,
    adoptBy: { match: matchByName },
    stables: ["id", "teamId", "teamName", "webhookUrl"],
  });
