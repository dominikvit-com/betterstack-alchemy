import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";
import {
  type IntegrationLookup,
  matchByName,
  ruleBasedCompare,
  normalizeRuleBased,
} from "./integrationFields.ts";

/**
 * Props of {@link IncomingWebhookIntegration}. The rule and field members
 * take the shared `AlertRule` / `AlertField` shapes (`integrationFields.ts`).
 */
export interface IncomingWebhookIntegrationProps
  extends
    Omit<Incidents.CreateIncidentsIncomingWebhookIntegrationRequest, "teamId" | "name">,
    TeamProp {
  /** The name shown in the dashboard. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link IncomingWebhookIntegration}: the integration as the API returns it, with its `url`. */
export interface IncomingWebhookIntegrationAttributes
  extends Incidents.IncidentsIncomingWebhookIntegration {}

/** Props for {@link IncomingWebhookIntegration.lookup}. */
export type IncomingWebhookIntegrationLookup =
  | IntegrationLookup
  | {
      /** The integration's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type IncomingWebhookIntegration = Resource<
  "BetterStack.Incidents.IncomingWebhookIntegration",
  IncomingWebhookIntegrationProps,
  IncomingWebhookIntegrationAttributes,
  never,
  Providers,
  IncomingWebhookIntegrationLookup
>;

/**
 * A webhook URL that opens incidents from the requests it receives. Better
 * Stack gives you a `url` (a secret, `Redacted`): point any tool that can
 * send an HTTP request at it. Fields you set pick values such as the cause
 * and title out of each request (`causeField`, `titleField`,
 * `otherStartedFields`, …), and rules decide whether a request opens
 * (`startedRuleType` + `startedRules`), acknowledges or resolves an incident.
 * Acknowledging and resolving by rule need alert id fields
 * (`startedAlertIdField` plus `acknowledgedAlertIdField` /
 * `resolvedAlertIdField`) so a later request finds its incident.
 *
 * Every prop updates in place except `teamId`, which replaces the
 * integration (and gives it a new `url`). `name` defaults to a generated
 * unique name. Removing `escalationPolicyId`, `teamWait`, `causeField`,
 * `titleField`, an alert id field or an `other*Fields` list clears it;
 * removing the rule lists or `metadata` keeps what the integration has
 * (send `[]` / `{}` to clear them).
 *
 * The API adds `createdAt`/`updatedAt` to every rule and returns every
 * member of a field (unset ones `null`, plus its role in `specialType`);
 * the attributes drop those, so they read like the props and an update
 * sends only what changed.
 *
 * @see https://betterstack.com/docs/uptime/incoming-webhooks/
 * @see https://betterstack.com/docs/uptime/api/list-all-incoming-webhooks/
 *
 * ### Opening and resolving incidents from a JSON payload
 * **Example:** `status: "firing"` opens, `status: "resolved"` resolves
 * ```typescript
 * const alertId: AlertField = { fieldTarget: "json", targetField: "alert.id", matchType: "match_everything" };
 * const hook = yield* BetterStack.Incidents.IncomingWebhookIntegration("alerts", {
 *   name: "Alerts from CI",
 *   startedRuleType: "any",
 *   startedRules: [{ ruleTarget: "json", targetField: "status", matchType: "equals", content: "firing" }],
 *   resolvedRuleType: "any",
 *   resolvedRules: [{ ruleTarget: "json", targetField: "status", matchType: "equals", content: "resolved" }],
 *   startedAlertIdField: alertId,
 *   resolvedAlertIdField: alertId,
 *   causeField: { fieldTarget: "json", targetField: "message", matchType: "match_everything" },
 *   titleField: { fieldTarget: "json", targetField: "title", matchType: "match_everything" },
 * });
 * ```
 *
 * ### Sending to the URL
 * **Example:** The request a CI job sends
 * ```typescript
 * const request = (url: string) =>
 *   new Request(url, {
 *     method: "POST",
 *     headers: { "content-type": "application/json" },
 *     body: JSON.stringify({ status: "firing", alert: { id: "deploy-42" }, title: "Deploy failed", message: "…" }),
 *   });
 * const firing = request(Redacted.value(webhookUrl));
 * ```
 *
 * @resource
 * @product Incidents
 */
export const IncomingWebhookIntegration = Resource<IncomingWebhookIntegration>(
  "BetterStack.Incidents.IncomingWebhookIntegration",
);

export const IncomingWebhookIntegrationProvider = () =>
  crud(IncomingWebhookIntegration, {
    ops: {
      create: Incidents.createIncidentsIncomingWebhookIntegration,
      read: Incidents.getIncidentsIncomingWebhookIntegration,
      update: Incidents.updateIncidentsIncomingWebhookIntegration,
      delete: Incidents.deleteIncidentsIncomingWebhookIntegration,
      list: Incidents.listIncidentsIncomingWebhookIntegration,
    },
    key: (integration) => ({ id: integration.id }),
    toAttributes: (integration) => ({ ...normalizeRuleBased(integration) }),
    // Rules and fields: the declared members must match what the API answers.
    compare: ruleBasedCompare,
    physicalName: { prop: "name" },
    nullOnRemove: [
      "escalationPolicyId",
      "teamWait",
      "causeField",
      "titleField",
      "startedAlertIdField",
      "acknowledgedAlertIdField",
      "resolvedAlertIdField",
      "otherStartedFields",
      "otherAcknowledgedFields",
      "otherResolvedFields",
    ],
    adoptBy: { match: matchByName },
    lookup: {
      match: (lookup, integration) => "name" in lookup && integration.name === lookup.name,
    },
    stables: ["id", "teamId", "teamName", "url", "createdAt"],
  });
