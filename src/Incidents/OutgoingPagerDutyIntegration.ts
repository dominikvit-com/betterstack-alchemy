import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";
import { type IntegrationLookup, matchByName } from "./integrationFields.ts";

/** Props of {@link OutgoingPagerDutyIntegration}. */
export interface OutgoingPagerDutyIntegrationProps
  extends
    Omit<Incidents.CreateIncidentsOutgoingPagerdutyIntegrationRequest, "teamId" | "name">,
    TeamProp {
  /** Integration name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link OutgoingPagerDutyIntegration}: the integration as the API returns it (`key` stays `Redacted`). */
export interface OutgoingPagerDutyIntegrationAttributes
  extends Incidents.IncidentsOutgoingPagerDutyIntegration {}

/** Props for {@link OutgoingPagerDutyIntegration.lookup}. */
export interface OutgoingPagerDutyIntegrationLookup extends IntegrationLookup {}

export type OutgoingPagerDutyIntegration = Resource<
  "BetterStack.Incidents.OutgoingPagerDutyIntegration",
  OutgoingPagerDutyIntegrationProps,
  OutgoingPagerDutyIntegrationAttributes,
  never,
  Providers,
  OutgoingPagerDutyIntegrationLookup
>;

/**
 * Forwards Better Stack incidents to a PagerDuty service. In PagerDuty, add
 * an **Events API V2** integration to the service and copy its integration
 * key (the routing key) into `key`, a secret (`Redacted`). Better Stack
 * sends incidents to that service with the PagerDuty `severity` you choose.
 * Incidents without an escalation policy reach it when
 * `notifyAlongsidePrimaryResponder` is on; with an escalation policy, only
 * when a step of the policy notifies this integration.
 *
 * Every prop updates in place (`key` included) except `teamId`, which
 * replaces the integration. `name` defaults to a generated unique name.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-pagerduty-integrations/
 *
 * ### Forwarding incidents to PagerDuty
 * **Example:** A routing key from the environment
 * ```typescript
 * yield* BetterStack.Incidents.OutgoingPagerDutyIntegration("pagerduty", {
 *   name: "PagerDuty (payments)",
 *   key: Redacted.make(process.env.PAGERDUTY_ROUTING_KEY ?? ""),
 *   severity: "critical",
 *   notifyAlongsidePrimaryResponder: true,
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const OutgoingPagerDutyIntegration = Resource<OutgoingPagerDutyIntegration>(
  "BetterStack.Incidents.OutgoingPagerDutyIntegration",
);

export const OutgoingPagerDutyIntegrationProvider = () =>
  crud(OutgoingPagerDutyIntegration, {
    ops: {
      create: Incidents.createIncidentsOutgoingPagerdutyIntegration,
      read: Incidents.getIncidentsOutgoingPagerdutyIntegration,
      update: Incidents.updateIncidentsOutgoingPagerdutyIntegration,
      delete: Incidents.deleteIncidentsOutgoingPagerdutyIntegration,
      list: Incidents.listIncidentsOutgoingPagerdutyIntegration,
    },
    key: (integration) => ({ id: integration.id }),
    physicalName: { prop: "name" },
    adoptBy: { match: matchByName },
    stables: ["id", "teamId", "teamName"],
  });
