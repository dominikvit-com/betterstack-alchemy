import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import { Bind, type EnvValue } from "../BetterStackBindings.ts";
import type { Application } from "./Application.ts";

/** Options of {@link Dsn}. */
export interface DsnOptions {
  /**
   * The environment variable the DSN is bound to. The default is the one
   * every Sentry SDK reads by itself, so `Sentry.init()` needs no `dsn`.
   * Give each application its own name when one host reports to several.
   *
   * @default "SENTRY_DSN"
   */
  readonly env?: string | undefined;
}

/**
 * Hand a host the Sentry DSN of an {@link Application}, so a Sentry SDK in
 * that host reports its exceptions to Better Stack error tracking.
 *
 * At deploy it binds the application's `dsn` (`Redacted`) into the host's
 * environment as `SENTRY_DSN` (or `options.env`); at runtime it returns an
 * Effect that reads the DSN back as a `Redacted`.
 *
 * Alchemy carries secrets through a host's environment in a marked form
 * (`{"_tag":"Redacted",…}`) that only Alchemy reads. On a host with a process
 * environment (a `Cloud.Service`, a container, Lambda) the binding puts the
 * plain DSN back into `process.env` when the host starts, so a Sentry SDK
 * that reads `SENTRY_DSN` itself works: `Sentry.init({ tracesSampleRate: 1 })`
 * after the binding. Elsewhere (a Cloudflare Worker's `env`) pass it
 * explicitly: `dsn: Redacted.value(yield* dsn)`.
 *
 * **Credential.** The host receives the DSN only: an ingestion token that
 * can only report events (errors, releases seen in events, web events) into
 * that one application. It reads nothing and manages nothing. No API token
 * reaches the host. That is the least Better Stack offers for reporting.
 *
 * **Cost.** Every reported exception counts against the team's error
 * tracking volume; sample with the Sentry SDK's options when it is high.
 *
 * Provide {@link DsnLive} on the host's implementation.
 *
 * @see https://betterstack.com/docs/errors/collecting-errors/sentry-sdk/
 *
 * ### Error tracking in a Cloud.Service
 * **Example:** Bind the DSN; Sentry reads `SENTRY_DSN`
 * ```typescript
 * export const Errors = BetterStack.Errors.Application("Errors", { platform: "node_errors" });
 *
 * export default class Api extends BetterStack.Cloud.Service<Api>()(
 *   "Api",
 *   { server: Box, main: import.meta.url, port: 3000 },
 *   Effect.gen(function* () {
 *     const dsn = yield* BetterStack.Errors.Dsn(Errors);
 *     return {
 *       fetch: Effect.gen(function* () {
 *         // e.g. Sentry.init({ dsn: Redacted.value(yield* dsn) }) once, at startup
 *         const value = yield* dsn;
 *         return HttpServerResponse.text(Redacted.value(value).length > 0 ? "ok" : "no dsn");
 *       }),
 *     };
 *   }).pipe(Effect.provide(BetterStack.Errors.DsnLive)),
 * ) {}
 * ```
 *
 * ### On any Alchemy host
 * The DSN is bound through `RuntimeContext`, so a Cloudflare Worker gets it
 * as a `secret_text` binding named `SENTRY_DSN` (what `@sentry/cloudflare`
 * reads from `env`) and a Lambda Function as an environment variable.
 *
 * @binding
 * @product Errors
 */
export interface Dsn extends Binding.Service<
  Dsn,
  "BetterStack.Errors.Dsn",
  (
    application: Application,
    options?: DsnOptions,
  ) => Effect.Effect<Effect.Effect<Redacted.Redacted<string>, never, RuntimeContext>>
> {}

export const Dsn = Binding.Service<Dsn>("BetterStack.Errors.Dsn");

/**
 * The implementation of {@link Dsn}: binds the DSN into the host's env and
 * reads it back. No API call. Provide it on the host's implementation.
 *
 * @layer
 * @product Errors
 * @provides BetterStack.Errors.Dsn
 */
export const DsnLive = Layer.succeed(
  Dsn,
  Effect.fn("BetterStack.Errors.Dsn")(function* (application: Application, options?: DsnOptions) {
    const key = options?.env ?? "SENTRY_DSN";
    const bind = yield* Bind;
    const env = yield* bind`BetterStack.Errors.Dsn(${application})`({
      // Cast: at bind time an attribute is its Output, but the resource type declares the resolved value.
      env: { [key]: application.dsn as unknown as EnvValue },
    });
    if (globalThis.__ALCHEMY_RUNTIME__) {
      // The host's env carries Alchemy's secret marker, which a Sentry SDK
      // reading `process.env.SENTRY_DSN` itself cannot parse: on a host with
      // a process environment, put the plain DSN there at startup.
      const dsn = yield* env.optional(key) as Effect.Effect<string | undefined>;
      const processEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } })
        .process?.env;
      if (dsn !== undefined && processEnv !== undefined && processEnv[key] !== dsn) {
        processEnv[key] = dsn;
      }
    }
    return env.secret(key);
  }),
);
