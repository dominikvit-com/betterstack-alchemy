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
 * Props of {@link IncomingEmailIntegration}. The rule and field members
 * take the shared `AlertRule` / `AlertField` shapes (`integrationFields.ts`).
 */
export interface IncomingEmailIntegrationProps
  extends
    Omit<Incidents.CreateIncidentsIncomingEmailIntegrationRequest, "teamId" | "name">,
    TeamProp {
  /** The name shown in the dashboard. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link IncomingEmailIntegration}: the integration as the API returns it, with the `emailAddress` that receives the alerts. */
export interface IncomingEmailIntegrationAttributes
  extends Incidents.IncidentsIncomingEmailIntegration {}

/** Props for {@link IncomingEmailIntegration.lookup}. */
export interface IncomingEmailIntegrationLookup extends IntegrationLookup {}

export type IncomingEmailIntegration = Resource<
  "BetterStack.Incidents.IncomingEmailIntegration",
  IncomingEmailIntegrationProps,
  IncomingEmailIntegrationAttributes,
  never,
  Providers,
  IncomingEmailIntegrationLookup
>;

/**
 * An e-mail address that opens incidents from the e-mails it receives.
 * Better Stack gives you an `emailAddress`: have the other system (a
 * legacy monitoring tool, a cron daemon's `MAILTO`, a vendor's status
 * e-mails) send its alerts there. Fields you set pick values such as the
 * cause out of each e-mail (`fieldTarget`: `from_email`, `subject` or
 * `body`), and rules decide whether an e-mail opens (`startedRuleType` +
 * `startedRules`), acknowledges or resolves an incident. By default the
 * cause is the whole subject.
 *
 * Every prop updates in place except `teamId`, which replaces the
 * integration (and gives it a new `emailAddress`). `name` defaults to a
 * generated unique name. Removing `escalationPolicyId`, `teamWait`,
 * `titleField`, an alert id field or an `other*Fields` list clears it;
 * removing `causeField`, the rule lists or `metadata` keeps what the
 * integration has.
 *
 * The API adds `createdAt`/`updatedAt` to every rule and returns every
 * member of a field (unset ones `null`, plus its role in `specialType`);
 * the attributes drop those, so they read like the props and an update
 * sends only what changed.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-email-integrations/
 *
 * ### Opening incidents from alert e-mails
 * **Example:** Subjects starting with `[ALERT]` open, `[OK]` resolve
 * ```typescript
 * const subjectId: AlertField = { fieldTarget: "subject", matchType: "match_after", content: "] " };
 * const inbox = yield* BetterStack.Incidents.IncomingEmailIntegration("legacy-alerts", {
 *   startedRuleType: "any",
 *   startedRules: [{ ruleTarget: "subject", matchType: "contains", content: "[ALERT]" }],
 *   resolvedRuleType: "any",
 *   resolvedRules: [{ ruleTarget: "subject", matchType: "contains", content: "[OK]" }],
 *   startedAlertIdField: subjectId,
 *   resolvedAlertIdField: subjectId,
 * });
 * ```
 *
 * ### Pointing the other system at it
 * **Example:** A crontab `MAILTO` line from the deployed address
 * ```typescript
 * const crontab = (address: string) => `MAILTO=${address}\n0 3 * * * /usr/local/bin/backup`;
 * const line = crontab(inbox.emailAddress ?? "");
 * ```
 *
 * @resource
 * @product Incidents
 */
export const IncomingEmailIntegration = Resource<IncomingEmailIntegration>(
  "BetterStack.Incidents.IncomingEmailIntegration",
);

export const IncomingEmailIntegrationProvider = () =>
  crud(IncomingEmailIntegration, {
    ops: {
      create: Incidents.createIncidentsIncomingEmailIntegration,
      read: Incidents.getIncidentsIncomingEmailIntegration,
      update: Incidents.updateIncidentsIncomingEmailIntegration,
      delete: Incidents.deleteIncidentsIncomingEmailIntegration,
      list: Incidents.listIncidentsIncomingEmailIntegration,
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
      "startedAlertIdField",
      "acknowledgedAlertIdField",
      "resolvedAlertIdField",
      "otherStartedFields",
      "otherAcknowledgedFields",
      "otherResolvedFields",
    ],
    adoptBy: { match: matchByName },
    stables: ["id", "teamId", "teamName", "emailAddress", "createdAt"],
  });
