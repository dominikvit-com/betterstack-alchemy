import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";
import { type IntegrationLookup, matchByName } from "./integrationFields.ts";

/** Props of {@link SplunkOnCallIntegration}. */
export interface SplunkOnCallIntegrationProps
  extends
    Omit<Incidents.CreateIncidentsSplunkOnCallIntegrationRequest, "teamId" | "name">,
    TeamProp {
  /** Integration name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link SplunkOnCallIntegration}: the integration as the API returns it (`url` stays `Redacted`). */
export interface SplunkOnCallIntegrationAttributes
  extends Incidents.IncidentsSplunkOnCallIntegration {}

/** Props for {@link SplunkOnCallIntegration.lookup}. */
export interface SplunkOnCallIntegrationLookup extends IntegrationLookup {}

export type SplunkOnCallIntegration = Resource<
  "BetterStack.Incidents.SplunkOnCallIntegration",
  SplunkOnCallIntegrationProps,
  SplunkOnCallIntegrationAttributes,
  never,
  Providers,
  SplunkOnCallIntegrationLookup
>;

/**
 * Sends your incidents to Splunk On-Call (formerly VictorOps). In Splunk
 * On-Call, enable the **REST Endpoint** integration and copy its URL, with
 * your routing key at the end, into `url`, a secret (`Redacted`) since it
 * carries the API key. Incidents without an escalation policy reach Splunk
 * On-Call when `notifyAlongsidePrimaryResponder` is on; with an escalation
 * policy, only when a step of the policy notifies this integration.
 *
 * Every prop updates in place (`url` included) except `teamId`, which
 * replaces the integration. `name` defaults to a generated unique name.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-splunk-on-call-integrations/
 *
 * ### Sending incidents to Splunk On-Call
 * **Example:** The REST endpoint from the environment
 * ```typescript
 * yield* BetterStack.Incidents.SplunkOnCallIntegration("victorops", {
 *   name: "Splunk On-Call",
 *   url: Redacted.make(process.env.SPLUNK_ON_CALL_URL ?? ""),
 *   notifyAlongsidePrimaryResponder: true,
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const SplunkOnCallIntegration = Resource<SplunkOnCallIntegration>(
  "BetterStack.Incidents.SplunkOnCallIntegration",
);

export const SplunkOnCallIntegrationProvider = () =>
  crud(SplunkOnCallIntegration, {
    ops: {
      create: Incidents.createIncidentsSplunkOnCallIntegration,
      read: Incidents.getIncidentsSplunkOnCallIntegration,
      update: Incidents.updateIncidentsSplunkOnCallIntegration,
      delete: Incidents.deleteIncidentsSplunkOnCallIntegration,
      list: Incidents.listIncidentsSplunkOnCallIntegration,
    },
    key: (integration) => ({ id: integration.id }),
    physicalName: { prop: "name" },
    adoptBy: { match: matchByName },
    stables: ["id", "teamId", "teamName"],
  });
