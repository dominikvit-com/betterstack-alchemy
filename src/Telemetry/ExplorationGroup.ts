import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";

/** Props of {@link ExplorationGroup}. */
export interface ExplorationGroupProps
  extends Omit<Telemetry.CreateExplorationGroupRequest, "teamId" | "name">, TeamProp {
  /** Group name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link ExplorationGroup}: the group as the API returns it. */
export interface ExplorationGroupAttributes extends Telemetry.ExplorationGroup {}

/** Props for {@link ExplorationGroup.lookup}: find a exploration group this stack doesn't manage. */
export type ExplorationGroupLookup =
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

export type ExplorationGroup = Resource<
  "BetterStack.Telemetry.ExplorationGroup",
  ExplorationGroupProps,
  ExplorationGroupAttributes,
  never,
  Providers,
  ExplorationGroupLookup
>;

/**
 * A group that organizes related saved explorations together. Explorations
 * join it through their `explorationGroupId`; deleting the group keeps its
 * explorations, outside any group.
 *
 * `name` defaults to a generated unique name. `teamId` replaces the group
 * when changed.
 *
 * @see https://betterstack.com/docs/logs/api/exploration-groups/list/
 *
 * ### Grouping explorations
 * **Example:** An exploration in a group
 * ```typescript
 * const monitoring = yield* BetterStack.Telemetry.ExplorationGroup("monitoring", {
 *   name: "Production monitoring",
 * });
 * yield* BetterStack.Telemetry.Exploration("errors", {
 *   name: "Error rate",
 *   explorationGroupId: monitoring.id,
 *   ...BetterStack.Telemetry.Chart.exploration(
 *     BetterStack.Telemetry.Chart.line({
 *       sql: BetterStack.Telemetry.Chart.timeSeries({ value: "count(*)" }),
 *     }),
 *   ),
 * });
 * ```
 *
 * @resource
 * @product Telemetry
 */
export const ExplorationGroup = Resource<ExplorationGroup>(
  "BetterStack.Telemetry.ExplorationGroup",
);

export const ExplorationGroupProvider = () =>
  crud(ExplorationGroup, {
    ops: {
      create: Telemetry.createExplorationGroup,
      read: Telemetry.getExplorationGroup,
      update: Telemetry.updateExplorationGroup,
      delete: Telemetry.deleteExplorationGroup,
      list: Telemetry.listExplorationGroup,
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
