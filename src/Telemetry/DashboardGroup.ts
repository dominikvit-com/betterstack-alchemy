import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";

/** Props of {@link DashboardGroup}. */
export interface DashboardGroupProps
  extends Omit<Telemetry.CreateDashboardGroupRequest, "teamId" | "name">, TeamProp {
  /** Group name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link DashboardGroup}: the group as the API returns it. */
export interface DashboardGroupAttributes extends Telemetry.DashboardGroup {}

/** Props for {@link DashboardGroup.lookup}: find a dashboard group this stack doesn't manage. */
export type DashboardGroupLookup =
  | {
      /** The group's id. */
      id: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The group's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type DashboardGroup = Resource<
  "BetterStack.Telemetry.DashboardGroup",
  DashboardGroupProps,
  DashboardGroupAttributes,
  never,
  Providers,
  DashboardGroupLookup
>;

/**
 * A group that organizes related dashboards together in the web app.
 * Dashboards join it through their `dashboardGroupId`; deleting the group
 * keeps its dashboards, outside any group.
 *
 * `name` defaults to a generated unique name. `teamId` replaces the group
 * when changed.
 *
 * @see https://betterstack.com/docs/logs/api/dashboard-groups/list/
 *
 * ### Grouping dashboards
 * **Example:** A dashboard in a group
 * ```typescript
 * const production = yield* BetterStack.Telemetry.DashboardGroup("production", {
 *   name: "Production",
 * });
 * yield* BetterStack.Telemetry.Dashboard("checkout", {
 *   name: "Checkout",
 *   dashboardGroupId: production.id,
 * });
 * ```
 *
 * @resource
 * @product Telemetry
 */
export const DashboardGroup = Resource<DashboardGroup>("BetterStack.Telemetry.DashboardGroup");

export const DashboardGroupProvider = () =>
  crud(DashboardGroup, {
    ops: {
      create: Telemetry.createDashboardGroup,
      read: Telemetry.getDashboardGroup,
      update: Telemetry.updateDashboardGroup,
      delete: Telemetry.deleteDashboardGroup,
      list: Telemetry.listDashboardGroup,
    },
    key: (group) => ({ id: group.id }),
    physicalName: { prop: "name" },
    // Adopt a group with the same explicit name.
    adoptBy: {
      match: (props) =>
        props.name === undefined ? undefined : (group) => group.name === props.name,
    },
    lookup: { match: (lookup, group) => "name" in lookup && group.name === lookup.name },
    stables: ["id", "teamId", "createdAt"],
  });
