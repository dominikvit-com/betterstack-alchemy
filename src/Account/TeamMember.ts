import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Account from "../sdk/services/account.ts";

/** Props of {@link TeamMember}. */
export interface TeamMemberProps
  extends Omit<Account.CreateTeamMemberRequest, "teamId">, TeamProp {}

/** Attributes of {@link TeamMember}: the member (or pending invitation) as the API returns it. */
export interface TeamMemberAttributes extends Account.TeamMember {
  /** The member's e-mail address, which identifies it. */
  email: string;
}

/** Props for {@link TeamMember.lookup}: find a member by e-mail. */
export interface TeamMemberLookup {
  /** The member's e-mail address. */
  email: string;
  /** Team the membership is in, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type TeamMember = Resource<
  "BetterStack.Account.TeamMember",
  TeamMemberProps,
  TeamMemberAttributes,
  never,
  Providers,
  TeamMemberLookup
>;

/** `role` names no role of the organization (from `GET /api/v2/roles`). */
export class RoleNotFound extends Data.TaggedError("RoleNotFound")<{
  readonly message: string;
  readonly role: string;
}> {}

/**
 * A member of a team, or a pending invitation to join it, with the member's
 * role (or the role the invitation gives).
 *
 * Creating one **e-mails an invitation**; the person joins once they accept
 * it (someone already in another team of the organization joins at once).
 * A member is identified by `email`: changing `email` or `teamId` replaces
 * it (the old membership is removed). `role` or `roleId` change in place
 * through the change-role endpoint; with only `role`, its id is looked up in
 * the organization's roles. With neither, an invitation gets the responder
 * role. An existing member with the same e-mail is adopted with `--adopt`
 * (the API's create would otherwise answer the existing member unchanged).
 *
 * Destroying the resource removes the person from the team (or withdraws the
 * invitation).
 *
 * @see https://betterstack.com/docs/uptime/api/team-members/list/
 *
 * ### Inviting a team member
 * **Example:** A team lead
 * ```typescript
 * yield* BetterStack.Account.TeamMember("ada", {
 *   email: "ada@example.com",
 *   role: "team_lead",
 * });
 * ```
 *
 * **Example:** Into a custom role, by id
 * ```typescript
 * yield* BetterStack.Account.TeamMember("grace", {
 *   email: "grace@example.com",
 *   roleId: "206",
 * });
 * ```
 *
 * ### Looking up a member
 * **Example:** By e-mail
 * ```typescript
 * const existing = BetterStack.Account.TeamMember.lookup({ email: "ada@example.com" });
 * ```
 *
 * @resource
 * @product Account
 */
export const TeamMember = Resource<TeamMember>("BetterStack.Account.TeamMember");

const sameEmail = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

const scoped = (teamId: string | undefined) => (teamId === undefined ? {} : { teamId });

const toAttrs = (member: Account.TeamMember, email: string, teamId: string | undefined) =>
  ({
    ...member,
    email: member.email ?? email,
    ...(member.teamId === undefined && teamId !== undefined ? { teamId } : {}),
  }) satisfies TeamMemberAttributes;

/**
 * The member with `email` in the team, or `undefined`: the filtered read the
 * Terraform provider uses (`?email=`, answered as a one-item list, or 404).
 */
const observe = (email: string, teamId: string | undefined) =>
  Account.listTeamMember.items({ ...scoped(teamId), email }).pipe(
    Stream.filter((member) => sameEmail(member.email, email)),
    Stream.runHead,
    Effect.map((head) => (head._tag === "Some" ? toAttrs(head.value, email, teamId) : undefined)),
    // No such member: the filtered read answers 404.
    Effect.catchTag("NotFound", () => Effect.succeed(undefined)),
  );

/** The role id the props ask for: `roleId`, else the id of the built-in `role`. */
const desiredRoleId = (props: TeamMemberProps) =>
  Effect.gen(function* () {
    if (props.roleId !== undefined) return props.roleId;
    const role = props.role!;
    const roles = yield* Account.listRole({});
    const found = (roles.data ?? []).find((r) => r.role === role);
    if (found === undefined) {
      return yield* new RoleNotFound({
        message: `Account.TeamMember: the organization has no role "${role}"`,
        role,
      });
    }
    return found.id;
  });

/** Whether the member's role differs from what the props ask for. */
const roleDiffers = (props: TeamMemberProps, member: Account.TeamMember) =>
  (props.roleId !== undefined && member.roleId !== props.roleId) ||
  (props.role !== undefined && member.role !== props.role);

export const TeamMemberProvider = () =>
  Provider.effect(
    TeamMember,
    Effect.succeed({
      stables: ["id", "email", "teamId", "createdAt", "invitedAt"],
      // Never swept by `alchemy nuke`: it would remove every person from the team.
      nuke: { skip: true },

      diff: Effect.fn(function* ({ news, olds, output }) {
        if (!isResolved(news)) return undefined;
        if (!sameEmail(news.email, olds?.email ?? output?.email)) {
          return { action: "replace" } as const;
        }
        // An omitted teamId means the credentials' team: no change.
        const team = olds?.teamId ?? output?.teamId;
        if (news.teamId !== undefined && news.teamId !== team) {
          return { action: "replace" } as const;
        }
        return news.role !== olds?.role || news.roleId !== olds?.roleId
          ? ({ action: "update" } as const)
          : ({ action: "noop" } as const);
      }),

      read: Effect.fn(function* ({ olds, output, previous }) {
        if (output !== undefined) {
          return yield* observe(output.email, output.teamId ?? olds?.teamId);
        }
        if (olds === undefined) return undefined;
        // No state yet: an existing member with this e-mail is reported unowned
        // (create would answer it unchanged), so it is only taken over with --adopt.
        const existing = yield* observe(olds.email, olds.teamId);
        if (existing === undefined) return undefined;
        if (previous !== undefined && previous.id === existing.id) return undefined;
        return Unowned(existing);
      }),

      reconcile: Effect.fn(function* ({ news, output }) {
        const teamId = news.teamId ?? output?.teamId;
        // Observe by the identity the props name.
        let member = yield* observe(news.email, teamId);
        // Ensure: invite when missing (greenfield, or removed out of band).
        if (member === undefined) {
          const created = yield* Account.createTeamMember({
            email: news.email,
            ...(news.role !== undefined ? { role: news.role } : {}),
            ...(news.roleId !== undefined ? { roleId: news.roleId } : {}),
            ...scoped(teamId),
          });
          member = toAttrs(created, news.email, teamId);
        }
        // Sync: create answers an existing member unchanged, so the role is
        // checked after create too.
        if (roleDiffers(news, member)) {
          const roleId = yield* desiredRoleId(news);
          yield* Account.updateTeamMember({
            email: member.email,
            roleId,
            ...(news.role !== undefined ? { role: news.role } : {}),
            ...scoped(teamId),
          });
          member = (yield* observe(member.email, teamId)) ?? member;
        }
        return member;
      }),

      delete: Effect.fn(function* ({ output }) {
        yield* Account.deleteTeamMember({ email: output.email, ...scoped(output.teamId) }).pipe(
          Effect.catchTag("NotFound", () => Effect.void),
          Effect.asVoid,
        );
      }),

      list: () =>
        Stream.runCollect(Account.listTeamMember.items({})).pipe(
          Effect.map((items) => Array.from(items, (m) => toAttrs(m, m.email ?? "", undefined))),
        ),

      lookup: Effect.fn(function* (lookup: TeamMemberLookup) {
        return yield* observe(lookup.email, lookup.teamId);
      }),
    }),
  );
