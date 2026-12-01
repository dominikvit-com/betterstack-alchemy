import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Effect from "effect/Effect";
import type { ApiToken } from "../BetterStackBindings.ts";
import type { CreateReleaseError, CreateReleaseResponse } from "../sdk/services/errors.ts";
import type { Application } from "./Application.ts";

export type { CreateReleaseError, CreateReleaseResponse } from "../sdk/services/errors.ts";

/** A release of the bound application: its version (a semver or a commit ref) and environments. */
export interface RegisterReleaseRequest {
  /** Release version or commit ref, as the Sentry SDK's `release` option sends it. */
  readonly version: string;
  /** Environments the release was deployed to; added to any it already has. */
  readonly environment?: ReadonlyArray<string> | undefined;
}

/** Register a release on the bound application. */
export type RegisterReleaseClient = (
  request: RegisterReleaseRequest,
) => Effect.Effect<CreateReleaseResponse, CreateReleaseError, RuntimeContext>;

/**
 * Register a release of an {@link Application} (`create_release`), so error
 * tracking can tell which version introduced or fixed an exception. Meant
 * for deploy pipelines and release jobs: a host that ships a version
 * registers it once, with the version its Sentry SDK reports.
 *
 * **Credential.** Registering a release needs an API token: the
 * application's DSN can only report events. The host receives the
 * {@link ApiToken} you pass — explicitly, never the deployer's own — under
 * the name you give it (`Redacted`), plus `<name>_TEAM_ID` when given, and
 * the application's id. The token can do whatever it can do in
 * the Errors API, so use a **team-scoped Errors API token**, never a global
 * one when you can avoid it.
 *
 * **Notifies.** Nobody; a release is a marker on the application's
 * timeline.
 *
 * Provide {@link RegisterReleaseHttp} on the host's implementation.
 *
 * @see https://betterstack.com/docs/errors/api/releases/create/
 *
 * ### Registering the running version
 * **Example:** A release job in a Cloud.Service
 * ```typescript
 * const ErrorsToken = BetterStack.apiTokenFromConfig("BETTERSTACK_ERRORS_TOKEN");
 *
 * export default class Releaser extends BetterStack.Cloud.Service<Releaser>()(
 *   "Releaser",
 *   { server: Box, main: import.meta.url },
 *   Effect.gen(function* () {
 *     const register = yield* BetterStack.Errors.RegisterRelease(Errors, ErrorsToken);
 *     const inHost = yield* BetterStack.withHostRuntime;
 *     const host = yield* ServerHost;
 *     yield* host.run(
 *       inHost(register({ version: "1.4.2", environment: ["production"] }).pipe(Effect.ignore)),
 *     );
 *   }).pipe(Effect.provide(BetterStack.Errors.RegisterReleaseHttp)),
 * ) {}
 * ```
 *
 * The same binding works on any Alchemy host (a Worker's deploy hook, a
 * Lambda Function): token and id are bound through `RuntimeContext`.
 *
 * @binding
 * @product Errors
 */
export interface RegisterRelease extends Binding.Service<
  RegisterRelease,
  "BetterStack.Errors.RegisterRelease",
  (application: Application, token: ApiToken) => Effect.Effect<RegisterReleaseClient>
> {}

export const RegisterRelease = Binding.Service<RegisterRelease>(
  "BetterStack.Errors.RegisterRelease",
);
