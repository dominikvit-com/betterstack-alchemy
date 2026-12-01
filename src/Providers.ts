import { CredentialsStoreLive } from "alchemy/Auth/Credentials";
import { ProfileStoreLive } from "alchemy/Auth/Profile";
import * as Provider from "alchemy/Provider";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Account from "./Account/index.ts";
import { BetterStackAuth } from "./AuthProvider.ts";
import * as Cloud from "./Cloud/index.ts";
import * as Credentials from "./Credentials.ts";
import * as Errors from "./Errors/index.ts";
import * as Incidents from "./Incidents/index.ts";
import * as DeployRetry from "./internal/DeployRetry.ts";
import { Retry } from "./sdk/retry.ts";
import * as Telemetry from "./Telemetry/index.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("BetterStack") {}

const make = () =>
  Layer.effect(
    Providers,
    Provider.collection([
      ...Incidents.resources,
      ...Telemetry.resources,
      ...Errors.resources,
      ...Cloud.resources,
      ...Account.resources,
    ]),
  ).pipe(
    // One nested group per namespace (each about 20–40 layers), so no single
    // `Layer.mergeAll` grows past the size the type checker handles well.
    Layer.provide(
      Layer.mergeAll(
        Incidents.providers(),
        Telemetry.providers(),
        Errors.providers(),
        Cloud.providers(),
        Account.providers(),
      ),
    ),
    Layer.provideMerge(Layer.succeed(Retry, DeployRetry.policy)),
    Layer.provideMerge(Credentials.providedOrDefault()),
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.provideMerge(BetterStackAuth),
    Layer.provideMerge(ProfileStoreLive),
    Layer.provideMerge(CredentialsStoreLive),
    Layer.orDie,
  );

let cached: ReturnType<typeof make> | undefined;

export type ProviderRequirements = Layer.Services<ReturnType<typeof providers>>;

/**
 * Better Stack providers and credentials: every resource provider in the
 * Incidents, Telemetry, Errors, Cloud and Account namespaces, the SDK
 * `Credentials` (resolved from the Alchemy profile, or provided from outside),
 * the deploy retry policy, an `HttpClient`, and the Better Stack
 * AuthProvider so `alchemy profile edit` can configure it.
 *
 * Memoized: the collection registers ~95 provider layers, and rebuilding
 * them per call costs memory in long-lived processes such as the test runner.
 *
 * @example
 * ```typescript
 * import * as Alchemy from "alchemy";
 * import * as BetterStack from "betterstack-alchemy";
 * import * as Effect from "effect/Effect";
 *
 * export default Alchemy.Stack(
 *   "Monitoring",
 *   { providers: BetterStack.providers(), state: Alchemy.localState() },
 *   Effect.gen(function* () {
 *     return {};
 *   }),
 * );
 * ```
 */
export const providers = () => (cached ??= make());
