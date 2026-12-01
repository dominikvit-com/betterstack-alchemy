import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { Providers } from "../Providers.ts";
import * as Account from "../sdk/services/account.ts";

/** Props of {@link Team}: the team's settings, camelCased. */
export interface TeamProps extends Omit<Account.CreateTeamRequest, "name"> {
  /**
   * The team's name. Must be unique in the organization, ignoring letter
   * case. Defaults to a unique name generated from the stack, stage and
   * logical id.
   */
  name?: string;
}

/** Attributes of {@link Team}: the team as the API returns it. */
export interface TeamAttributes extends Account.Team {}

/** Props for {@link Team.lookup}: find a team this stack doesn't manage. */
export interface TeamLookup {
  /** The team's id, such as `t123`. */
  id: string;
}

export type Team = Resource<
  "BetterStack.Account.Team",
  TeamProps,
  TeamAttributes,
  never,
  Providers,
  TeamLookup
>;

/**
 * A team in the organization. Everything created in any Better Stack product
 * belongs to a team; a team's `id` (`t123`) is the `teamId` every other
 * resource takes.
 *
 * Needs a **global** API token (organization-wide): a team-scoped token
 * cannot list, create or delete teams.
 *
 * Every setting updates in place; removing `logoRemoteUrl` removes the logo.
 * `name` defaults to a generated unique name; an existing team with the same
 * explicit name (ignoring case) is adopted with `--adopt`.
 *
 * **Retained by default.** Deleting a team (`DELETE /api/v3/teams/{id}`)
 * deletes everything in it for good, so `alchemy destroy` and removing the
 * declaration leave the team in Better Stack and only forget it (Terraform's
 * `deletion_protection`, as a removal policy). Opt into deletion with
 * `RemovalPolicy.destroy()`.
 *
 * @see https://betterstack.com/docs/uptime/api/teams/create/
 *
 * ### Creating a team
 * **Example:** A team with its own incident grouping
 * ```typescript
 * const team = yield* BetterStack.Account.Team("platform", {
 *   name: "Platform team",
 *   incidentGroupingPeriod: 600,
 *   incidentGroupingMetadataScope: ["environment"],
 * });
 * yield* BetterStack.Errors.Application("api-errors", {
 *   platform: "bun_errors",
 *   teamId: team.id,
 * });
 * ```
 *
 * ### Deleting a team with the stack
 * **Example:** A throwaway team, deleted on destroy with everything in it
 * ```typescript
 * yield* BetterStack.Account.Team("preview", { name: "Preview team" }).pipe(
 *   RemovalPolicy.destroy(),
 * );
 * ```
 *
 * @resource
 * @product Account
 */
export const Team = Resource<Team>("BetterStack.Account.Team", {
  defaultRemovalPolicy: "retain",
});

export const TeamProvider = () =>
  crud(Team, {
    ops: {
      create: Account.createTeam,
      read: Account.getTeam,
      update: Account.updateTeam,
      delete: Account.deleteTeam,
      list: Account.listTeam,
    },
    key: (team) => ({ id: team.id }),
    physicalName: { prop: "name" },
    nullOnRemove: ["logoRemoteUrl"],
    // Adopt a team with the same explicit name (names are unique ignoring case).
    adoptBy: {
      match: (props) =>
        props.name === undefined
          ? undefined
          : (team) => team.name?.toLowerCase() === props.name!.toLowerCase(),
    },
    stables: ["id", "organizationId", "createdAt"],
    // Never swept by `alchemy nuke`: with a global token it would delete every team in the
    // organization, monitors and people included, not only what a stack made.
    nuke: { skip: true },
  });
