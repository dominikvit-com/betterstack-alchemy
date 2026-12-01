/**
 * Better Stack Errors reference data: the data regions an application can
 * store its data in, the GitHub accounts connected for code links and
 * pull requests, the fields an application's data has carried, and the
 * state of an integration sign-in.
 *
 * Plain Effects over the SDK: use them in a stack program at plan time (the
 * providers bring the credentials) or in any Effect program given
 * `BetterStack.fromApiToken(...)` and an `HttpClient`. Lists are read in
 * full. Finders fail with the typed {@link ReferenceNotFound}.
 *
 * Errors stay typed (`ReferenceNotFound` and the SDK's tags) so plain Effect
 * code can branch on them. A stack program may only fail with
 * `ConfigError`, so inside `Alchemy.Stack(...)` end a plan-time read with
 * `Effect.orDie`: a miss then stops the plan, as a `lookup` that finds
 * nothing does.
 *
 * ```typescript
 * const github = yield* BetterStack.Errors.findGitHubIntegration({ accountLogin: "acme" });
 * ```
 *
 * @see https://betterstack.com/docs/errors/api/data-regions/
 */
import * as Effect from "effect/Effect";
import { collect, findOr, notFoundAsReference } from "../internal/reference.ts";
import type { BetterStackOpContext } from "../sdk/protocol.ts";
import * as Errors from "../sdk/services/errors.ts";

export { ReferenceNotFound, type ReferenceKind } from "../internal/reference.ts";

/** Which team to ask. */
export interface TeamOptions {
  /** Team, such as `t123`. Defaults to the credentials' team. */
  readonly teamId?: string | undefined;
}

const team = (options: TeamOptions | undefined) =>
  options?.teamId === undefined ? {} : { teamId: options.teamId };

/**
 * The data regions (and dedicated clusters) the team can store an
 * application's data in. `Errors.Application`'s `dataRegion`
 * takes `europe`, `us` or `singapore` for a `kind: "region"` entry (listed by
 * its display name: `Europe`, `United States`, `Singapore`) and the
 * `name` of a dedicated cluster as listed.
 *
 * @see https://betterstack.com/docs/errors/api/data-regions/
 *
 * **Example:**
 * ```typescript
 * const regions = yield* BetterStack.Errors.dataRegions();
 * ```
 */
export const dataRegions = (
  options?: TeamOptions,
): Effect.Effect<Array<Errors.DataRegion>, Errors.ListDataRegionError, BetterStackOpContext> =>
  Effect.map(Errors.listDataRegion({ ...team(options) }), (r) => [...(r.data ?? [])]);

/**
 * One data region by name (case-insensitive). Fails with
 * {@link ReferenceNotFound} when the team can't use it.
 *
 * @see https://betterstack.com/docs/errors/api/data-regions/
 *
 * **Example:**
 * ```typescript
 * const region = yield* BetterStack.Errors.dataRegion("Europe");
 * ```
 */
export const dataRegion = (name: string, options?: TeamOptions) =>
  Effect.flatMap(dataRegions(options), (all) =>
    findOr(all, (region) => region.name?.toLowerCase() === name.toLowerCase(), "dataRegion", name),
  );

/**
 * The GitHub accounts (users or organizations) the Better Stack GitHub App
 * is installed on for the team, with the repositories the team uses. The
 * app is installed from GitHub, so there is no resource for it.
 *
 * @see https://betterstack.com/docs/errors/integrations/github/
 *
 * **Example:**
 * ```typescript
 * const accounts = (yield* BetterStack.Errors.gitHubIntegrations()).map((g) => g.accountLogin);
 * ```
 */
export const gitHubIntegrations = (
  options?: TeamOptions,
): Effect.Effect<
  Array<Errors.ErrorsGitHubIntegration>,
  Errors.ListErrorsGithubIntegrationError,
  BetterStackOpContext
> => collect(Errors.listErrorsGithubIntegration.items({ ...team(options) }));

/**
 * One GitHub integration by id. Fails with {@link ReferenceNotFound} when
 * the team has none with that id.
 *
 * @see https://betterstack.com/docs/errors/integrations/github/
 *
 * **Example:**
 * ```typescript
 * const github = yield* BetterStack.Errors.gitHubIntegration("7");
 * ```
 */
export const gitHubIntegration = (id: string, options?: TeamOptions) =>
  Errors.getErrorsGithubIntegration({ id, ...team(options) }).pipe(
    notFoundAsReference("gitHubIntegration", id),
  );

/** What {@link findGitHubIntegration} looks for. */
export interface GitHubIntegrationCriteria extends TeamOptions {
  /** The GitHub user or organization login (case-insensitive). */
  readonly accountLogin: string;
}

/**
 * The GitHub integration of a GitHub user or organization, by its login
 * (the Terraform data source's `account_login`). Fails with
 * {@link ReferenceNotFound} when the app isn't installed there for the team.
 *
 * @see https://betterstack.com/docs/errors/integrations/github/
 *
 * **Example:**
 * ```typescript
 * const github = yield* BetterStack.Errors.findGitHubIntegration({ accountLogin: "acme" });
 * ```
 */
export const findGitHubIntegration = (criteria: GitHubIntegrationCriteria) =>
  Effect.flatMap(gitHubIntegrations(criteria), (all) =>
    findOr(
      all,
      (integration) =>
        integration.accountLogin?.toLowerCase() === criteria.accountLogin.toLowerCase(),
      "gitHubIntegration",
      criteria.accountLogin,
    ),
  );

/** Options of {@link applicationFields}. */
export interface ApplicationFieldOptions extends TeamOptions {
  /** The kind of data whose fields to list. */
  readonly sourceType?: Errors.ListApplicationFieldRequestSourceType | undefined;
}

/**
 * The fields an application's data has carried, with their types and the
 * path parts a `JSONExtract` needs, for queries against fields that exist.
 *
 * @see https://betterstack.com/docs/errors/api/applications/fields/
 *
 * **Example:**
 * ```typescript
 * const fields = yield* BetterStack.Errors.applicationFields(app.id);
 * ```
 */
export const applicationFields = (
  applicationId: string,
  options?: ApplicationFieldOptions,
): Effect.Effect<
  Array<Errors.ApplicationField>,
  Errors.ListApplicationFieldError,
  BetterStackOpContext
> =>
  Effect.map(
    Errors.listApplicationField({
      applicationId,
      ...team(options),
      ...(options?.sourceType === undefined ? {} : { sourceType: options.sourceType }),
    }),
    (r) => [...(r.data ?? [])],
  );

/**
 * The state of an integration sign-in started from the Errors API:
 * `status`, the link to open, and once it completes, the connected
 * integration's id. Fails with {@link ReferenceNotFound} when it doesn't exist.
 *
 * @see https://betterstack.com/docs/errors/api/integrations/authorizations/
 *
 * **Example:**
 * ```typescript
 * const auth = yield* BetterStack.Errors.integrationAuthorization("42");
 * ```
 */
export const integrationAuthorization = (id: string, options?: TeamOptions) =>
  Errors.getErrorsIntegrationAuthorization({ id, ...team(options) }).pipe(
    notFoundAsReference("integrationAuthorization", id),
  );
