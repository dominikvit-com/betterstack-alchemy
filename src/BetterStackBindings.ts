/**
 * How a Better Stack binding reaches its host — any host: a `Cloud.Service`,
 * a Cloudflare Worker, a Lambda Function, a container. The Better Stack
 * counterpart of `AWSBindings` / `GCPBindings` in `../refs/alchemy`.
 *
 * Better Stack has no IAM, no workload identity and no API to mint scoped
 * credentials, so the order of "Federated identity over keys" ends at its
 * last step for every binding: the host gets a credential in its
 * environment. What this module decides is WHICH credential, and it is
 * always the least the platform offers for the operation:
 *
 * | Binding on | The host receives | Why it is the least |
 * | --- | --- | --- |
 * | a `Telemetry.Source` (ingest logs/metrics, telemetry export) | the source's own ingest `token` + its `ingestingHost` | a source token can only write into that one source; it reads nothing and manages nothing |
 * | an `Incidents.Heartbeat` (send/fail/report) | the heartbeat's secret `url` | the URL is the whole credential and it can only ping that heartbeat |
 * | an `Errors.Application` (the Sentry DSN) | the application's `dsn` | the DSN can only report events into that application |
 * | the management API (incidents, status reports, queries, releases) | the API token you pass explicitly, under the name you give it | Better Stack has no narrower credential; prefer a team-scoped token of the right product (an Uptime token for incidents, a Telemetry token for queries, an Errors token for releases) over a global one |
 *
 * The API token is never taken from the deployer's own credentials: a
 * management binding takes an {@link ApiToken} argument, and the docs of
 * each one say so.
 *
 * Everything goes through Alchemy's `RuntimeContext`:
 *
 * - at deploy, {@link Bind} writes each value with `runtime.set` (secrets stay
 *   `Redacted`: a Worker gets a `secret_text`, a `Cloud.Service` an env file
 *   only root can read);
 * - at runtime the binding reads them back with `runtime.get`, through the
 *   readers {@link Bind} returns, and calls the SDK with
 *   {@link withCredentials}.
 *
 * It never names a host type and never calls `host.bind`, so a binding works
 * on any Alchemy host. Inside a host bundle (`globalThis.__ALCHEMY_RUNTIME__`)
 * the deploy half is folded away; with no host at all (a script, a plan-time
 * `execute`) {@link Bind} writes nothing.
 *
 * Differences from the AWS/GCP shape, all because Better Stack has no IAM:
 * there are no grants (a {@link HostBinding} is env only), no identity
 * resources to create and no federated branch, so there is no
 * `__ALCHEMY_HOST_IDENTITY__` bundle fold either; `withCredentials` builds
 * the SDK's credentials from the bound env instead of from an ambient
 * identity or a token exchange.
 *
 * @module
 */
import type { Input } from "alchemy/Input";
import * as Output from "alchemy/Output";
import type { ResourceLike } from "alchemy/Resource";
import {
  CurrentRuntimeContext,
  RuntimeContext as RuntimeContextTag,
  type BaseRuntimeContext,
  type RuntimeContext,
} from "alchemy/RuntimeContext";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import {
  Credentials,
  DEFAULT_ENDPOINTS,
  IngestCredentials,
  ingestEndpoint,
  type Config as ApiConfig,
  type Endpoints,
  type IngestConfig,
} from "./sdk/credentials.ts";

// ---------------------------------------------------------------------------
// What a binding attaches
// ---------------------------------------------------------------------------

/** A value a binding puts into its host's environment. */
export type EnvValue = Input<string | Redacted.Redacted<string>>;

/**
 * What a Better Stack binding attaches to its host: environment variables
 * only (Better Stack has no IAM, so there are no grants). `Redacted` values
 * (and Outputs of them) are bound as secrets. An `undefined` entry is
 * skipped.
 */
export interface HostBinding {
  readonly env: Readonly<Record<string, EnvValue | undefined>>;
}

/**
 * The runtime half of a {@link Bind}: reads the bound values back from the
 * host's environment. Each read requires `RuntimeContext` (it only makes
 * sense inside a running host) and dies, naming the binding, when the value
 * is missing: that is a deploy that did not bind it, not a request error.
 */
export interface BoundEnv {
  /** A bound value as a string (a `Redacted` one unwrapped). */
  readonly string: (key: string) => Effect.Effect<string, never, RuntimeContext>;
  /** A bound value as a secret. */
  readonly secret: (key: string) => Effect.Effect<Redacted.Redacted<string>, never, RuntimeContext>;
  /** A bound value, or `undefined` when it was not bound. */
  readonly optional: (key: string) => Effect.Effect<string | undefined, never, RuntimeContext>;
}

/** A binding was used at runtime but the host's environment lacks a value it binds. */
export class BindingNotConfigured extends Error {
  readonly _tag = "BindingNotConfigured";
  constructor(
    readonly binding: string,
    readonly key: string,
  ) {
    super(
      `${binding}: ${key} is not set on this host. Bind it while the host initializes ` +
        "(inside the Service/Worker/Function implementation) and deploy again.",
    );
  }
}

/**
 * The env key for one field of a bound resource: `BETTERSTACK_<KIND>_<FQN>_<FIELD>`,
 * uppercase, `[A-Z0-9_]` only, so every host stores it verbatim.
 *
 * ```ts
 * envKey("SOURCE", source, "TOKEN") // "BETTERSTACK_SOURCE_APPLOGS_TOKEN"
 * ```
 */
export const envKey = (kind: string, resource: Pick<ResourceLike, "FQN">, field: string): string =>
  `BETTERSTACK_${kind}_${resource.FQN}_${field}`.replaceAll(/[^a-zA-Z0-9]/g, "_").toUpperCase();

const reveal = (value: unknown): string | undefined => {
  const plain = Redacted.isRedacted(value) ? Redacted.value(value) : value;
  if (plain === undefined || plain === null || plain === "") return undefined;
  return typeof plain === "string" ? plain : JSON.stringify(plain);
};

const reader = (label: string, runtime: BaseRuntimeContext | undefined): BoundEnv => {
  const read = (key: string) =>
    runtime === undefined
      ? Effect.succeed(undefined)
      : runtime.get<unknown>(key).pipe(Effect.map(reveal));
  const required = (key: string) =>
    read(key).pipe(
      Effect.flatMap((value) =>
        value === undefined
          ? Effect.die(new BindingNotConfigured(label, key))
          : Effect.succeed(value),
      ),
    );
  return {
    string: required,
    secret: (key) => required(key).pipe(Effect.map(Redacted.make)),
    optional: read,
  };
};

/**
 * Bind values into the current host and get their runtime readers.
 *
 * ```ts
 * const bind = yield* BetterStackBindings.Bind;
 * const env = yield* bind`BetterStack.Telemetry.IngestLogs(${source})`({
 *   env: { [tokenKey]: source.token, [hostKey]: source.ingestingHost },
 * });
 * // at runtime:
 * const token = yield* env.secret(tokenKey);
 * ```
 *
 * At deploy, inside a host's initialization, each entry is written with
 * `RuntimeContext.set` (a `Redacted` value or Output stays a secret). The
 * key must come back verbatim: a host that rewrites keys would leave the
 * runtime reader looking in the wrong place, so that dies at deploy. In a
 * host bundle, and with no host at all, nothing is written. The returned
 * readers close over the host's `RuntimeContext`, captured here at init.
 */
export const Bind: Effect.Effect<
  (
    template: TemplateStringsArray,
    ...resources: ReadonlyArray<Pick<ResourceLike, "FQN"> | string>
  ) => (binding: HostBinding) => Effect.Effect<BoundEnv>
> = Effect.sync(
  () =>
    (template, ...resources) =>
    (binding) =>
      Effect.gen(function* () {
        const label = template.reduce(
          (acc, part, i) =>
            `${acc}${part}${i < resources.length ? (typeof resources[i] === "string" ? resources[i] : (resources[i] as ResourceLike).FQN) : ""}`,
          "",
        );
        const runtime = yield* CurrentRuntimeContext;
        if (!globalThis.__ALCHEMY_RUNTIME__ && runtime !== undefined) {
          for (const [key, value] of Object.entries(binding.env)) {
            if (value === undefined) continue;
            const stored = yield* runtime.set(key, Output.asOutput(value as never));
            if (stored !== key) {
              return yield* Effect.die(
                new Error(
                  `${label}: host ${runtime.Type} stored ${key} as ${stored}; Better Stack bindings read it back by its own name`,
                ),
              );
            }
          }
        }
        return reader(label, runtime);
      }),
);

// ---------------------------------------------------------------------------
// Credentials at runtime
// ---------------------------------------------------------------------------

/**
 * Run an SDK operation with credentials resolved at call time, plus an HTTP
 * client (`fetch`, available on every host). Returns the operation with its
 * SDK requirements replaced by `RuntimeContext`, the "runtime-only" color.
 *
 * ```ts
 * const ingest = withCredentials(Ingest.ingestLogs, ingestLayer(env, tokenKey, hostKey));
 * yield* ingest({ events });
 * ```
 */
export const withCredentials =
  <I, A, E, Services>(
    operation: (input: I) => Effect.Effect<A, E, Services | HttpClient.HttpClient>,
    credentials: Effect.Effect<Layer.Layer<Services>, never, RuntimeContext>,
  ) =>
  (input: I): Effect.Effect<A, E, RuntimeContext> =>
    Effect.flatMap(credentials, (layer) =>
      operation(input).pipe(
        Effect.provide(
          Layer.mergeAll(layer, FetchHttpClient.layer) as Layer.Layer<
            Services | HttpClient.HttpClient
          >,
        ),
      ),
    );

/** No credentials: the operation needs only an HTTP client (heartbeat pings). */
export const noCredentials: Effect.Effect<Layer.Layer<never>> = Effect.succeed(Layer.empty);

/** The source-scoped ingest credentials, read from the bound env. */
export const ingestCredentials = (
  env: BoundEnv,
  keys: { readonly token: string; readonly host: string },
): Effect.Effect<Layer.Layer<IngestCredentials>, never, RuntimeContext> =>
  Effect.gen(function* () {
    const token = yield* env.secret(keys.token);
    const host = yield* env.string(keys.host);
    const config: IngestConfig = { token, endpoint: ingestEndpoint(host) };
    return Layer.succeed(IngestCredentials, Effect.succeed(config));
  });

// ---------------------------------------------------------------------------
// The management API token
// ---------------------------------------------------------------------------

/**
 * The API token a management binding (incidents, status reports, queries,
 * releases) puts into its host. Better Stack has no narrower credential for
 * these operations, so the host can do whatever the token can: use a
 * **team-scoped** token of the product the binding calls (an Uptime API token
 * for incidents and status pages, a Telemetry API token for queries, an
 * Errors API token for releases), never a global one when you can avoid it.
 *
 * It is always passed explicitly — never taken from the deployer's own
 * credentials. {@link apiTokenFromConfig} reads one from a named variable of
 * the deploying machine.
 */
export interface ApiToken {
  /**
   * The environment variable the host receives the token in, such as
   * `BETTERSTACK_INCIDENTS_TOKEN` (`[A-Za-z_][A-Za-z0-9_]*`); the team, when
   * given, goes in `<name>_TEAM_ID`. Each token has its own name, so one host
   * can hold several (an Uptime token and an Errors token).
   */
  readonly name: string;
  /** The token, a `Redacted` secret (or an Output of one). */
  readonly apiToken: Input<Redacted.Redacted<string>>;
  /**
   * The team to act in, such as `t123`. Needed only with a token that can
   * reach several teams (a global token); a team token acts in its team.
   */
  readonly teamId?: Input<string> | undefined;
}

/**
 * An {@link ApiToken} read from the deploying machine's configuration (the
 * process environment, or Alchemy's secrets) when the stack deploys, under
 * the variable you name; the host receives it under the same name. Missing
 * or empty fails the deploy. The value bound is what the deploying machine
 * had, whatever the host's own environment says at runtime.
 *
 * ```ts
 * const IncidentsToken = BetterStackBindings.apiTokenFromConfig("BETTERSTACK_INCIDENTS_TOKEN");
 * const open = yield* BetterStack.Incidents.CreateIncident(IncidentsToken);
 * ```
 */
export const apiTokenFromConfig = (
  name: string,
  options: { readonly teamId?: Input<string> | undefined } = {},
): ApiToken => ({
  name,
  apiToken: Output.fromEffect(
    Config.Redacted(name).pipe(
      Effect.flatMap((token) =>
        Redacted.value(token) === ""
          ? Effect.die(new Error(`${name} is empty: set it to a Better Stack API token`))
          : Effect.succeed(token),
      ),
      Effect.orDie,
    ),
  ) as Output.Output<Redacted.Redacted<string>>,
  teamId: options.teamId,
});

/** The env keys of the API endpoint overrides (one per API, shared by every token on a host). */
export const API_ENV = {
  incidents: "BETTERSTACK_INCIDENTS_URL",
  telemetry: "BETTERSTACK_TELEMETRY_URL",
  errors: "BETTERSTACK_ERRORS_URL",
} as const;

/**
 * The deploy's API endpoints that differ from Better Stack's defaults (a
 * stack pointed at a mock or a regional endpoint): the host is pointed at
 * the same API. Only base URLs are read, never the deployer's token. Read
 * behind the runtime guard; no `Credentials` in context, or credentials that
 * cannot be resolved (`CredentialsUnavailable`: no profile, nothing in the
 * environment), mean defaults. Any other failure is the deploy's to report.
 *
 * @internal Exported for tests.
 */
export const endpointOverride = (api: ManagementApi) =>
  Effect.gen(function* () {
    const provided = yield* Effect.serviceOption(Credentials);
    if (Option.isNone(provided)) return {};
    const config = yield* provided.value.pipe(
      Effect.map((c): ApiConfig | undefined => c),
      Effect.catchCause((cause) =>
        cause.reasons.length > 0 && cause.reasons.every(isCredentialsUnavailable)
          ? Effect.succeed(undefined)
          : Effect.failCause(cause),
      ),
    );
    if (config === undefined || config.endpoints[api] === DEFAULT_ENDPOINTS[api]) return {};
    return { [API_ENV[api]]: config.endpoints[api] };
  });

/** A defect of the typed "no credentials" kind (credential services die with it). */
const isCredentialsUnavailable = (reason: Cause.Reason<unknown>): boolean =>
  Cause.isDieReason(reason) && Predicate.isTagged(reason.defect, "CredentialsUnavailable");

/** The management APIs a binding can call. */
export type ManagementApi = Extract<keyof Endpoints, "incidents" | "telemetry" | "errors">;

/**
 * Bind an {@link ApiToken} into the current host (`<name>`, `<name>_TEAM_ID`,
 * and `BETTERSTACK_<API>_URL` when the deploy talks to a non-default endpoint
 * of `api`) and return the runtime `Credentials` for the SDK's
 * management operations. Used by every management binding.
 */
export const bindApiToken = Effect.fn("BetterStackBindings.bindApiToken")(function* (
  label: string,
  api: ManagementApi,
  token: ApiToken,
) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(token.name)) {
    return yield* Effect.die(
      new Error(`${label}: API token name ${JSON.stringify(token.name)} is not an env name`),
    );
  }
  const keys = { token: token.name, teamId: `${token.name}_TEAM_ID` };
  const bind = yield* Bind;
  const overrides = globalThis.__ALCHEMY_RUNTIME__ ? {} : yield* endpointOverride(api);
  const env = yield* bind`${label}`({
    env: {
      [keys.token]: token.apiToken,
      [keys.teamId]: token.teamId,
      ...overrides,
    },
  });
  const credentials: Effect.Effect<Layer.Layer<Credentials>, never, RuntimeContext> = Effect.gen(
    function* () {
      const apiToken = yield* env.secret(keys.token);
      const teamId = yield* env.optional(keys.teamId);
      const config: ApiConfig = {
        apiToken,
        teamId,
        endpoints: {
          ...DEFAULT_ENDPOINTS,
          incidents: (yield* env.optional(API_ENV.incidents)) ?? DEFAULT_ENDPOINTS.incidents,
          telemetry: (yield* env.optional(API_ENV.telemetry)) ?? DEFAULT_ENDPOINTS.telemetry,
          errors: (yield* env.optional(API_ENV.errors)) ?? DEFAULT_ENDPOINTS.errors,
        },
      };
      return Layer.succeed(Credentials, Effect.succeed(config));
    },
  );
  return credentials;
});

/**
 * The `id` of a bound resource at runtime: the attribute bound into the
 * host's env (ids are not secrets), read back per call.
 */
export const bindId = Effect.fn("BetterStackBindings.bindId")(function* (
  label: string,
  key: string,
  id: EnvValue,
) {
  const bind = yield* Bind;
  const env = yield* bind`${label}`({ env: { [key]: id } });
  return env.string(key);
});

/**
 * Run runtime-only binding calls in a host's background loop.
 *
 * A binding's runtime client requires `RuntimeContext` ("only inside a
 * running host"). Request handlers get it from the host; a loop registered
 * with `ServerHost.run` keeps its requirements, so give it the host's
 * context, captured here while the host initializes:
 *
 * ```ts
 * const inHost = yield* BetterStack.withHostRuntime;
 * const alive = yield* BetterStack.Incidents.SendHeartbeat(WorkerAlive);
 * const host = yield* ServerHost;
 * yield* host.run(inHost(alive().pipe(Effect.ignore, Effect.repeat(Schedule.spaced("1 minute")))));
 * ```
 *
 * With no host (a script) the effect is returned as is.
 */
export const withHostRuntime: Effect.Effect<
  <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, RuntimeContext>>
> = Effect.map(
  CurrentRuntimeContext,
  (runtime) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      (runtime === undefined
        ? effect
        : Effect.provideService(effect, RuntimeContextTag, runtime)) as Effect.Effect<
        A,
        E,
        Exclude<R, RuntimeContext>
      >,
);
