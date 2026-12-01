import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link EscalationPolicy}. */
export interface EscalationPolicyProps
  extends Omit<Incidents.CreateEscalationPolicyRequest, "teamId" | "name">, TeamProp {
  /** Policy name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link EscalationPolicy}: the policy as the API returns it (`incidentToken` is `Redacted`). */
export interface EscalationPolicyAttributes extends Incidents.EscalationPolicy {}

/** Props for {@link EscalationPolicy.lookup}: find an escalation policy this stack doesn't manage. */
export type EscalationPolicyLookup =
  | {
      /** The policy's id. */
      id: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The policy's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type EscalationPolicy = Resource<
  "BetterStack.Incidents.EscalationPolicy",
  EscalationPolicyProps,
  EscalationPolicyAttributes,
  never,
  Providers,
  EscalationPolicyLookup
>;

/**
 * A Better Stack escalation policy: decides who is notified about an
 * incident, in what order, and how long to wait between steps. Monitors and
 * heartbeats use it through their `escalationPolicyId`.
 *
 * `steps` is an ordered list. `escalation` steps notify `stepMembers`
 * (`current_on_call` with an {@link OnCallSchedule} `id`, `entire_team`, a
 * `user`, another `policy`, or integrations) with the alert channels of their
 * {@link Severity}; `time_branching` and `metadata_branching` steps act only
 * in a time window or for matching incident metadata; `instructions` posts a
 * note into the incident timeline; `resolve_remove` resolves or removes the
 * incident, or hands it to another policy (`actionType: "escalate_to_policy"`
 * with `escalationPolicyId`).
 *
 * Every prop updates in place; `teamId` replaces the policy. `name` defaults
 * to a generated unique name. `steps` sent on update replaces every step;
 * removing `steps` from the config keeps the current ones. Removing
 * `escalationPolicyGroupId` or `fallbackEscalationPolicyId` clears it.
 *
 * Escalation policies need a paid plan: on a plan without them every create
 * fails with a typed `Forbidden` ("Cannot create escalation policy. Please
 * upgrade your account to use escalation policies.").
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-escalation-policies/
 *
 * ### Paging the on-call schedule
 * **Example:** The on-call person first, the whole team after 10 minutes
 * ```typescript
 * const schedule = yield* BetterStack.Incidents.OnCallSchedule("primary", {
 *   name: "Primary on-call",
 * });
 * const high = yield* BetterStack.Incidents.Severity("high", { name: "High", call: true, push: true });
 * yield* BetterStack.Incidents.EscalationPolicy("on-call", {
 *   name: "On-call, then the whole team",
 *   repeatCount: 3,
 *   repeatDelay: 300,
 *   steps: [
 *     {
 *       type: "escalation",
 *       waitBefore: 0,
 *       severityId: high.id,
 *       stepMembers: [{ type: "current_on_call", id: schedule.id }],
 *     },
 *     {
 *       type: "escalation",
 *       waitBefore: 600,
 *       severityId: high.id,
 *       stepMembers: [{ type: "entire_team" }],
 *     },
 *   ],
 * });
 * ```
 *
 * ### Handing over to another policy
 * **Example:** Post instructions, then escalate to the platform policy
 * ```typescript
 * const platform = yield* BetterStack.Incidents.EscalationPolicy("platform", {
 *   name: "Platform on-call",
 *   steps: [{ type: "escalation", waitBefore: 0, stepMembers: [{ type: "current_on_call" }] }],
 * });
 * yield* BetterStack.Incidents.EscalationPolicy("checkout", {
 *   name: "Checkout",
 *   fallbackEscalationPolicyId: platform.id,
 *   steps: [
 *     { type: "instructions", waitBefore: 0, instructionsComment: "Check the payments dashboard." },
 *     {
 *       type: "resolve_remove",
 *       waitBefore: 300,
 *       actionType: "escalate_to_policy",
 *       escalationPolicyId: platform.id,
 *     },
 *   ],
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const EscalationPolicy = Resource<EscalationPolicy>(
  "BetterStack.Incidents.EscalationPolicy",
);

export const EscalationPolicyProvider = () =>
  crud(EscalationPolicy, {
    ops: {
      create: Incidents.createEscalationPolicy,
      read: Incidents.getEscalationPolicy,
      update: Incidents.updateEscalationPolicy,
      delete: Incidents.deleteEscalationPolicy,
      list: Incidents.listEscalationPolicy,
    },
    key: (policy) => ({ id: policy.id }),
    physicalName: { prop: "name" },
    // the API answers each step (and its members) with ids and defaults: compare only what the config declares (same items, same order).
    compare: { steps: "subset" },
    nullOnRemove: ["escalationPolicyGroupId", "fallbackEscalationPolicyId"],
    // Adopt a policy with the same explicit name.
    adoptBy: {
      match: (props) =>
        props.name === undefined ? undefined : (policy) => policy.name === props.name,
    },
    lookup: { match: (lookup, policy) => "name" in lookup && policy.name === lookup.name },
    stables: ["id", "teamId", "incidentToken"],
  });
