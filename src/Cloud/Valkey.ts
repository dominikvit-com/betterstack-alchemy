import { Resource } from "alchemy/Resource";
import type * as Redacted from "effect/Redacted";
import { present, redacted, type RotateCredentialsProp } from "../internal/connection.ts";
import { managedDatabase } from "../internal/managedDatabase.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link Valkey}. */
export interface ValkeyProps
  extends
    Omit<
      Cloud.CreateValkeyRequest,
      | "teamId"
      | "availabilityZone"
      | "name"
      | "type"
      | "engineVersion"
      | "networkIds"
      | "firewallIds"
      | "term"
    >,
    TeamProp,
    ZoneProp,
    RotateCredentialsProp {
  /**
   * The instance's name, up to 255 characters, unique among the team's live
   * Valkey instances. Defaults to a unique name generated from the stack,
   * stage and logical id. Changes in place.
   */
  name?: string;
  /**
   * The plan, which sets the memory, such as `VK1`. List the plans with the
   * SDK's `listValkeyType` (or `betterstack valkey-type list`). Changes in
   * place: a rescale, waited on until the instance is `running` again on
   * the new plan.
   */
  type: string;
  /**
   * The Valkey version, such as `8.1`. Defaults to the latest version. List
   * them with the SDK's `listValkeyVersion`; `availableEngineVersions` on the
   * attributes says which ones this instance can move to now. Changes in
   * place: an upgrade, waited on until the instance is `running` on the new
   * version.
   */
  engineVersion?: string;
  /**
   * The IDs of your {@link Network}s attached to the instance; they must
   * belong to its team. Changes in place (attach and detach actions).
   * Removing the prop keeps what is attached; `[]` detaches all.
   */
  networkIds?: ReadonlyArray<string>;
  /**
   * The ID of the {@link Firewall} attached to the instance, at most one.
   * Changes in place (the old one is detached before the new one is
   * attached). Removing the prop keeps what is attached; `[]` detaches it.
   */
  firewallIds?: ReadonlyArray<string>;
  /**
   * The billing term: `monthly` (the default) or `annual`. `annual` commits
   * you to paying for a whole year. A change applies at once and starts a
   * new term.
   */
  term?: Cloud.CreateValkeyRequestTerm;
}

/**
 * Attributes of {@link Valkey}: the instance as the API returns it, plus the
 * connection details: host and ports from its `endpoint`, the AUTH token and
 * URIs from `GET /v1/valkey/{id}/credentials`.
 */
export interface ValkeyAttributes extends Omit<Cloud.Valkey, "id">, ZoneAttribute {
  /** The instance's ID. */
  id: string;
  /**
   * The hostname to connect to from your private networks
   * (`endpoint.hostname`), without TLS. It follows the current primary.
   */
  host: string | undefined;
  /** The port without TLS on your private networks, `6379` (`endpoint.port`). */
  port: number | undefined;
  /**
   * The hostname of the public TLS endpoint (`endpoint.publicHostname`),
   * `undefined` while `publicAccess` is off.
   */
  publicHost: string | undefined;
  /** The public TLS port, `6380` (`endpoint.tlsPort`), `undefined` while `publicAccess` is off. */
  tlsPort: number | undefined;
  /** The username, always `default` (credentials `user`). */
  user: string | undefined;
  /** The AUTH token, Valkey's password (credentials `auth_token`). */
  authToken: Redacted.Redacted<string> | undefined;
  /**
   * `valkey://` URI for your private networks, without TLS, with the token in
   * it (credentials `uri`).
   */
  connectionUri: Redacted.Redacted<string> | undefined;
  /**
   * `valkeys://` URI for the public TLS endpoint, with the token in it;
   * `undefined` while `publicAccess` is off (credentials `tls_uri`).
   */
  tlsConnectionUri: Redacted.Redacted<string> | undefined;
  /** The CA certificate (PEM) for the public TLS endpoint, `undefined` while `publicAccess` is off. */
  caCertificate: string | undefined;
  /** After a rotation: until when the previous token still works; `undefined` otherwise. */
  rotatingUntil: string | undefined;
}

/** Props for {@link Valkey.lookup}: find an instance this stack doesn't manage. */
export type ValkeyLookup =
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

export type Valkey = Resource<
  "BetterStack.Cloud.Valkey",
  ValkeyProps,
  ValkeyAttributes,
  never,
  Providers,
  ValkeyLookup
>;

/**
 * A managed Valkey (Redis-compatible) instance on Better Stack Cloud, with
 * one primary and up to two replicas. It bills from creation (monthly by
 * default; `term: "annual"` commits a year).
 *
 * The deploy blocks until the instance is `running`; a `failed` or
 * `degraded` instance fails it with `WaitFailed`, and one still provisioning
 * after 30 minutes with `WaitTimeout` (one that ends `destroyed` reads as
 * gone, so its wait times out too). A `running` instance can still be
 * adding a replica or opening its public TLS endpoint.
 *
 * **What outlives a destroy, and keeps billing.** Snapshots outlive their
 * database: removing the instance keeps every snapshot, the ones its
 * {@link ValkeyScheduledSnapshot} took included, and they stay billed ("Database snapshots
 * are billed like server snapshots"). This stack doesn't track the scheduled
 * ones (they carry no marker), so `alchemy destroy` and `nuke` leave them:
 * remove them in Databases → Snapshots, or with the SDK's
 * `listFlatValkeySnapshot` / `deleteFlatValkeySnapshot`. A {@link ValkeySnapshot}
 * of this stack is deleted with the stack.
 *
 * What changes in place: `name`, `term`, `metadata`, `evictionPolicy`,
 * `persistence`, `publicAccess`, `replicaCount`; `type` (a rescale) and
 * `engineVersion` (an upgrade), each waited on until `running` again;
 * `networkIds` and `firewallIds` (attach/detach). What replaces it: `teamId`
 * and `availabilityZone`. A replacement that keeps an explicit `name`
 * deletes the old instance first (names are unique among live instances).
 * Removing `evictionPolicy`, `persistence`, `publicAccess` or `replicaCount`
 * from the config keeps the current value.
 *
 * Networking: plain connections on `host:port` from the {@link Network}s in
 * `networkIds`; with `publicAccess: true` also TLS on `publicHost:tlsPort`. A
 * {@link Firewall} in `firewallIds` filters what reaches it.
 *
 * Connection details: `host`, `port`, `publicHost` and `tlsPort` come from
 * the instance's `endpoint`; `user`, `authToken`, `connectionUri`
 * (`valkey://`, private, no TLS), `tlsConnectionUri` (`valkeys://`, public)
 * and `caCertificate` from the credentials endpoint, read once the instance
 * is `running`. Secrets are `Redacted`.
 *
 * Credentials: the deploy never rotates them on its own. Set
 * `rotateCredentials` to a new value to rotate the AUTH token once; a
 * rotation done in the console or CLI is read on the next deploy, without a
 * replace. The new token is accepted a short time after the deploy (the
 * instance refused it for a few seconds after a rotation); `rotatingUntil`
 * says until when the previous one still works.
 *
 * After delete the API keeps answering the instance with `status:
 * "destroyed"` for a while; that reads as gone. Its snapshot schedules go
 * with it.
 *
 * @see https://betterstack.com/docs/cloud/databases/valkey/
 * **Ownership.** Every object the stack creates carries an `alchemy` entry in its
 * `metadata` (`<stack>/<stage>/<resource id>#<instance>`), added on every write and left out of
 * the attributes and of diffs; your own keys are untouched (it takes one of the 10
 * slots). A deploy that lost track of an object it created (a create that failed or
 * timed out after the API accepted it) finds it by that marker and converges it
 * instead of creating another; `list` (and so `alchemy nuke`) returns only
 * Alchemy-created objects; an object with the same name but no marker of this
 * resource is taken over only with `--adopt`.
 *
 * @see https://betterstack.com/docs/cloud/api/valkeys/credentials-valkey/
 *
 * ### Creating an instance
 * **Example:** A cache on a private network
 * ```typescript
 * const network = yield* BetterStack.Cloud.Network("private", {
 *   ipPrefix: "10.0.0.0",
 *   ipPrefixLength: 24,
 * });
 * const cache = yield* BetterStack.Cloud.Valkey("cache", {
 *   type: "VK1",
 *   persistence: "none",
 *   evictionPolicy: "allkeys-lru",
 *   networkIds: [network.id],
 * });
 * ```
 *
 * ### Connecting
 * **Example:** A `Cloud.Service` reading the URI from its environment
 * ```typescript
 * const cache = yield* BetterStack.Cloud.Valkey("cache", { type: "VK1" });
 * // In the Service's props: env: { REDIS_URL: cache.connectionUri }
 * // In its program: const url = yield* Config.Redacted("REDIS_URL");
 * ```
 *
 * **Example:** The parts, for a Redis-compatible client
 * ```typescript
 * const env = {
 *   VALKEY_HOST: cache.host,
 *   VALKEY_PORT: cache.port,
 *   VALKEY_USERNAME: cache.user,
 *   VALKEY_PASSWORD: cache.authToken,
 * };
 * ```
 *
 * ### Looking up an existing instance
 * **Example:** Reference an instance by id
 * ```typescript
 * const existing = BetterStack.Cloud.Valkey.lookup({ id: "42" });
 * ```
 *
 * **Example:** Reference an instance by name (fails with `AmbiguousLookup` when several share it)
 * ```typescript
 * const byName = BetterStack.Cloud.Valkey.lookup({ name: "sessions" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const Valkey = Resource<Valkey>("BetterStack.Cloud.Valkey");

export const ValkeyProvider = () =>
  managedDatabase(Valkey, {
    ops: {
      create: Cloud.createValkey,
      read: Cloud.getValkey,
      update: Cloud.updateValkey,
      delete: Cloud.deleteValkey,
      list: Cloud.listValkey,
      rescale: Cloud.rescaleValkey,
      upgrade: Cloud.upgradeValkey,
      addNetwork: Cloud.attachValkeyNetwork,
      removeNetwork: Cloud.detachValkeyNetwork,
      addFirewall: Cloud.attachValkeyFirewall,
      removeFirewall: Cloud.detachValkeyFirewall,
    },
    connection: (valkey: Cloud.Valkey) => ({
      host: valkey.endpoint?.hostname,
      port: valkey.endpoint?.port,
      publicHost: valkey.endpoint?.publicHostname ?? undefined,
      tlsPort: valkey.endpoint?.tlsPort ?? undefined,
    }),
    lookup: { match: (lookup, instance) => "name" in lookup && instance.name === lookup.name },
    credentials: {
      fetch: ({ id, availabilityZone }) => Cloud.credentialsValkey({ id, availabilityZone }),
      rotate: ({ id, availabilityZone }) => Cloud.rotateValkeyCredentials({ id, availabilityZone }),
      keys: [
        "user",
        "authToken",
        "connectionUri",
        "tlsConnectionUri",
        "caCertificate",
        "rotatingUntil",
      ],
      toAttributes: (credentials: Cloud.CredentialsValkeyResponse) => ({
        user: credentials.user,
        authToken: redacted(credentials.authToken),
        connectionUri: redacted(credentials.uri),
        tlsConnectionUri: redacted(credentials.tlsUri),
        caCertificate: present(credentials.caCertificate),
        rotatingUntil: present(credentials.rotatingUntil),
      }),
    },
  });
