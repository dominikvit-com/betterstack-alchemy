import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { crud } from "../internal/crud.ts";
import { wrapOp } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";

/** Props of {@link SourceGroup}. */
export interface SourceGroupProps
  extends Omit<Telemetry.CreateSourceGroupRequest, "teamId" | "name">, TeamProp {
  /** Group name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link SourceGroup}: the group as the API returns it. */
export interface SourceGroupAttributes extends Telemetry.SourceGroup {}

/** Props for {@link SourceGroup.lookup}: find a source group this stack doesn't manage. */
export type SourceGroupLookup =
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

export type SourceGroup = Resource<
  "BetterStack.Telemetry.SourceGroup",
  SourceGroupProps,
  SourceGroupAttributes,
  never,
  Providers,
  SourceGroupLookup
>;

/**
 * A group that organizes related telemetry sources together. Sources and
 * collectors join it through their `sourceGroupId`; deleting the group keeps
 * its sources, outside any group.
 *
 * `name` defaults to a generated unique name. Removing `sortIndex` from the
 * config clears it. `teamId` replaces the group when changed.
 *
 * @see https://betterstack.com/docs/logs/api/list-all-existing-source-groups/
 *
 * ### Creating a source group
 * **Example:** A group with a source in it
 * ```typescript
 * const backend = yield* BetterStack.Telemetry.SourceGroup("backend", {
 *   name: "Backend",
 *   sortIndex: 1,
 * });
 * yield* BetterStack.Telemetry.Source("checkout", {
 *   platform: "open_telemetry",
 *   sourceGroupId: backend.id,
 * });
 * ```
 *
 * ### Looking up an existing group
 * **Example:** Reference a group by id
 * ```typescript
 * const existing = BetterStack.Telemetry.SourceGroup.lookup({ id: "123456" });
 * ```
 *
 * **Example:** Reference a group by name (fails with `AmbiguousLookup` when several share it)
 * ```typescript
 * const backend = BetterStack.Telemetry.SourceGroup.lookup({ name: "Backend" });
 * ```
 *
 * @resource
 * @product Telemetry
 */
export const SourceGroup = Resource<SourceGroup>("BetterStack.Telemetry.SourceGroup");

export const SourceGroupProvider = () =>
  crud(SourceGroup, {
    ops: {
      create: Telemetry.createSourceGroup,
      read: Telemetry.getSourceGroup,
      // update_source_group requires `name` (the live API answers 422 "missing
      // some required attributes: name" without it), so an update that only
      // changes `sortIndex` sends the current name along.
      update: wrapOp(Telemetry.updateSourceGroup, (input: Telemetry.UpdateSourceGroupRequest) =>
        input.name !== undefined
          ? Telemetry.updateSourceGroup(input)
          : Effect.flatMap(
              Telemetry.getSourceGroup({ id: input.id, teamId: input.teamId }),
              (group) => Telemetry.updateSourceGroup({ ...input, name: group.name ?? "" }),
            ),
      ),
      delete: Telemetry.deleteSourceGroup,
      list: Telemetry.listSourceGroup,
    },
    key: (group) => ({ id: group.id }),
    physicalName: { prop: "name" },
    nullOnRemove: ["sortIndex"],
    // Adopt a group with the same explicit name.
    adoptBy: {
      match: (props) =>
        props.name === undefined ? undefined : (group) => group.name === props.name,
    },
    lookup: { match: (lookup, group) => "name" in lookup && group.name === lookup.name },
    stables: ["id", "teamId", "createdAt"],
  });
