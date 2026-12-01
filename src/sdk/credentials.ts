/**
 * Better Stack credentials -- hand-written.
 *
 * The `Credentials` service holds an *effect* that resolves the current
 * credentials on every request (the protocol resolves it per request on the
 * calling fiber), the same shape distilled's SDKs use.
 */
import * as EffectConfig from "@distilled.cloud/core/config";
import { ConfigError } from "@distilled.cloud/core/errors";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

/** Base URL per Better Stack API. */
export interface Endpoints {
  /** Uptime / incident management API. Default `https://uptime.betterstack.com`. */
  readonly incidents: string;
  /** Telemetry (logs, metrics, dashboards) API. Default `https://telemetry.betterstack.com`. */
  readonly telemetry: string;
  /** Error tracking API. Default `https://errors.betterstack.com`. */
  readonly errors: string;
  /** Account / team management API. Default `https://betterstack.com`. */
  readonly account: string;
  /** URL template; `{availability_zone}` is replaced per request. */
  readonly cloud: string;
}

export const DEFAULT_ENDPOINTS: Endpoints = {
  incidents: "https://uptime.betterstack.com",
  telemetry: "https://telemetry.betterstack.com",
  errors: "https://errors.betterstack.com",
  account: "https://betterstack.com",
  cloud: "https://{availability_zone}.betterstackcloud.com",
};

export interface Config {
  readonly apiToken: Redacted.Redacted<string>;
  /** Team to act in, such as "t123". Needed when the token can reach several teams (a global API token). */
  readonly teamId?: string | undefined;
  readonly endpoints: Endpoints;
  /**
   * Default Cloud availability zone, such as "us-west-2a", for Cloud calls
   * that don't pass `availabilityZone` themselves (the call's value wins).
   */
  readonly availabilityZone?: string | undefined;
}

export class Credentials
  extends /*@__PURE__*/ Context.Service<Credentials, Effect.Effect<Config>>()(
    "BetterStackCredentials",
  ) {}

/**
 * Layer from a redacted API token, an optional team, optional endpoint
 * overrides and an optional default Cloud availability zone.
 */
export const fromApiToken = (config: {
  readonly apiToken: Redacted.Redacted<string>;
  readonly teamId?: string | undefined;
  readonly endpoints?: Partial<Endpoints> | undefined;
  readonly availabilityZone?: string | undefined;
}): Layer.Layer<Credentials> =>
  Layer.succeed(
    Credentials,
    Effect.succeed({
      apiToken: config.apiToken,
      teamId: config.teamId,
      endpoints: { ...DEFAULT_ENDPOINTS, ...stripUndefined(config.endpoints) },
      availabilityZone: config.availabilityZone,
    }),
  );

const stripUndefined = (endpoints: Partial<Endpoints> | undefined): Partial<Endpoints> =>
  Object.fromEntries(
    Object.entries(endpoints ?? {}).filter(([, value]) => value !== undefined),
  ) as Partial<Endpoints>;

const envConfig = /*@__PURE__*/ EffectConfig.all({
  apiToken: /*@__PURE__*/ EffectConfig.option(
    /*@__PURE__*/ EffectConfig.String("BETTERSTACK_API_TOKEN"),
  ),
  teamId: /*@__PURE__*/ EffectConfig.option(
    /*@__PURE__*/ EffectConfig.String("BETTERSTACK_TEAM_ID"),
  ),
  availabilityZone: /*@__PURE__*/ EffectConfig.option(
    /*@__PURE__*/ EffectConfig.String("BETTERSTACK_AVAILABILITY_ZONE"),
  ),
});

/** One DNS label: what a zone must be to go into the Cloud host name. */
const HOST_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

/**
 * Build {@link Credentials} from environment variables.
 *
 * - `BETTERSTACK_API_TOKEN` (required) -- a team or global API token.
 * - `BETTERSTACK_TEAM_ID` (optional) -- the team to act in with a global token.
 * - `BETTERSTACK_AVAILABILITY_ZONE` (optional) -- default Cloud availability
 *   zone, such as `us-west-2a`.
 *
 * The configuration is read once, when the layer is built: a problem there
 * fails the layer with `ConfigError`.
 */
export const CredentialsFromEnv: Layer.Layer<Credentials, ConfigError> = /*@__PURE__*/ Layer.effect(
  Credentials,
  /*@__PURE__*/ Effect.gen(function* () {
    const missing = () =>
      new ConfigError({ message: "BETTERSTACK_API_TOKEN environment variable is required" });
    const config = yield* envConfig.pipe(Effect.mapError(missing));
    const apiToken = Option.getOrUndefined(config.apiToken);
    if (!apiToken) return yield* missing();
    const teamId = Option.getOrUndefined(config.teamId);
    const zone = Option.getOrUndefined(config.availabilityZone);
    if (zone !== undefined && zone !== "" && !HOST_LABEL.test(zone)) {
      return yield* new ConfigError({
        message: `BETTERSTACK_AVAILABILITY_ZONE must be one DNS label, such as us-west-2a; got ${JSON.stringify(zone)}`,
      });
    }
    const resolved: Config = {
      apiToken: Redacted.make(apiToken),
      teamId: teamId === "" ? undefined : teamId,
      endpoints: DEFAULT_ENDPOINTS,
      availabilityZone: zone === "" ? undefined : zone,
    };
    return Effect.succeed(resolved);
  }),
);

// ---------------------------------------------------------------------------
// Ingest (the data plane of a Telemetry source)
// ---------------------------------------------------------------------------

/**
 * What the ingest operations (`services/ingest.ts`) send with: a source's own
 * token and the base URL of its ingesting host. Not the API token: a source
 * token can only send data into its source.
 */
export interface IngestConfig {
  /** The source's ingestion token (a source's `token`). Sent as `Authorization: Bearer`. */
  readonly token: Redacted.Redacted<string>;
  /** Base URL of the source's ingesting host, such as `https://s123.eu-nbg-2.betterstackdata.com`. */
  readonly endpoint: string;
}

export class IngestCredentials
  extends /*@__PURE__*/ Context.Service<IngestCredentials, Effect.Effect<IngestConfig>>()(
    "BetterStackIngestCredentials",
  ) {}

/**
 * The base URL for an `ingesting_host`: the host as the API returns it
 * (`s123.eu-nbg-2.betterstackdata.com`) gets `https://`; a URL (a test stub's
 * `http://127.0.0.1:1234`) is kept, without a trailing slash.
 */
export const ingestEndpoint = (ingestingHost: string): string => {
  const trimmed = ingestingHost.trim().replace(/\/+$/, "");
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
};

/** A source's host as the API returns it, or a URL: what `ingestEndpoint` accepts. */
const INGEST_HOST = /^(https?:\/\/)?[a-z0-9.-]+(:\d+)?\/?$/i;

/**
 * Layer for a source's data plane, from the source's `token` and
 * `ingesting_host` (both on `Telemetry.getSource` / `createSource`).
 * `ingestingHost` may also be a full URL, which is how a test points it at
 * a stub.
 */
export const fromSource = (config: {
  readonly token: Redacted.Redacted<string>;
  readonly ingestingHost: string;
}): Layer.Layer<IngestCredentials> =>
  Layer.succeed(
    IngestCredentials,
    Effect.succeed({ token: config.token, endpoint: ingestEndpoint(config.ingestingHost) }),
  );

const ingestEnvConfig = /*@__PURE__*/ EffectConfig.all({
  token: /*@__PURE__*/ EffectConfig.option(
    /*@__PURE__*/ EffectConfig.String("BETTERSTACK_SOURCE_TOKEN"),
  ),
  host: /*@__PURE__*/ EffectConfig.option(
    /*@__PURE__*/ EffectConfig.String("BETTERSTACK_INGESTING_HOST"),
  ),
});

/**
 * {@link IngestCredentials} from the environment:
 *
 * - `BETTERSTACK_SOURCE_TOKEN` (required) -- the source's token.
 * - `BETTERSTACK_INGESTING_HOST` (required) -- the source's `ingesting_host`,
 *   or a URL.
 *
 * Read and checked when the layer is built; a problem fails it with `ConfigError`.
 */
export const IngestCredentialsFromEnv: Layer.Layer<IngestCredentials, ConfigError> =
  /*@__PURE__*/ Layer.effect(
    IngestCredentials,
    /*@__PURE__*/ Effect.gen(function* () {
      const missing = () =>
        new ConfigError({
          message:
            "BETTERSTACK_SOURCE_TOKEN and BETTERSTACK_INGESTING_HOST environment variables are required",
        });
      const config = yield* ingestEnvConfig.pipe(Effect.mapError(missing));
      const token = Option.getOrUndefined(config.token);
      const host = Option.getOrUndefined(config.host);
      if (!token || !host) return yield* missing();
      if (!INGEST_HOST.test(host.trim())) {
        return yield* new ConfigError({
          message: `BETTERSTACK_INGESTING_HOST must be a host name or URL, got ${JSON.stringify(host)}`,
        });
      }
      const resolved: IngestConfig = {
        token: Redacted.make(token),
        endpoint: ingestEndpoint(host),
      };
      return Effect.succeed(resolved);
    }),
  );
