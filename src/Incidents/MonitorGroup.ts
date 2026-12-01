import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link MonitorGroup}. */
export interface MonitorGroupProps
  extends
    Omit<Incidents.CreateMonitorGroupRequest, "teamId" | "name">,
    Pick<Incidents.UpdateMonitorGroupRequest, "paused">,
    TeamProp {
  /** Group name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link MonitorGroup}: the group as the API returns it. */
export interface MonitorGroupAttributes extends Incidents.MonitorGroup {}

/** Props for {@link MonitorGroup.lookup}: find a monitor group this stack doesn't manage. */
export interface MonitorGroupLookup {
  /** The group's id. */
  id: string;
  /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type MonitorGroup = Resource<
  "BetterStack.Incidents.MonitorGroup",
  MonitorGroupProps,
  MonitorGroupAttributes,
  never,
  Providers,
  MonitorGroupLookup
>;

/**
 * A Better Stack Uptime monitor group: organizes related monitors, and pauses
 * or resumes all of them at once with `paused`. Monitors join it through
 * their `monitorGroupId`.
 *
 * `name` defaults to a generated unique name. `paused` can only be set by an
 * update, so a group created with `paused: true` is paused right after create.
 * `teamId` replaces the group when changed.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-existing-monitor-groups/
 *
 * ### Creating a monitor group
 * **Example:** A group with monitors in it
 * ```typescript
 * const group = yield* BetterStack.Incidents.MonitorGroup("public", {
 *   name: "Public endpoints",
 *   sortIndex: 1,
 * });
 * yield* BetterStack.Incidents.Monitor("site", {
 *   url: "https://example.com",
 *   monitorType: "status",
 *   monitorGroupId: group.id,
 * });
 * ```
 *
 * ### Pausing every monitor in a group
 * **Example:** Maintenance
 * ```typescript
 * yield* BetterStack.Incidents.MonitorGroup("public", { name: "Public endpoints", paused: true });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const MonitorGroup = Resource<MonitorGroup>("BetterStack.Incidents.MonitorGroup");

export const MonitorGroupProvider = () =>
  crud(MonitorGroup, {
    ops: {
      create: Incidents.createMonitorGroup,
      read: Incidents.getMonitorGroup,
      update: Incidents.updateMonitorGroup,
      delete: Incidents.deleteMonitorGroup,
      list: Incidents.listMonitorGroup,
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
