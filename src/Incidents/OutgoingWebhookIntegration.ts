import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";
import { type IntegrationLookup, matchByName } from "./integrationFields.ts";

/** Props of {@link OutgoingWebhookIntegration}. */
export interface OutgoingWebhookIntegrationProps
  extends
    Omit<Incidents.CreateIncidentsOutgoingWebhookIntegrationRequest, "teamId" | "name">,
    TeamProp {
  /** The name shown in the dashboard. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/**
 * Attributes of {@link OutgoingWebhookIntegration}: the integration as the
 * API returns it, plus the id of its saved request template. The template
 * itself (`customWebhookTemplateAttributes`) is never returned.
 */
export interface OutgoingWebhookIntegrationAttributes extends Omit<
  Incidents.IncidentsOutgoingWebhookIntegration,
  "relationships"
> {
  /** Id of the saved custom request template, `undefined` when the webhook sends the default body. */
  customWebhookTemplateId?: string | undefined;
}

/** Props for {@link OutgoingWebhookIntegration.lookup}. */
export interface OutgoingWebhookIntegrationLookup extends IntegrationLookup {}

export type OutgoingWebhookIntegration = Resource<
  "BetterStack.Incidents.OutgoingWebhookIntegration",
  OutgoingWebhookIntegrationProps,
  OutgoingWebhookIntegrationAttributes,
  never,
  Providers,
  OutgoingWebhookIntegrationLookup
>;

/**
 * An outgoing webhook integration sends a request to your `url` when an
 * incident (`triggerType: "incident_change"`), an on-call shift
 * (`on_call_change`) or a monitor (`monitor_change`) changes. For incidents,
 * the `onIncident*` toggles pick the events. Without a custom template the
 * body is the incident, shift or monitor as JSON under `data`;
 * `customWebhookTemplateAttributes` sets the method, headers, body template
 * (`$INCIDENT_ID`, `$NAME`, `$CAUSE`, … see the Better Stack docs) and basic
 * auth (`authPassword` is `Redacted`).
 *
 * `triggerType` and `teamId` replace the integration; everything else
 * updates in place. The API never returns the template, so changes to
 * `customWebhookTemplateAttributes` are detected against the previous
 * deploy and the saved template is edited in place (its id is sent along);
 * removing the template from the config keeps the saved one. `name`
 * defaults to a generated unique name. `paused: true` stops its requests.
 *
 * Header values and `authUsername` are plain strings in the SDK (the API
 * description does not mark them sensitive): keep secrets in `authPassword`.
 *
 * @see https://betterstack.com/docs/uptime/webhooks/
 * @see https://betterstack.com/docs/uptime/api/list-all-outgoing-webhook-integrations/
 *
 * ### Incidents to your own endpoint
 * **Example:** Started and resolved incidents as a custom JSON body
 * ```typescript
 * yield* BetterStack.Incidents.OutgoingWebhookIntegration("ops-hook", {
 *   name: "Incidents to ops tooling",
 *   url: "https://ops.example.com/hooks/better-stack",
 *   triggerType: "incident_change",
 *   onIncidentStarted: true,
 *   onIncidentResolved: true,
 *   onIncidentAcknowledged: false,
 *   onIncidentReopened: false,
 *   onIncidentComment: false,
 *   customWebhookTemplateAttributes: {
 *     httpMethod: "post",
 *     headersTemplate: [{ name: "Content-Type", value: "application/json" }],
 *     bodyTemplate: '{"incident":"$INCIDENT_ID","status":"$STATUS","cause":"$CAUSE"}',
 *     authUsername: "better-stack",
 *     authPassword: Redacted.make(process.env.OPS_HOOK_PASSWORD ?? ""),
 *   },
 * });
 * ```
 *
 * ### On-call changes
 * **Example:** Tell a chat bot who is on call
 * ```typescript
 * yield* BetterStack.Incidents.OutgoingWebhookIntegration("on-call", {
 *   url: "https://bot.example.com/on-call",
 *   triggerType: "on_call_change",
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const OutgoingWebhookIntegration = Resource<OutgoingWebhookIntegration>(
  "BetterStack.Incidents.OutgoingWebhookIntegration",
);

/**
 * The update operation, editing the saved template in place: a template
 * sent without an `id` would be saved as a new one, so the current
 * template's id is read and sent along.
 */
const updateTemplateInPlace = Object.assign(
  (input: Incidents.UpdateIncidentsOutgoingWebhookIntegrationRequest) => {
    const template = input.customWebhookTemplateAttributes;
    if (template === undefined || template === null || template.id !== undefined) {
      return Incidents.updateIncidentsOutgoingWebhookIntegration(input);
    }
    return Effect.flatMap(
      Incidents.getIncidentsOutgoingWebhookIntegration({ id: input.id, teamId: input.teamId }),
      (current) => {
        const id = current.relationships?.customWebhookTemplate?.data?.id;
        return Incidents.updateIncidentsOutgoingWebhookIntegration(
          id === undefined
            ? input
            : { ...input, customWebhookTemplateAttributes: { ...template, id } },
        );
      },
    );
  },
  { input: Incidents.updateIncidentsOutgoingWebhookIntegration.input },
);

export const OutgoingWebhookIntegrationProvider = () =>
  crud(OutgoingWebhookIntegration, {
    ops: {
      create: Incidents.createIncidentsOutgoingWebhookIntegration,
      read: Incidents.getIncidentsOutgoingWebhookIntegration,
      update: updateTemplateInPlace,
      delete: Incidents.deleteIncidentsOutgoingWebhookIntegration,
      list: Incidents.listIncidentsOutgoingWebhookIntegration,
    },
    key: (integration) => ({ id: integration.id }),
    toAttributes: ({ relationships, ...integration }) => ({
      ...integration,
      customWebhookTemplateId: relationships?.customWebhookTemplate?.data?.id ?? undefined,
    }),
    physicalName: { prop: "name" },
    adoptBy: { match: matchByName },
    stables: ["id", "teamId", "teamName", "triggerType"],
  });
