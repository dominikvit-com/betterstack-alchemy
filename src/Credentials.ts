import { lazyCredentials } from "alchemy/Auth/Resolve";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  BETTERSTACK_AUTH_PROVIDER_NAME,
  type BetterStackResolvedCredentials,
} from "./AuthProvider.ts";
import { Credentials, DEFAULT_ENDPOINTS, type Config } from "./sdk/credentials.ts";

export {
  Credentials,
  CredentialsFromEnv,
  DEFAULT_ENDPOINTS,
  fromApiToken,
  type Config as CredentialsConfig,
  type Endpoints,
} from "./sdk/credentials.ts";

// A stack program may require only Alchemy's services and provider services:
// Alchemy lets `Credentials` through by its `CredentialsLike` marker (as the
// Cloudflare and AWS providers mark theirs), so SDK calls (reference reads,
// lookups) type-check at plan time inside `Alchemy.Stack(...)`; `providers()`
// provides the credentials at runtime.
declare module "./sdk/credentials.ts" {
  interface Credentials {
    readonly kind: "Credentials";
  }
}

/**
 * Build a `Credentials` layer that resolves Better Stack credentials through
 * the Alchemy AuthProvider, using the selected profile (`default` unless
 * `ALCHEMY_PROFILE` / `--profile` says otherwise) or, in CI,
 * `BETTERSTACK_API_TOKEN` and `BETTERSTACK_TEAM_ID`.
 *
 * Resolution is lazy: nothing is read until the first API call.
 */
export const fromAuthProvider = () =>
  Layer.effect(
    Credentials,
    // `Credentials` has no error channel: a failed resolution dies, and the
    // engine reports it as `CredentialsRequired`.
    lazyCredentials<BetterStackResolvedCredentials>()(
      BETTERSTACK_AUTH_PROVIDER_NAME,
      (creds): Config => ({
        apiToken: creds.apiToken,
        teamId: creds.teamId,
        availabilityZone: creds.availabilityZone,
        endpoints: { ...DEFAULT_ENDPOINTS, ...creds.endpoints },
      }),
    ).pipe(Effect.map(Effect.orDie)),
  );

/**
 * The credentials {@link providers} use: a `Credentials` provided from
 * outside wins, otherwise {@link fromAuthProvider}. Deploy with another
 * token with
 * `BetterStack.providers().pipe(Layer.provide(BetterStack.fromApiToken({ apiToken })))`.
 */
export const providedOrDefault = () =>
  // A fresh layer per call: layers are memoized by identity, so a shared
  // instance built once with nothing provided would shadow a provided one.
  Credentials.pipe(
    Effect.serviceOption,
    Effect.map((provided) =>
      Option.isSome(provided) ? Layer.succeed(Credentials, provided.value) : fromAuthProvider(),
    ),
    Layer.unwrap,
  );
