import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";
import { type IntegrationLookup, matchByName } from "./integrationFields.ts";

/** Props of {@link OutgoingEmailIntegration}. */
export interface OutgoingEmailIntegrationProps
  extends
    Omit<Incidents.CreateIncidentsOutgoingEmailIntegrationRequest, "teamId" | "name">,
    TeamProp {
  /** The name shown in the dashboard. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link OutgoingEmailIntegration}: the integration as the API returns it. */
export interface OutgoingEmailIntegrationAttributes
  extends Incidents.IncidentsOutgoingEmailIntegration {}

/** Props for {@link OutgoingEmailIntegration.lookup}. */
export interface OutgoingEmailIntegrationLookup extends IntegrationLookup {}

export type OutgoingEmailIntegration = Resource<
  "BetterStack.Incidents.OutgoingEmailIntegration",
  OutgoingEmailIntegrationProps,
  OutgoingEmailIntegrationAttributes,
  never,
  Providers,
  OutgoingEmailIntegrationLookup
>;

/**
 * Sends e-mails about your incidents to addresses outside Better Stack, such
 * as a customer's distribution list. `recipients` are objects with an
 * `email` and up to 10 extra text keys (rendered as `$RECIPIENT.<key>` in
 * templates). The `onIncident*` toggles pick the stages that send an
 * e-mail, and `templates` replace the default subject, title and body per
 * stage (`$NAME`, `$CAUSE`, `$INCIDENT_URL`, `$METADATA.Key`, …).
 *
 * Every prop updates in place except `teamId`, which replaces the
 * integration. A `recipients` or `templates` list replaces the whole list;
 * removing `templates` from the config keeps the integration's templates
 * (send `[]` to drop them all). `name` defaults to a generated unique name.
 * `paused` is read-only here.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-outgoing-email-integrations/
 *
 * ### E-mailing a customer about their incidents
 * **Example:** Started and resolved, with a custom subject
 * ```typescript
 * yield* BetterStack.Incidents.OutgoingEmailIntegration("customer-updates", {
 *   name: "ACME status e-mails",
 *   recipients: [{ email: "oncall@acme.example" }],
 *   onIncidentStarted: true,
 *   onIncidentResolved: true,
 *   onIncidentAcknowledged: false,
 *   onIncidentReopened: false,
 *   onIncidentComment: false,
 *   templates: [{ incidentStage: "started", subject: "[ACME] $NAME is down", title: null, body: null }],
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const OutgoingEmailIntegration = Resource<OutgoingEmailIntegration>(
  "BetterStack.Incidents.OutgoingEmailIntegration",
);

export const OutgoingEmailIntegrationProvider = () =>
  crud(OutgoingEmailIntegration, {
    ops: {
      create: Incidents.createIncidentsOutgoingEmailIntegration,
      read: Incidents.getIncidentsOutgoingEmailIntegration,
      update: Incidents.updateIncidentsOutgoingEmailIntegration,
      delete: Incidents.deleteIncidentsOutgoingEmailIntegration,
      list: Incidents.listIncidentsOutgoingEmailIntegration,
    },
    key: (integration) => ({ id: integration.id }),
    physicalName: { prop: "name" },
    adoptBy: { match: matchByName },
    stables: ["id", "teamId", "teamName"],
  });
