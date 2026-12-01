/**
 * Better Stack account reference data: the roles a team member can have
 * and the teams your token can reach.
 *
 * Plain Effects over the SDK: use them in a stack program at plan time (the
 * providers bring the credentials) or in any Effect program given
 * `BetterStack.fromApiToken(...)` and an `HttpClient`. Finders fail with the
 * typed {@link ReferenceNotFound}.
 *
 * Errors stay typed (`ReferenceNotFound` and the SDK's tags) so plain Effect
 * code can branch on them. A stack program may only fail with
 * `ConfigError`, so inside `Alchemy.Stack(...)` end a plan-time read with
 * `Effect.orDie`: a miss then stops the plan, as a `lookup` that finds
 * nothing does.
 *
 * ```typescript
 * const responder = yield* BetterStack.Account.findRole("Responder");
 * yield* BetterStack.Account.TeamMember("alice", { email: "alice@example.com", roleId: responder.id });
 * ```
 *
 * @see https://betterstack.com/docs/uptime/api/roles/list/
 */
import * as Effect from "effect/Effect";
import { collect, findOr } from "../internal/reference.ts";
import type { BetterStackOpContext } from "../sdk/protocol.ts";
import * as Account from "../sdk/services/account.ts";

export { ReferenceNotFound, type ReferenceKind } from "../internal/reference.ts";

/** Which organization to ask (OAuth sign-ins that reach several). */
export interface OrganizationOptions {
  /** The organization, such as `123`. Only needed with an OAuth sign-in that reaches several. */
  readonly organizationId?: string | undefined;
}

const organization = (options: OrganizationOptions | undefined) =>
  options?.organizationId === undefined ? {} : { organizationId: options.organizationId };

/**
 * Every role in the organization: the built-in ones (`role` says which:
 * `admin`, `billing_admin`, `team_lead`, `responder`, `member`) and the
 * custom ones. A role's `id` is what `Account.TeamMember`'s `roleId` takes.
 *
 * @see https://betterstack.com/docs/uptime/api/roles/list/
 *
 * **Example:**
 * ```typescript
 * const roles = yield* BetterStack.Account.roles();
 * ```
 */
export const roles = (
  options?: OrganizationOptions,
): Effect.Effect<Array<Account.Role>, Account.ListRoleError, BetterStackOpContext> =>
  Effect.map(Account.listRole({ ...organization(options) }), (r) => [...(r.data ?? [])]);

/**
 * One role by name (case-insensitive, `"Responder"`) or by built-in kind
 * (`"responder"`, `"team_lead"`, …; a name match wins). Fails with
 * {@link ReferenceNotFound} when the organization has no such role.
 *
 * @see https://betterstack.com/docs/uptime/api/roles/list/
 *
 * **Example:**
 * ```typescript
 * const lead = yield* BetterStack.Account.findRole("team_lead");
 * ```
 */
export const findRole = (nameOrKind: string, options?: OrganizationOptions) =>
  Effect.gen(function* () {
    const all = yield* roles(options);
    const wanted = nameOrKind.toLowerCase();
    const byName = all.find((role) => role.name?.toLowerCase() === wanted);
    if (byName !== undefined) return byName;
    return yield* findOr(all, (role) => role.role === wanted, "role", nameOrKind);
  });

/** Options of {@link teams}. */
export interface TeamListOptions extends OrganizationOptions {
  /** Only teams whose name contains this text (ignoring case). */
  readonly search?: string | undefined;
}

/**
 * Every team the token can reach (a team-scoped token sees its own team).
 * A team's `id` (`t123`) is what every team-scoped resource's `teamId`
 * takes. To manage a team, use `Account.Team`; to reference one, use
 * `Account.Team.lookup({ id })`.
 *
 * @see https://betterstack.com/docs/uptime/api/teams/list/
 *
 * **Example:**
 * ```typescript
 * const staging = (yield* BetterStack.Account.teams({ search: "staging" }))[0];
 * ```
 */
export const teams = (
  options?: TeamListOptions,
): Effect.Effect<Array<Account.Team>, Account.ListTeamError, BetterStackOpContext> =>
  collect(
    Account.listTeam.items({
      ...organization(options),
      ...(options?.search === undefined ? {} : { search: options.search }),
    }),
  );

/**
 * One team by its exact name (names are unique in an organization, ignoring
 * case). Fails with {@link ReferenceNotFound} when the token reaches none.
 *
 * @see https://betterstack.com/docs/uptime/api/teams/list/
 *
 * **Example:**
 * ```typescript
 * const staging = yield* BetterStack.Account.findTeam("Staging");
 * ```
 */
export const findTeam = (name: string, options?: OrganizationOptions) =>
  Effect.flatMap(teams({ ...options, search: name }), (all) =>
    findOr(all, (team) => team.name?.toLowerCase() === name.toLowerCase(), "team", name),
  );
