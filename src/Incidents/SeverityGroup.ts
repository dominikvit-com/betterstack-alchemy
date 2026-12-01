import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link SeverityGroup}. */
export interface SeverityGroupProps
  extends Omit<Incidents.CreateSeverityGroupRequest, "teamId" | "name">, TeamProp {
  /** Group name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link SeverityGroup}: the group as the API returns it. */
export interface SeverityGroupAttributes extends Incidents.SeverityGroup {}

/** Props for {@link SeverityGroup.lookup}: find a severity group this stack doesn't manage. */
export interface SeverityGroupLookup {
  /** The group's id. */
  id: string;
  /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type SeverityGroup = Resource<
  "BetterStack.Incidents.SeverityGroup",
  SeverityGroupProps,
  SeverityGroupAttributes,
  never,
  Providers,
  SeverityGroupLookup
>;

/**
 * A Better Stack severity group: keeps related {@link Severity} levels
 * together. Severities join it through their `severityGroupId`.
 *
 * `name` defaults to a generated unique name; `name` and `sortIndex` update
 * in place (removing `sortIndex` clears it). `teamId` replaces the group.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-existing-severity-groups/
 *
 * ### Creating a severity group
 * **Example:** Group the paging severities
 * ```typescript
 * const paging = yield* BetterStack.Incidents.SeverityGroup("paging", {
 *   name: "Paging",
 *   sortIndex: 1,
 * });
 * yield* BetterStack.Incidents.Severity("critical", {
 *   name: "Critical",
 *   call: true,
 *   push: true,
 *   criticalAlert: true,
 *   severityGroupId: paging.id,
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const SeverityGroup = Resource<SeverityGroup>("BetterStack.Incidents.SeverityGroup");

export const SeverityGroupProvider = () =>
  crud(SeverityGroup, {
    ops: {
      create: Incidents.createSeverityGroup,
      read: Incidents.getSeverityGroup,
      update: Incidents.updateSeverityGroup,
      delete: Incidents.deleteSeverityGroup,
      list: Incidents.listSeverityGroup,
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
