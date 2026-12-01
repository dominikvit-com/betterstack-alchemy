import { AuthError } from "alchemy/Auth/AuthProvider";
import { getEnv, getEnvRedacted } from "alchemy/Auth/Env";
import {
  makeStoredAuthProvider,
  storedSecret,
  storedValueText,
  type StoredAuthConfig,
  type StoredValues,
} from "alchemy/Auth/StoredAuthProvider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { DEFAULT_ENDPOINTS, type Endpoints } from "./sdk/credentials.ts";

export const BETTERSTACK_AUTH_PROVIDER_NAME = "BetterStack";
export const BETTERSTACK_API_TOKEN_ENV = "BETTERSTACK_API_TOKEN";
export const BETTERSTACK_TEAM_ID_ENV = "BETTERSTACK_TEAM_ID";
export const BETTERSTACK_AVAILABILITY_ZONE_ENV = "BETTERSTACK_AVAILABILITY_ZONE";

export type BetterStackAuthConfig = StoredAuthConfig;

/**
 * Better Stack credentials resolved from an Alchemy profile or from the CI
 * environment.
 */
export interface BetterStackResolvedCredentials {
  readonly type: "apiToken";
  /** A global API token, or a team-scoped Incidents / Telemetry / Cloud token. */
  readonly apiToken: Redacted.Redacted<string>;
  /** Team to act in (e.g. `t123`); needed with a global token that reaches several teams. */
  readonly teamId?: string | undefined;
  /** Default Cloud availability zone, such as `us-west-2a`. */
  readonly availabilityZone?: string | undefined;
  /** Base URL overrides per API; unset entries use {@link DEFAULT_ENDPOINTS}. */
  readonly endpoints?: Partial<Endpoints> | undefined;
  readonly source: {
    readonly type: BetterStackAuthConfig["method"] | "env";
    readonly details?: string;
  };
}

/** Profile field name → SDK endpoint key, for the optional endpoint overrides. */
const ENDPOINT_FIELDS = {
  incidentsUrl: "incidents",
  telemetryUrl: "telemetry",
  errorsUrl: "errors",
  accountUrl: "account",
  cloudUrl: "cloud",
} as const satisfies Record<string, keyof Endpoints>;

const endpointOverrides = (values: StoredValues): Partial<Endpoints> | undefined => {
  const entries = Object.entries(ENDPOINT_FIELDS).flatMap(([field, key]) => {
    const value = storedValueText(values[field]);
    return value ? [[key, value] as const] : [];
  });
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
};

const readEnvironment = Effect.gen(function* () {
  const apiToken = yield* getEnvRedacted(BETTERSTACK_API_TOKEN_ENV);
  if (!apiToken || Redacted.value(apiToken) === "") {
    return yield* AuthError.make({
      message: `Better Stack CI credentials not found. Set ${BETTERSTACK_API_TOKEN_ENV}.`,
    });
  }
  const teamId = (yield* getEnv(BETTERSTACK_TEAM_ID_ENV)) || undefined;
  const availabilityZone = (yield* getEnv(BETTERSTACK_AVAILABILITY_ZONE_ENV)) || undefined;
  return {
    type: "apiToken" as const,
    apiToken,
    teamId,
    availabilityZone,
    source: {
      type: "env" as const,
      details: teamId
        ? `${BETTERSTACK_API_TOKEN_ENV}, ${BETTERSTACK_TEAM_ID_ENV}`
        : BETTERSTACK_API_TOKEN_ENV,
    },
  } satisfies BetterStackResolvedCredentials;
});

const betterStackAuth = makeStoredAuthProvider<BetterStackResolvedCredentials>({
  provider: BETTERSTACK_AUTH_PROVIDER_NAME,
  fields: [
    {
      name: "apiToken",
      label:
        "Better Stack API token (a global API token, or a team-scoped Incidents / Telemetry / Cloud token)",
      secret: true,
    },
    {
      name: "teamId",
      label:
        "Better Stack team id, e.g. t123 (needed with a global token that reaches several teams)",
      optional: true,
    },
    {
      name: "availabilityZone",
      label: "Default Better Stack Cloud availability zone, e.g. us-west-2a (Cloud resources only)",
      optional: true,
    },
    {
      name: "incidentsUrl",
      label: "Incidents (Uptime) API base URL",
      optional: true,
      placeholder: DEFAULT_ENDPOINTS.incidents,
    },
    {
      name: "telemetryUrl",
      label: "Telemetry API base URL",
      optional: true,
      placeholder: DEFAULT_ENDPOINTS.telemetry,
    },
    {
      name: "errorsUrl",
      label: "Errors API base URL",
      optional: true,
      placeholder: DEFAULT_ENDPOINTS.errors,
    },
    {
      name: "accountUrl",
      label: "Account API base URL",
      optional: true,
      placeholder: DEFAULT_ENDPOINTS.account,
    },
    {
      name: "cloudUrl",
      label: "Cloud API URL template ({availability_zone} is replaced per request)",
      optional: true,
      placeholder: DEFAULT_ENDPOINTS.cloud,
    },
  ],
  toResolved: (values, source) => ({
    type: "apiToken",
    apiToken: storedSecret(values.apiToken) ?? Redacted.make(""),
    teamId: storedValueText(values.teamId) || undefined,
    availabilityZone: storedValueText(values.availabilityZone) || undefined,
    endpoints: endpointOverrides(values),
    source: { type: source },
  }),
  readEnvironment,
  environment: [
    {
      name: BETTERSTACK_API_TOKEN_ENV,
      required: true,
      secret: true,
      description: "Global API token, or a team-scoped Incidents / Telemetry / Cloud token.",
    },
    {
      name: BETTERSTACK_TEAM_ID_ENV,
      required: false,
      description:
        "Team to act in (e.g. t123); needed with a global token that reaches several teams.",
    },
    {
      name: BETTERSTACK_AVAILABILITY_ZONE_ENV,
      required: false,
      description: "Default Cloud availability zone, such as us-west-2a.",
    },
  ],
});

/**
 * Layer that registers the Better Stack {@link AuthProvider} into the
 * {@link AuthProviders} registry when built. Included in
 * {@link providers} and contributed lazily through `Contributions.ts`, so
 * `alchemy profile edit` can configure it.
 */
export const BetterStackAuth = betterStackAuth.layer;

/** Schema of Better Stack's stored profile values. */
export const BetterStackStoredCredentials = betterStackAuth.storedSchema;
export type BetterStackStoredCredentials = typeof BetterStackStoredCredentials.Type;
