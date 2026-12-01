/**
 * Better Stack Account resources — the Account API: teams and team members.
 *
 * Adding a resource `src/Account/<Resource>.ts` takes three insertions here:
 * `export * from "./<Resource>.ts";`, its resource class in {@link resources},
 * and its `<Resource>Provider()` layer in {@link providers}.
 */
import * as Layer from "effect/Layer";
import { Team, TeamProvider } from "./Team.ts";
import { TeamMember, TeamMemberProvider } from "./TeamMember.ts";

export * from "./Reference.ts";
export * from "./Team.ts";
export * from "./TeamMember.ts";

/**
 * The Account resource classes, registered in the BetterStack provider
 * collection by `providers()` in `src/Providers.ts`.
 */
export const resources = [Team, TeamMember] as const;

/**
 * The Account resource provider layers, merged into the package-wide
 * `BetterStack.providers()`. Not a complete provider layer on its own: the
 * SDK credentials, HTTP client and retry policy come from `providers()`.
 */
export const providers = () => Layer.mergeAll(TeamProvider(), TeamMemberProvider());
