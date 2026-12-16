import { Resource } from "alchemy/Resource";
import type * as Redacted from "effect/Redacted";
import { present, redacted, type RotateCredentialsProp } from "../internal/connection.ts";
import { budget, engineProvider, httpsUrl } from "../internal/managedService.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link ClickHouse}. */
export interface ClickHouseProps
  extends
    Omit<Cloud.CreateClickhouseRequest, "teamId" | "availabilityZone" | "name">,
    TeamProp,
    ZoneProp,
    RotateCredentialsProp {
  /**
   * The instance's name, up to 255 characters, unique among the
   * organization's ClickHouse instances that aren't `failed` or `destroyed`.
   * Defaults to a unique name generated from the stack, stage and logical id.
   * Changes in place.
   */
  name?: string;
}

/** Attributes of {@link ClickHouse}: the instance as the API returns it, plus where to connect. */
export interface ClickHouseAttributes extends Omit<Cloud.ClickHouse, "id">, ZoneAttribute {
  /** The instance's ID. */
  id: string;
  /**
   * The hostname to connect to from the private networks attached to the
   * instance (`endpoint.hostname`): native protocol on `9000` (`9440` with
   * TLS), HTTP on `8123` (`8443` with HTTPS). `undefined` until provisioned.
   */
  host: string | undefined;
  /**
   * The hostname to connect to from the internet (`endpoint.publicHostname`),
   * TLS ports only (`9440`, `8443`); `undefined` unless `publicAccess` is on.
   */
  publicHost: string | undefined;
  /**
   * The HTTPS URL for the private networks, `https://<host>:8443`, without
   * credentials (built from `endpoint.hostname` and `endpoint.ports.https`).
   */
  httpsUrl: string | undefined;
  /** The public HTTPS URL, `https://<publicHost>:8443`, without credentials; `undefined` unless `publicAccess` is on. */
  publicHttpsUrl: string | undefined;
  /** The admin user, `admin` (credentials `user`). */
  user: string | undefined;
  /** The admin user's password (credentials `password`). */
  password: Redacted.Redacted<string> | undefined;
  /**
   * The default database, `defaultdb` (credentials `database`). The HTTP
   * interface answers in ClickHouse's own `default` database unless a request
   * names one (`?database=defaultdb`).
   */
  database: string | undefined;
  /**
   * `clickhouse://` URI (native protocol over TLS) for your private networks,
   * with the password in it (credentials `uri`).
   */
  connectionUri: Redacted.Redacted<string> | undefined;
  /** The same from the internet, `undefined` unless `publicAccess` is on (credentials `public_uri`). */
  publicConnectionUri: Redacted.Redacted<string> | undefined;
  /** The CA certificate (PEM) that signs the instance's TLS certificate. */
  caCertificate: string | undefined;
  /** After a rotation: until when the previous password still works; `undefined` otherwise. */
  rotatingUntil: string | undefined;
}

/** Props for {@link ClickHouse.lookup}: find an instance this stack doesn't manage. */
export type ClickHouseLookup =
  | {
      /** The instance's ID. */
      id: string;
      /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    }
  | {
      /** The instance's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    };

export type ClickHouse = Resource<
  "BetterStack.Cloud.ClickHouse",
  ClickHouseProps,
  ClickHouseAttributes,
  never,
  Providers,
  ClickHouseLookup
>;

/**
 * A managed ClickHouse instance. An instance runs on one node with no
 * replicas, so snapshots are how you recover from data loss (see
 * {@link ClickHouseScheduledSnapshot}). Deploying blocks until the instance
 * is `running` (up to 30 minutes), and fails with a typed `WaitFailed` when
 * it ends `failed` or `degraded`, or `WaitTimeout` past the budget.
 *
 * **Plans and versions.** `type` is the plan, `CH1` (4 vCPU, 4 GB, 64 GB,
 * per Better Stack's ClickHouse docs) to `CH8`; `Cloud.listClickhouseType`
 * lists them with prices.
 * `engineVersion` is the LTS version, defaulting to the latest;
 * `Cloud.listClickhouseVersion` lists them.
 *
 * **Billing.** `term` is `monthly` (the default) or `annual`: `annual`
 * commits you to a year of the plan (the API: "Paid for a year"). A
 * change of term applies at once and starts a new term.
 *
 * **What changes in place.** `name`, `metadata`, `publicAccess`, `term` and
 * `timezone` update in place (the API answers a new `timezone` at once; the
 * server takes it up to a couple of minutes later); `type` rescales (the node stops and resizes)
 * and `engineVersion` upgrades, each through its own action, and the deploy
 * waits until the instance is `running` on the new value; `networkIds` and
 * `firewallIds` (at most one firewall: a swap detaches the old one first)
 * attach and detach one at a time. `teamId` and
 * `availabilityZone` replace the instance, which deletes its data: a replace
 * that keeps an explicit `name` deletes the old instance first.
 *
 * **Connecting.** `host`, `publicHost` and the ports (`endpoint.ports`)
 * come from the instance; `user`, `password`, `database`, `connectionUri`
 * (`clickhouse://`, native protocol), `publicConnectionUri`, `httpsUrl` /
 * `publicHttpsUrl` (the HTTP interface, without credentials: send
 * `user`/`password` as basic auth) and `caCertificate` from the credentials
 * endpoint, read once the instance is `running`. Secrets are `Redacted`.
 *
 * Credentials: the deploy never rotates them on its own. Set
 * `rotateCredentials` to a new value to rotate the admin password once; a
 * rotation done in the console or CLI is read on the next deploy, without a
 * replace.
 *
 * @see https://betterstack.com/docs/cloud/databases/clickhouse/
 * **Ownership.** Every object the stack creates carries an `alchemy` entry in its
 * `metadata` (`<stack>/<stage>/<resource id>#<instance>`), added on every write and left out of
 * the attributes and of diffs; your own keys are untouched (it takes one of the 10
 * slots). A deploy that lost track of an object it created (a create that failed or
 * timed out after the API accepted it) finds it by that marker and converges it
 * instead of creating another; `list` (and so `alchemy nuke`) returns only
 * Alchemy-created objects; an object with the same name but no marker of this
 * resource is taken over only with `--adopt`.
 *
 * @see https://betterstack.com/docs/cloud/api/clickhouses/credentials-clickhouse/
 *
 * ### Creating an instance
 * **Example:** A CH1 instance on a private network
 * ```typescript
 * const network = yield* BetterStack.Cloud.Network("private", {
 *   ipPrefix: "10.0.0.0",
 *   ipPrefixLength: 24,
 * });
 * const analytics = yield* BetterStack.Cloud.ClickHouse("analytics", {
 *   type: "CH1",
 *   networkIds: [network.id],
 * });
 * ```
 *
 * **Example:** Public access and a time zone
 * ```typescript
 * yield* BetterStack.Cloud.ClickHouse("events", {
 *   name: "events",
 *   type: "CH2",
 *   publicAccess: true,
 *   timezone: "Europe/Prague",
 *   term: "monthly",
 * });
 * ```
 *
 * ### Connecting
 * **Example:** A `Cloud.Service` reading the URI from its environment
 * ```typescript
 * const analytics = yield* BetterStack.Cloud.ClickHouse("analytics", { type: "CH1" });
 * // In the Service's props: env: { CLICKHOUSE_URL: analytics.connectionUri }
 * // In its program: const url = yield* Config.Redacted("CLICKHOUSE_URL");
 * ```
 *
 * **Example:** The HTTP interface, for `@clickhouse/client`
 * ```typescript
 * const env = {
 *   CLICKHOUSE_URL: analytics.httpsUrl,
 *   CLICKHOUSE_USER: analytics.user,
 *   CLICKHOUSE_PASSWORD: analytics.password,
 * };
 * ```
 *
 * ### Rescaling and upgrading
 * **Example:** Change the plan in place
 * ```typescript
 * // Was "CH1": the deploy rescales and waits until the instance runs on CH2.
 * yield* BetterStack.Cloud.ClickHouse("analytics", { type: "CH2" });
 * ```
 *
 * ### Looking up an existing instance
 * **Example:** Reference an instance by id
 * ```typescript
 * const existing = BetterStack.Cloud.ClickHouse.lookup({ id: "42" });
 * ```
 *
 * **Example:** Reference an instance by name (fails with `AmbiguousLookup` when several share it)
 * ```typescript
 * const byName = BetterStack.Cloud.ClickHouse.lookup({ name: "analytics" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const ClickHouse = Resource<ClickHouse>("BetterStack.Cloud.ClickHouse");

export const ClickHouseProvider = () =>
  engineProvider(ClickHouse, {
    ops: {
      create: Cloud.createClickhouse,
      read: Cloud.getClickhouse,
      update: Cloud.updateClickhouse,
      delete: Cloud.deleteClickhouse,
      list: Cloud.listClickhouse,
    },
    derive: ({ endpoint }) => ({
      host: endpoint?.hostname || undefined,
      publicHost: endpoint?.publicHostname || undefined,
      httpsUrl: httpsUrl(endpoint?.hostname, endpoint?.ports?.https),
      publicHttpsUrl: httpsUrl(endpoint?.publicHostname, endpoint?.ports?.https),
    }),
    actions: {
      type: ({ id, availabilityZone }, type) =>
        Cloud.rescaleClickhouse({ id, availabilityZone, type }),
      engineVersion: ({ id, availabilityZone }, engineVersion) =>
        Cloud.upgradeClickhouse({ id, availabilityZone, engineVersion }),
    },
    networks: {
      add: ({ id, availabilityZone }, networkId) =>
        Cloud.attachClickhouseNetwork({ id, availabilityZone, networkId }),
      remove: ({ id, availabilityZone }, networkId) =>
        Cloud.detachClickhouseNetwork({ id, availabilityZone, networkId }),
    },
    firewalls: {
      add: ({ id, availabilityZone }, firewallId) =>
        Cloud.attachClickhouseFirewall({ id, availabilityZone, firewallId }),
      remove: ({ id, availabilityZone }, firewallId) =>
        Cloud.detachClickhouseFirewall({ id, availabilityZone, firewallId }),
    },
    limits: {
      create: budget("30 minutes", "10 seconds"),
      action: budget("60 minutes", "10 seconds"),
      delete: budget("15 minutes", "10 seconds"),
    },
    lookup: { match: (lookup, instance) => "name" in lookup && instance.name === lookup.name },
    stables: ["id", "teamId", "availabilityZone", "createdAt"],
    credentials: {
      fetch: ({ id, availabilityZone }) => Cloud.credentialsClickhouse({ id, availabilityZone }),
      rotate: ({ id, availabilityZone }) =>
        Cloud.rotateClickhouseCredentials({ id, availabilityZone }),
      keys: [
        "user",
        "password",
        "database",
        "connectionUri",
        "publicConnectionUri",
        "httpsUrl",
        "publicHttpsUrl",
        "caCertificate",
        "rotatingUntil",
      ],
      toAttributes: (credentials: Cloud.CredentialsClickhouseResponse, attrs) => ({
        user: credentials.user,
        password: redacted(credentials.password),
        database: credentials.database,
        connectionUri: redacted(credentials.uri),
        publicConnectionUri: redacted(credentials.publicUri),
        // Built from the instance's endpoint; the credentials' URLs when it has none.
        httpsUrl: attrs.httpsUrl ?? credentials.httpsUrl,
        publicHttpsUrl: attrs.publicHttpsUrl ?? present(credentials.publicHttpsUrl),
        caCertificate: present(credentials.caCertificate),
        rotatingUntil: present(credentials.rotatingUntil),
      }),
    },
  });
