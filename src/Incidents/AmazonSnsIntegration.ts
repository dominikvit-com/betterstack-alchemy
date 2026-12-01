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
 * Props of {@link AmazonSnsIntegration}. The rule and field members
 * take the shared `AlertRule` / `AlertField` shapes (`integrationFields.ts`).
 */
export interface AmazonSnsIntegrationProps
  extends Omit<Incidents.CreateIncidentsAmazonSnsIntegrationRequest, "teamId" | "name">, TeamProp {
  /** The name shown in the dashboard. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link AmazonSnsIntegration}: the integration as the API returns it, with the `url` to subscribe and the subscription's `subscriptionState` and `topicArn`. */
export interface AmazonSnsIntegrationAttributes extends Incidents.IncidentsAmazonSnsIntegration {}

/** Props for {@link AmazonSnsIntegration.lookup}. */
export type AmazonSnsIntegrationLookup =
  | IntegrationLookup
  | {
      /** The integration's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type AmazonSnsIntegration = Resource<
  "BetterStack.Incidents.AmazonSnsIntegration",
  AmazonSnsIntegrationProps,
  AmazonSnsIntegrationAttributes,
  never,
  Providers,
  AmazonSnsIntegrationLookup
>;

/**
 * An Amazon SNS integration opens incidents from the notifications your
 * Amazon SNS topic sends. Better Stack gives you a `url` (a secret,
 * `Redacted`): in AWS, subscribe it to your topic with the **HTTPS**
 * protocol and leave **raw message delivery** off (otherwise every
 * notification is refused with `400`). Better Stack confirms the
 * subscription itself; `subscriptionState` turns from `awaiting` to `active`
 * and `topicArn` shows the topic once AWS has confirmed it.
 *
 * Rules you set decide which notifications open (`startedRuleType` +
 * `startedRules`), acknowledge or resolve an incident, and fields pick the
 * cause, title and alert id out of the message (`json`, `xml`, `body`) or
 * out of the SNS envelope (`sns_envelope`, e.g. its `Subject`). By default
 * the title is the envelope's `Subject` and the cause the whole message.
 *
 * Every prop updates in place except `teamId`, which replaces the
 * integration (and gives it a new `url`). `name` defaults to a generated
 * unique name. Removing `escalationPolicyId`, `teamWait`, `titleField`, the
 * acknowledged/resolved alert id fields or an `other*Fields` list clears it;
 * removing `causeField`, `startedAlertIdField`, the rule lists or `metadata`
 * keeps what the integration has.
 *
 * The API adds `createdAt`/`updatedAt` to every rule and returns every
 * member of a field (unset ones `null`, plus its role in `specialType`);
 * the attributes drop those, so they read like the props and an update
 * sends only what changed.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-amazon-sns-integrations/
 *
 * ### Opening incidents from CloudWatch alarms published to SNS
 * **Example:** `NewStateValue` `ALARM` opens, `OK` resolves
 * ```typescript
 * const alarmName: AlertField = { fieldTarget: "json", targetField: "AlarmName", matchType: "match_everything" };
 * const sns = yield* BetterStack.Incidents.AmazonSnsIntegration("alarms", {
 *   startedRuleType: "any",
 *   startedRules: [{ ruleTarget: "json", targetField: "NewStateValue", matchType: "equals", content: "ALARM" }],
 *   resolvedRuleType: "any",
 *   resolvedRules: [{ ruleTarget: "json", targetField: "NewStateValue", matchType: "equals", content: "OK" }],
 *   startedAlertIdField: alarmName,
 *   resolvedAlertIdField: alarmName,
 *   causeField: { fieldTarget: "json", targetField: "NewStateReason", matchType: "match_everything" },
 * });
 * ```
 *
 * ### Subscribing the topic
 * **Example:** The `aws sns subscribe` arguments for the deployed URL
 * ```typescript
 * const subscribe = (topicArn: string, endpoint: string) => [
 *   "sns", "subscribe", "--topic-arn", topicArn, "--protocol", "https", "--notification-endpoint", endpoint,
 * ];
 * const args = subscribe("arn:aws:sns:us-east-1:123456789012:alarms", Redacted.value(endpointUrl));
 * ```
 *
 * @resource
 * @product Incidents
 */
export const AmazonSnsIntegration = Resource<AmazonSnsIntegration>(
  "BetterStack.Incidents.AmazonSnsIntegration",
);

export const AmazonSnsIntegrationProvider = () =>
  crud(AmazonSnsIntegration, {
    ops: {
      create: Incidents.createIncidentsAmazonSnsIntegration,
      read: Incidents.getIncidentsAmazonSnsIntegration,
      update: Incidents.updateIncidentsAmazonSnsIntegration,
      delete: Incidents.deleteIncidentsAmazonSnsIntegration,
      list: Incidents.listIncidentsAmazonSnsIntegration,
    },
    key: (integration) => ({ id: integration.id }),
    toAttributes: (integration) => ({ ...normalizeRuleBased(integration) }),
    // Rules and fields: the declared members must match what the API answers.
    compare: ruleBasedCompare,
    physicalName: { prop: "name" },
    nullOnRemove: [
      "escalationPolicyId",
      "teamWait",
      "titleField",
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
