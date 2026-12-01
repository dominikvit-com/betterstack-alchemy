/**
 * Shapes and settings shared by the Incidents alert integrations, so each
 * integration file only states what is its own.
 *
 * Three families share most of their shape:
 *
 * - **Alerting integrations** (`AwsCloudWatchIntegration`, `AzureIntegration`,
 *   `DatadogIntegration`, `ElasticIntegration`, `GoogleMonitoringIntegration`,
 *   `GrafanaIntegration`, `NewRelicIntegration`, `PrometheusIntegration`):
 *   Better Stack gives you a `webhookUrl` to paste into the other tool, and
 *   the alerts that tool sends there open incidents. They share the
 *   {@link AlertingProps} (who is alerted and how) and nothing else, except
 *   `alertingRule` on Datadog and New Relic.
 * - **Rule-based incoming integrations** (`AmazonSnsIntegration`,
 *   `IncomingEmailIntegration`, `IncomingWebhookIntegration`): the same
 *   alerting props, plus rules that decide whether a notification opens,
 *   acknowledges or resolves an incident ({@link AlertRule},
 *   {@link AlertRuleType}) and fields that extract the cause, title, alert id
 *   and custom metadata from it ({@link AlertField}).
 * - **Outgoing integrations** (`OutgoingEmailIntegration`,
 *   `OutgoingPagerDutyIntegration`, `OutgoingWebhookIntegration`,
 *   `SplunkOnCallIntegration`) send incidents somewhere else; take-over
 *   integrations (`JiraIntegration`, `LinearIntegration`) are connected in
 *   the Better Stack web app and only configured from here.
 *
 * The SDK generates one type per integration and member (they are
 * structurally the same); the aliases here name the shared shape once, so a
 * rule or field written for one integration can be reused on another.
 */
import type * as Incidents from "../sdk/services/incidents.ts";

/**
 * Who an incident alerts, and how. Shared by every incoming integration;
 * the members are documented on each integration's props.
 */
export type AlertingProps = Pick<
  Incidents.CreateIncidentsGrafanaIntegrationRequest,
  "escalationPolicyId" | "paused" | "call" | "sms" | "email" | "push" | "criticalAlert" | "teamWait"
>;

/**
 * How to extract one value (the cause, the title, an alert id, or a custom
 * metadata field) from an incoming notification: which part of the payload
 * to read (`fieldTarget`: `json`, `header`, `query_string`, `body`, `xml`,
 * `sns_envelope` for Amazon SNS; `from_email`, `subject`, `body` for
 * e-mail), which value (`targetField`, such as
 * `alert.id`), and what to keep of it (`matchType`, with `content`,
 * `contentBefore`, `contentAfter`). Custom fields also have a `name`, the
 * metadata key their value is saved under.
 *
 * **Example:** The cause is the `message` member of a JSON body
 * ```typescript
 * const cause: AlertField = { fieldTarget: "json", targetField: "message", matchType: "match_everything" };
 * ```
 */
export type AlertField = Incidents.CreateIncidentsIncomingWebhookIntegrationRequestCauseField;

/**
 * One condition an incoming notification is checked against: the value
 * `targetField` names in `ruleTarget` (`json`, `header`, `query_string`,
 * `body`, `xml`, `sns_envelope`; `from_email`, `subject`, `body` for e-mail)
 * compared with `content` by `matchType`
 * (`equals`, `contains`, `matches_regex` and their `_not` forms).
 *
 * **Example:** Open an incident when `status` is `firing`
 * ```typescript
 * const firing: AlertRule = { ruleTarget: "json", targetField: "status", matchType: "equals", content: "firing" };
 * ```
 */
export type AlertRule = Incidents.CreateIncidentsIncomingWebhookIntegrationRequestStartedRulesItem;

/**
 * How a list of {@link AlertRule}s combines: `unused` (the stage is not
 * driven by rules), `any` (one rule matching is enough) or `all`.
 * Acknowledging and resolving by rule also need the started and the
 * acknowledged/resolved alert id fields, so the notification finds its
 * incident.
 */
export type AlertRuleType =
  Incidents.CreateIncidentsIncomingWebhookIntegrationRequestStartedRuleType;

/** Props for the `lookup` of every integration: find one this stack doesn't manage. */
export interface IntegrationLookup {
  /** The integration's id. */
  id: string;
  /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

/**
 * Alerting props cleared with `null` when removed from the config (the
 * catalog's `nullableOnUpdateFields`, minus `name`, which is generated when
 * omitted): removing `escalationPolicyId` alerts the on-call person directly
 * again, removing `teamWait` never escalates to the whole team.
 */
export const ALERTING_NULL_ON_REMOVE = ["escalationPolicyId", "teamWait"] as const;

/**
 * `adoptBy.match` for integrations with an optional `name`: an existing
 * integration with the same explicit name is adopted (with `--adopt`); a
 * generated name never matches anything.
 */
export const matchByName = (props: { readonly name?: string | null | undefined }) =>
  props.name === undefined || props.name === null
    ? undefined
    : (item: { readonly name?: string | null | undefined }) => item.name === props.name;

const RULE_LISTS = ["startedRules", "acknowledgedRules", "resolvedRules"] as const;
const FIELD_ROLES = {
  causeField: "cause",
  titleField: "title",
  startedAlertIdField: "alert_id",
  acknowledgedAlertIdField: "alert_id",
  resolvedAlertIdField: "alert_id",
} as const;
const FIELD_LISTS = [
  "otherStartedFields",
  "otherAcknowledgedFields",
  "otherResolvedFields",
] as const;

const withoutNulls = (value: unknown): unknown =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null))
    : value;

/**
 * A rule-based integration as the props would state it, so a redeploy
 * compares like with like: rule items lose the `createdAt`/`updatedAt` the
 * API adds to each rule; extraction fields lose their `null` members and
 * the `specialType` their member already implies (`causeField` is `cause`,
 * `titleField` `title`, the alert id fields `alert_id`, custom fields
 * `null`). Nothing the config can set is dropped.
 */
export const normalizeRuleBased = <T extends object>(integration: T): T => {
  const out = { ...integration } as Record<string, unknown>;
  for (const key of RULE_LISTS) {
    const rules = out[key];
    if (Array.isArray(rules)) {
      out[key] = rules.map((rule) => {
        const { createdAt: _c, updatedAt: _u, ...kept } = rule as Record<string, unknown>;
        return kept;
      });
    }
  }
  for (const [key, role] of Object.entries(FIELD_ROLES)) {
    const field = out[key];
    if (field !== null && typeof field === "object") {
      const { specialType, ...kept } = withoutNulls(field) as Record<string, unknown>;
      out[key] =
        specialType === undefined || specialType === role ? kept : { ...kept, specialType };
    }
  }
  for (const key of FIELD_LISTS) {
    const fields = out[key];
    if (Array.isArray(fields)) out[key] = fields.map(withoutNulls);
  }
  return out as T;
};

/**
 * `crud`'s `compare` for a rule-based integration: the rule lists and the
 * extraction fields are compared as subsets of what the API answers (it adds
 * `createdAt`/`updatedAt` to each rule, `null` members and the implied
 * `specialType` to each field), so a redeploy that declares them never
 * re-sends them.
 */
export const ruleBasedCompare = Object.fromEntries(
  [...RULE_LISTS, ...Object.keys(FIELD_ROLES), ...FIELD_LISTS].map((key) => [key, "subset"]),
) as {
  readonly [
    K in (typeof RULE_LISTS)[number] | keyof typeof FIELD_ROLES | (typeof FIELD_LISTS)[number]
  ]: "subset";
};
