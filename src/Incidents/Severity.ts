import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link Severity}. */
export interface SeverityProps
  extends Omit<Incidents.CreateSeverityRequest, "teamId" | "name">, TeamProp {
  /**
   * The severity's name, unique within the team, ignoring case. Defaults to a
   * unique name generated from the stack, stage and logical id.
   */
  name?: string;
}

/** Attributes of {@link Severity}: the severity as the API returns it. */
export interface SeverityAttributes extends Incidents.Severity {}

/** Props for {@link Severity.lookup}: find a severity this stack doesn't manage. */
export type SeverityLookup =
  | {
      /** The severity's id. */
      id: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The severity's name, matched ignoring case (names are unique in the team that way). */
      name: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type Severity = Resource<
  "BetterStack.Incidents.Severity",
  SeverityProps,
  SeverityAttributes,
  never,
  Providers,
  SeverityLookup
>;

/**
 * A Better Stack severity: a named alerting level, such as low or high, that
 * sets how people are alerted (phone call, SMS, e-mail, push, critical alert)
 * when an {@link EscalationPolicy} step uses it through its `severityId`.
 * Creating a severity alerts nobody; only an incident escalated through a
 * step that uses it does.
 *
 * Every prop updates in place; `teamId` replaces the severity. `name`
 * defaults to a generated unique name. Removing `severityGroupId` takes the
 * severity out of its {@link SeverityGroup}. A severity referenced by a policy
 * step can't be deleted until the step changes, so delete the policy first
 * (Alchemy does, when the policy references `severity.id`).
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-severities/
 *
 * ### Creating a severity
 * **Example:** An e-mail-only severity for low-urgency alerts
 * ```typescript
 * const low = yield* BetterStack.Incidents.Severity("low", {
 *   name: "Low",
 *   email: true,
 *   push: false,
 *   sms: false,
 *   call: false,
 * });
 * ```
 *
 * ### Using a severity in an escalation policy
 * **Example:** Page the on-call person with a critical alert
 * ```typescript
 * const critical = yield* BetterStack.Incidents.Severity("critical", {
 *   name: "Critical",
 *   call: true,
 *   push: true,
 *   criticalAlert: true,
 * });
 * yield* BetterStack.Incidents.EscalationPolicy("on-call", {
 *   name: "On-call",
 *   steps: [
 *     {
 *       type: "escalation",
 *       waitBefore: 0,
 *       severityId: critical.id,
 *       stepMembers: [{ type: "current_on_call" }],
 *     },
 *   ],
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const Severity = Resource<Severity>("BetterStack.Incidents.Severity");

const sameName = (a: string | null | undefined, b: string | undefined) =>
  a != null && b !== undefined && a.toLowerCase() === b.toLowerCase();

export const SeverityProvider = () =>
  crud(Severity, {
    ops: {
      create: Incidents.createSeverity,
      read: Incidents.getSeverity,
      update: Incidents.updateSeverity,
      delete: Incidents.deleteSeverity,
      list: Incidents.listSeverity,
    },
    key: (severity) => ({ id: severity.id }),
    physicalName: { prop: "name" },
    nullOnRemove: ["severityGroupId"],
    // Adopt a severity with the same explicit name (unique within the team, ignoring case).
    // Names are unique within the team, ignoring case: adoption and lookup compare them so.
    adoptBy: {
      match: (props) =>
        props.name === undefined ? undefined : (severity) => sameName(severity.name, props.name),
    },
    lookup: {
      match: (lookup, severity) => "name" in lookup && sameName(severity.name, lookup.name),
    },
    stables: ["id", "teamId"],
  });
