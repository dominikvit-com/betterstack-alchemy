import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link EscalationPolicyGroup}. */
export interface EscalationPolicyGroupProps
  extends Omit<Incidents.CreateEscalationPolicyGroupRequest, "teamId" | "name">, TeamProp {
  /** Group name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link EscalationPolicyGroup}: the group as the API returns it. */
export interface EscalationPolicyGroupAttributes extends Incidents.EscalationPolicyGroup {}

/** Props for {@link EscalationPolicyGroup.lookup}: find a group this stack doesn't manage. */
export interface EscalationPolicyGroupLookup {
  /** The group's id. */
  id: string;
  /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type EscalationPolicyGroup = Resource<
  "BetterStack.Incidents.EscalationPolicyGroup",
  EscalationPolicyGroupProps,
  EscalationPolicyGroupAttributes,
  never,
  Providers,
  EscalationPolicyGroupLookup
>;

/**
 * A Better Stack escalation policy group: keeps related
 * {@link EscalationPolicy} policies together. Policies join it through their
 * `escalationPolicyGroupId`.
 *
 * `name` defaults to a generated unique name; `name` and `sortIndex` update
 * in place (removing `sortIndex` clears it). `teamId` replaces the group.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-existing-escalation-policy-groups/
 *
 * ### Creating an escalation policy group
 * **Example:** Group the payments team's policies
 * ```typescript
 * const payments = yield* BetterStack.Incidents.EscalationPolicyGroup("payments", {
 *   name: "Payments",
 * });
 * yield* BetterStack.Incidents.EscalationPolicy("payments-on-call", {
 *   name: "Payments on-call",
 *   escalationPolicyGroupId: payments.id,
 *   steps: [{ type: "escalation", waitBefore: 0, stepMembers: [{ type: "current_on_call" }] }],
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const EscalationPolicyGroup = Resource<EscalationPolicyGroup>(
  "BetterStack.Incidents.EscalationPolicyGroup",
);

export const EscalationPolicyGroupProvider = () =>
  crud(EscalationPolicyGroup, {
    ops: {
      create: Incidents.createEscalationPolicyGroup,
      read: Incidents.getEscalationPolicyGroup,
      update: Incidents.updateEscalationPolicyGroup,
      delete: Incidents.deleteEscalationPolicyGroup,
      list: Incidents.listEscalationPolicyGroup,
    },
    key: (group) => ({ id: group.id }),
    physicalName: { prop: "name" },
    nullOnRemove: ["sortIndex"],
    // Adopt a group with the same explicit name.
    adoptBy: {
      match: (props) =>
        props.name === undefined ? undefined : (group) => group.name === props.name,
    },
    stables: ["id", "teamId", "createdAt"],
  });
