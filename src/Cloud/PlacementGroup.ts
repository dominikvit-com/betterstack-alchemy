import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link PlacementGroup}. */
export interface PlacementGroupProps
  extends
    Omit<Cloud.CreatePlacementGroupRequest, "teamId" | "availabilityZone" | "name">,
    TeamProp,
    ZoneProp {
  /** The group's name. Defaults to a unique name generated from the stack, stage and logical id. Changes in place. */
  name?: string;
}

/** Attributes of {@link PlacementGroup}. */
export interface PlacementGroupAttributes extends Omit<Cloud.PlacementGroup, "id">, ZoneAttribute {
  /** The group's ID, a UUID. */
  id: string;
}

/** Props for {@link PlacementGroup.lookup}: find a group this stack doesn't manage, by id or by name. */
export type PlacementGroupLookup = (
  | {
      /** The group's ID. */
      id: string;
    }
  | {
      /** The group's name (the first group with it). */
      name: string;
    }
) & {
  /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
  availabilityZone?: string;
};

export type PlacementGroup = Resource<
  "BetterStack.Cloud.PlacementGroup",
  PlacementGroupProps,
  PlacementGroupAttributes,
  never,
  Providers,
  PlacementGroupLookup
>;

/**
 * A Better Stack Cloud placement group: decides how its servers are placed
 * on physical hosts. `spread` puts each server on a different host so one
 * hardware failure can't take more than one of them down (replicas, HA
 * pairs); `compact` packs them onto as few hosts as possible for the lowest
 * latency between them. Both are best effort: when no host fits, the
 * server is still created. Placement groups are free; a group holds up to
 * 10 servers by default (a quota).
 *
 * A server joins a group when it is created with the group's id (the
 * server's `placementGroupId`); it can't move in or out later. The group
 * lists its members in `serverIds`.
 *
 * `name` and `metadata` change in place; `placementType`, `teamId` and
 * `availabilityZone` replace the group. Removing `metadata` from the config
 * keeps the tags the group has; set `metadata: {}` to clear them. A group
 * can only be deleted once it has no servers, so delete its servers first
 * (Alchemy does, when they reference the group in the same stack).
 *
 * **Ownership.** Every object the stack creates carries an `alchemy` entry in its
 * `metadata` (`<stack>/<stage>/<resource id>#<instance>`), added on every write and left out of
 * the attributes and of diffs; your own keys are untouched (it takes one of the 10
 * slots). A deploy that lost track of an object it created (a create that failed or
 * was interrupted after the API accepted it) finds it by that marker and converges
 * it instead of creating another; `list` (and so `alchemy nuke`) returns only
 * Alchemy-created objects; an object that matches but carries no marker of this
 * resource is taken over only with `--adopt`.
 *
 * @see https://betterstack.com/docs/cloud/servers/placement-groups/
 *
 * ### Creating a placement group
 * **Example:** Spread replicas across hosts
 * ```typescript
 * const group = yield* BetterStack.Cloud.PlacementGroup("replicas", {
 *   placementType: "spread",
 * });
 * ```
 *
 * **Example:** Named, compact, with tags
 * ```typescript
 * yield* BetterStack.Cloud.PlacementGroup("workers", {
 *   name: "workers",
 *   placementType: "compact",
 *   metadata: { role: "worker" },
 * });
 * ```
 *
 * ### Looking up an existing placement group
 * **Example:** Reference a group by name
 * ```typescript
 * const existing = BetterStack.Cloud.PlacementGroup.lookup({ name: "workers" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const PlacementGroup = Resource<PlacementGroup>("BetterStack.Cloud.PlacementGroup");

export const PlacementGroupProvider = () =>
  crud(PlacementGroup, {
    ops: {
      create: Cloud.createPlacementGroup,
      read: Cloud.getPlacementGroup,
      update: Cloud.updatePlacementGroup,
      delete: Cloud.deletePlacementGroup,
      list: Cloud.listPlacementGroup,
    },
    key: (group) => ({ id: group.id }),
    // Ownership: an `alchemy` marker in `metadata` (see the Ownership note in the JSDoc).
    owner: { metadata: "metadata" },
    // The spec leaves the wire type of `id` open (`unknown`); attributes carry it as a string.
    toAttributes: (group) => ({ ...group, id: String(group.id) }),
    physicalName: { prop: "name" },
    // Names aren't unique: adopt only a group with the same explicit name and placement type.
    adoptBy: {
      match: (props) =>
        props.name === undefined
          ? undefined
          : (group) => group.name === props.name && group.placementType === props.placementType,
    },
    lookup: {
      match: (lookup, group) =>
        "id" in lookup ? String(group.id) === lookup.id : group.name === lookup.name,
    },
    stables: ["id", "teamId", "availabilityZone", "placementType", "createdAt"],
  });
