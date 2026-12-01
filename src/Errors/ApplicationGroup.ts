import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { crud } from "../internal/crud.ts";
import { keepInput } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Errors from "../sdk/services/errors.ts";

/** Props of {@link ApplicationGroup}. */
export interface ApplicationGroupProps
  extends Omit<Errors.CreateApplicationGroupRequest, "teamId" | "name">, TeamProp {
  /** Group name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link ApplicationGroup}: the group as the API returns it. */
export interface ApplicationGroupAttributes extends Errors.ApplicationGroup {}

/** Props for {@link ApplicationGroup.lookup}: find an application group this stack doesn't manage. */
export type ApplicationGroupLookup =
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

export type ApplicationGroup = Resource<
  "BetterStack.Errors.ApplicationGroup",
  ApplicationGroupProps,
  ApplicationGroupAttributes,
  never,
  Providers,
  ApplicationGroupLookup
>;

/**
 * A Better Stack error-tracking application group: organizes related
 * {@link Application}s together. Applications join it through their
 * `applicationGroupId`.
 *
 * `name` defaults to a generated unique name; `name` and `sortIndex` update in
 * place (removing `sortIndex` clears it). `teamId` replaces the group when
 * changed. An existing group with the same explicit `name` is adopted with
 * `--adopt`.
 *
 * @see https://betterstack.com/docs/errors/api/applications-groups/list/
 *
 * ### Creating an application group
 * **Example:** A group with an application in it
 * ```typescript
 * const group = yield* BetterStack.Errors.ApplicationGroup("production", {
 *   name: "Production apps",
 *   sortIndex: 1,
 * });
 * yield* BetterStack.Errors.Application("api-errors", {
 *   platform: "bun_errors",
 *   applicationGroupId: group.id,
 * });
 * ```
 *
 * ### Looking up an existing group
 * **Example:** Find a group by id
 * ```typescript
 * const existing = BetterStack.Errors.ApplicationGroup.lookup({ id: "123" });
 * ```
 *
 * **Example:** Find a group by name (fails with `AmbiguousLookup` when several share it)
 * ```typescript
 * const byName = BetterStack.Errors.ApplicationGroup.lookup({ name: "Backend" });
 * ```
 *
 * @resource
 * @product Errors
 */
export const ApplicationGroup = Resource<ApplicationGroup>("BetterStack.Errors.ApplicationGroup");

/**
 * `update_application_group` requires `name` (the document marks it required on
 * PATCH), while `crud` sends only what changed: a `sortIndex`-only change
 * carries the group's current name.
 */
const updateApplicationGroup = keepInput(
  (input: Omit<Errors.UpdateApplicationGroupRequest, "name"> & { name?: string }) =>
    input.name !== undefined
      ? Errors.updateApplicationGroup({ ...input, name: input.name })
      : Effect.flatMap(
          Errors.getApplicationGroup({ id: input.id, teamId: input.teamId }),
          (current) => Errors.updateApplicationGroup({ ...input, name: current.name ?? "" }),
        ),
  Errors.updateApplicationGroup,
);

export const ApplicationGroupProvider = () =>
  crud(ApplicationGroup, {
    ops: {
      create: Errors.createApplicationGroup,
      read: Errors.getApplicationGroup,
      update: updateApplicationGroup,
      delete: Errors.deleteApplicationGroup,
      list: Errors.listApplicationGroup,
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
