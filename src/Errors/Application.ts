import { Resource } from "alchemy/Resource";
import * as Redacted from "effect/Redacted";
import { crud } from "../internal/crud.ts";
import { withInput } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Errors from "../sdk/services/errors.ts";

/** Props of {@link Application}: the Errors API's application fields, camelCased. */
export interface ApplicationProps
  extends Omit<Errors.CreateApplicationRequest, "teamId" | "name">, TeamProp {
  /** Application name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link Application}: the application as the API returns it, plus its Sentry DSN. */
export interface ApplicationAttributes extends Omit<Errors.Application, "token" | "jsTagToken"> {
  /** Ingestion token: the secret part of {@link ApplicationAttributes.dsn}. */
  token?: Redacted.Redacted<string> | undefined;
  /**
   * The token of the browser tag, separate from `token`. Pass it as the `?t=`
   * value when you load the `/b.js` browser tag. `null` for a platform without
   * a browser tag.
   */
  jsTagToken?: Redacted.Redacted<string> | null | undefined;
  /**
   * The DSN to configure a Sentry SDK with:
   * `https://<token>@<ingestingHost>/<id>`, as the Better Stack docs build it.
   * `undefined` until the API answers both `token` and `ingestingHost`.
   */
  dsn?: Redacted.Redacted<string> | undefined;
}

/** Props for {@link Application.lookup}: find an application this stack doesn't manage. */
export type ApplicationLookup =
  | {
      /** The application's id. */
      id: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The application's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type Application = Resource<
  "BetterStack.Errors.Application",
  ApplicationProps,
  ApplicationAttributes,
  never,
  Providers,
  ApplicationLookup
>;

const reveal = (value: string | Redacted.Redacted<string>): string =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;

/**
 * The SDK types a secret as `string | Redacted` (the encode side accepts
 * both); decoded responses hold `Redacted`. Narrow the type, wrapping a
 * plain string should one ever arrive.
 */
const secret = <T extends string | Redacted.Redacted<string> | null | undefined>(value: T) =>
  (typeof value === "string" ? Redacted.make(value) : value) as
    | Redacted.Redacted<string>
    | Exclude<T, string | Redacted.Redacted<string>>;

/** Response → attributes: secrets as `Redacted`, and the DSN the Sentry SDK takes. */
export const toApplicationAttributes = (app: Errors.Application): ApplicationAttributes => ({
  ...app,
  token: secret(app.token),
  jsTagToken: secret(app.jsTagToken),
  dsn:
    app.token !== undefined && app.ingestingHost !== undefined
      ? Redacted.make(`https://${reveal(app.token)}@${app.ingestingHost}/${app.id}`)
      : undefined,
});

/**
 * A Better Stack error-tracking application: collects the exceptions,
 * releases and web events of one service. Better Stack error tracking speaks
 * the Sentry protocol, so a service reports to it with the official Sentry
 * SDK for its platform, configured with the application's DSN.
 *
 * `platform`, `dataRegion`, `correlateWithSourceId` and `teamId` are set on
 * create only: changing one replaces the application (a new DSN). Everything
 * else updates in place; removing `applicationGroupId`, the code-mapping
 * fields, the repository names or `spikeProtectionBaselineMultiplier` clears
 * them. `name` defaults to a generated unique name; an existing application
 * with the same explicit `name` is adopted with `--adopt`.
 *
 * Destroying the application deletes it **with all the data it received**
 * (the delete is sent with `force=true`). Retain it with
 * `RemovalPolicy.retain()` where that data matters.
 *
 * @see https://betterstack.com/docs/errors/collecting-errors/sentry-sdk/
 *
 * ### Creating an application
 * **Example:** A Bun service's error tracking
 * ```typescript
 * const errors = yield* BetterStack.Errors.Application("api-errors", {
 *   name: "API",
 *   platform: "bun_errors",
 * });
 * ```
 *
 * ### Configuring the Sentry SDK
 * The SDK needs the DSN, `https://<token>@<ingestingHost>/<id>`, which the
 * application exposes as `dsn` (a `Redacted` secret; `token` and
 * `ingestingHost` are there too). Hand it to the service as environment:
 * the same `env` record works for a `Cloud.Service`, a Cloudflare Worker or
 * any host that sets environment variables.
 *
 * **Example:** The environment a Sentry SDK reads
 * ```typescript
 * const errors = yield* BetterStack.Errors.Application("api-errors", {
 *   platform: "bun_errors",
 * });
 * const env = {
 *   SENTRY_DSN: errors.dsn,
 *   SENTRY_ENVIRONMENT: "production",
 * };
 * ```
 *
 * and in the service, as the Better Stack docs show for Node.js and Bun:
 * ```typescript
 * import * as Sentry from "@sentry/bun";
 * Sentry.init({ dsn: process.env.SENTRY_DSN, tracesSampleRate: 1.0 });
 * ```
 *
 * ### Grouping applications
 * **Example:** An application in an {@link ApplicationGroup}
 * ```typescript
 * const group = yield* BetterStack.Errors.ApplicationGroup("production", {
 *   name: "Production apps",
 * });
 * yield* BetterStack.Errors.Application("web-errors", {
 *   platform: "next_js_errors",
 *   applicationGroupId: group.id,
 * });
 * ```
 *
 * ### Registering releases
 * **Example:** A {@link Release} of the application
 * ```typescript
 * const errors = yield* BetterStack.Errors.Application("api-errors", {
 *   platform: "bun_errors",
 * });
 * yield* BetterStack.Errors.Release("v1", {
 *   applicationId: errors.id,
 *   version: "v1.2.3",
 *   environment: ["production"],
 * });
 * ```
 *
 * ### Looking up an existing application
 * **Example:** Find an application by id
 * ```typescript
 * const existing = BetterStack.Errors.Application.lookup({ id: "123456" });
 * ```
 *
 * **Example:** Find an application by name (fails with `AmbiguousLookup` when several share it)
 * ```typescript
 * const byName = BetterStack.Errors.Application.lookup({ name: "Production API" });
 * ```
 *
 * @resource
 * @product Errors
 */
export const Application = Resource<Application>("BetterStack.Errors.Application");

export const ApplicationProvider = () =>
  crud(Application, {
    ops: {
      create: Errors.createApplication,
      read: Errors.getApplication,
      update: Errors.updateApplication,
      // Without force=true the API refuses to delete an application that has received data.
      delete: withInput(Errors.deleteApplication, { force: true }),
      list: Errors.listApplication,
    },
    key: (app) => ({ id: app.id }),
    toAttributes: (app) => ({ ...toApplicationAttributes(app) }),
    // The API merges `jsTagConfiguration` (an update changes only the keys sent) and never
    // returns `customBucket.secretAccessKey`: compare only what the config declares.
    compare: { jsTagConfiguration: "subset", customBucket: "subset" },
    physicalName: { prop: "name" },
    nullOnRemove: [
      "applicationGroupId",
      "codeMappingSourceRoot",
      "codeMappingStackRoot",
      "githubRepositoryName",
      "gitlabRepositoryName",
      "spikeProtectionBaselineMultiplier",
    ],
    // Adopt an application with the same explicit name and platform.
    adoptBy: {
      match: (props) =>
        props.name === undefined
          ? undefined
          : (app) => app.name === props.name && app.platform === props.platform,
    },
    lookup: { match: (lookup, app) => "name" in lookup && app.name === lookup.name },
    stables: ["id", "teamId", "createdAt", "token", "dsn", "ingestingHost", "tableName"],
  });
