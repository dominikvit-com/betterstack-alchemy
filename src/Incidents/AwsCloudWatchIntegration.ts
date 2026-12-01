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

/** Props of {@link AwsCloudWatchIntegration}. */
export interface AwsCloudWatchIntegrationProps
  extends
    Omit<Incidents.CreateIncidentsAwsCloudwatchIntegrationRequest, "teamId" | "name">,
    TeamProp {
  /** Integration name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link AwsCloudWatchIntegration}: the integration as the API returns it, with its `webhookUrl`. */
export interface AwsCloudWatchIntegrationAttributes
  extends Incidents.IncidentsAwsCloudWatchIntegration {}

/** Props for {@link AwsCloudWatchIntegration.lookup}. */
export interface AwsCloudWatchIntegrationLookup extends IntegrationLookup {}

export type AwsCloudWatchIntegration = Resource<
  "BetterStack.Incidents.AwsCloudWatchIntegration",
  AwsCloudWatchIntegrationProps,
  AwsCloudWatchIntegrationAttributes,
  never,
  Providers,
  AwsCloudWatchIntegrationLookup
>;

/**
 * Receives alerts from AWS CloudWatch and opens Better Stack incidents.
 * Better Stack gives you a `webhookUrl` (a secret, `Redacted`): in AWS,
 * subscribe it as an HTTPS endpoint to an SNS topic and make that topic the
 * action of your CloudWatch alarms. An alarm going to `ALARM` opens an
 * incident, going back to `OK` resolves it.
 *
 * Every prop updates in place except `teamId`, which replaces the
 * integration (and gives it a new `webhookUrl`). `name` defaults to a
 * generated unique name. Removing `escalationPolicyId` or `teamWait` clears
 * them. Without an escalation policy, `call`/`sms`/`email`/`push`/
 * `criticalAlert` decide how the current on-call person is alerted.
 *
 * @see https://betterstack.com/docs/uptime/aws-cloudwatch/
 * @see https://betterstack.com/docs/uptime/api/list-all-aws-cloudwatch-integrations/
 *
 * ### Creating a AWS CloudWatch integration
 * **Example:** Alert through an escalation policy
 * ```typescript
 * const integration = yield* BetterStack.Incidents.AwsCloudWatchIntegration("aws-cloudwatch", {
 *   name: "AWS CloudWatch alerts",
 *   escalationPolicyId: policyId,
 * });
 * ```
 *
 * ### Pasting the webhook URL into AWS CloudWatch
 * The URL is a secret: export it from the stack and paste it into
 * AWS CloudWatch, or hand it to whatever provisions AWS CloudWatch.
 *
 * **Example:** A stack output
 * ```typescript
 * const integration = yield* BetterStack.Incidents.AwsCloudWatchIntegration("alerts", { escalationPolicyId: policyId });
 * return { webhookUrl: integration.webhookUrl };
 * ```
 *
 * ### Pausing
 * **Example:** Stop opening incidents during maintenance
 * ```typescript
 * yield* BetterStack.Incidents.AwsCloudWatchIntegration("aws-cloudwatch", { name: "AWS CloudWatch alerts", paused: true });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const AwsCloudWatchIntegration = Resource<AwsCloudWatchIntegration>(
  "BetterStack.Incidents.AwsCloudWatchIntegration",
);

export const AwsCloudWatchIntegrationProvider = () =>
  crud(AwsCloudWatchIntegration, {
    ops: {
      create: Incidents.createIncidentsAwsCloudwatchIntegration,
      read: Incidents.getIncidentsAwsCloudwatchIntegration,
      update: Incidents.updateIncidentsAwsCloudwatchIntegration,
      delete: Incidents.deleteIncidentsAwsCloudwatchIntegration,
      list: Incidents.listIncidentsAwsCloudwatchIntegration,
    },
    key: (integration) => ({ id: integration.id }),
    physicalName: { prop: "name" },
    nullOnRemove: ALERTING_NULL_ON_REMOVE,
    adoptBy: { match: matchByName },
    stables: ["id", "teamId", "teamName", "webhookUrl"],
  });
