import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link HeartbeatGroup}. */
export interface HeartbeatGroupProps
  extends
    Omit<Incidents.CreateHeartbeatGroupRequest, "teamId" | "name">,
    Pick<Incidents.UpdateHeartbeatGroupRequest, "paused">,
    TeamProp {
  /** Group name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link HeartbeatGroup}: the group as the API returns it. */
export interface HeartbeatGroupAttributes extends Incidents.HeartbeatGroup {}

/** Props for {@link HeartbeatGroup.lookup}: find a heartbeat group this stack doesn't manage. */
export interface HeartbeatGroupLookup {
  /** The group's id. */
  id: string;
  /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type HeartbeatGroup = Resource<
  "BetterStack.Incidents.HeartbeatGroup",
  HeartbeatGroupProps,
  HeartbeatGroupAttributes,
  never,
  Providers,
  HeartbeatGroupLookup
>;

/**
 * A Better Stack Uptime heartbeat group: organizes related heartbeats, and
 * pauses or resumes all of them at once with `paused`. Heartbeats join it
 * through their `heartbeatGroupId`.
 *
 * `name` defaults to a generated unique name. `paused` can only be set by an
 * update, so a group created with `paused: true` is paused right after create.
 * `teamId` replaces the group when changed.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-existing-heartbeat-groups/
 *
 * ### Creating a heartbeat group
 * **Example:** Group the nightly jobs
 * ```typescript
 * const jobs = yield* BetterStack.Incidents.HeartbeatGroup("jobs", { name: "Nightly jobs" });
 * ```
 *
 * ### Pausing every heartbeat in a group
 * **Example:** Maintenance
 * ```typescript
 * yield* BetterStack.Incidents.HeartbeatGroup("jobs", { name: "Nightly jobs", paused: true });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const HeartbeatGroup = Resource<HeartbeatGroup>("BetterStack.Incidents.HeartbeatGroup");

export const HeartbeatGroupProvider = () =>
  crud(HeartbeatGroup, {
    ops: {
      create: Incidents.createHeartbeatGroup,
      read: Incidents.getHeartbeatGroup,
      update: Incidents.updateHeartbeatGroup,
      delete: Incidents.deleteHeartbeatGroup,
      list: Incidents.listHeartbeatGroup,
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
