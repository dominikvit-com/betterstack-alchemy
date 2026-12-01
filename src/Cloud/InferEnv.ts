// Adapted from alchemy-run/alchemy packages/railway/src/InferEnv.ts (Apache-2.0); modified.
import type * as Effect from "effect/Effect";

/**
 * Typed `env` for an async (non-Effect) `Cloud.Service`: the second
 * argument its `fetch(request, env)` receives. A Service's bindings are
 * environment variables of a systemd unit, so every entry is a `string`
 * (the same mapping as `Railway.InferEnv`).
 *
 * **Example:**
 * ```typescript
 * export const Ping = BetterStack.Cloud.Service("Ping", {
 *   server: Box,
 *   main: "./src/ping.ts",
 *   port: 3000,
 *   env: { GREETING: "hello", SOURCE_TOKEN: source.token },
 * });
 * export type PingEnv = BetterStack.Cloud.InferEnv<typeof Ping>;
 * ```
 */
export type InferEnv<S> =
  S extends Effect.Effect<infer A, infer _E, infer _R>
    ? InferEnv<A>
    : S extends { readonly Props: { readonly env?: infer E } }
      ? InferEnvRecord<Exclude<E, undefined>>
      : InferEnvRecord<S>;

type InferEnvRecord<E> = {
  readonly [K in keyof E]: string;
};
