import { Resource } from "alchemy/Resource";
import type * as Redacted from "effect/Redacted";
import { present, redacted, type RotateCredentialsProp } from "../internal/connection.ts";
import { managedDatabase } from "../internal/managedDatabase.ts";
import type { MigrationsAttributes, MigrationsProps } from "../internal/migrations.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link MySQL}. */
export interface MySQLProps
  extends
    Omit<
      Cloud.CreateMysqlRequest,
      | "teamId"
      | "availabilityZone"
      | "name"
      | "type"
      | "engineVersion"
      | "networkIds"
      | "firewallIds"
      | "term"
      | "sqlMode"
    >,
    TeamProp,
    ZoneProp,
    RotateCredentialsProp,
    MigrationsProps {
  /**
   * The instance's name, at most 255 characters, unique among the team's
   * MySQL instances that aren't destroyed or failed. Defaults to a unique
   * name generated from the stack, stage and logical id. Changes in place.
   */
  name?: string;
  /**
   * The instance's type, which sets its size, such as `MY1`. List the types
   * with the SDK's `listMysqlType` (or `betterstack mysql-type list`).
   * Changes in place: a rescale, waited on until the instance is `running`
   * again on the new type.
   */
  type: string;
  /**
   * The MySQL version, as major and minor, such as `8.4`. Defaults to the
   * latest version. List them with the SDK's `listMysqlVersion` (or
   * `betterstack mysql-version list`); `availableEngineVersions` on the
   * attributes says which ones this instance can move to. Changes in place:
   * an upgrade, waited on until the instance is `running` on the new
   * version. An upgrade can't be undone: a lower version is refused by the
   * API.
   */
  engineVersion?: string;
  /**
   * The IDs of your {@link Network}s attached to every member; they must
   * belong to the instance's team. Changes in place (attach and detach
   * actions). Removing the prop keeps what is attached; `[]` detaches all.
   */
  networkIds?: ReadonlyArray<string>;
  /**
   * The ID of the {@link Firewall} attached to every member, at most one.
   * Changes in place (the old one is detached before the new one is
   * attached). Removing the prop keeps what is attached; `[]` detaches it.
   */
  firewallIds?: ReadonlyArray<string>;
  /**
   * The SQL modes, separated by commas, such as
   * `STRICT_TRANS_TABLES,NO_ZERO_DATE`. Removing the prop resets MySQL's
   * default modes.
   */
  sqlMode?: string;
  /**
   * The billing term: `monthly` (the default) or `annual`. `annual` commits
   * you to paying for a whole year. A change applies at once and starts a
   * new term.
   */
  term?: Cloud.CreateMysqlRequestTerm;
}

/**
 * Attributes of {@link MySQL}: the instance as the API returns it, plus the
 * connection details: host and port from its `endpoint`, the `admin` user's
 * credentials and URIs from `GET /v1/mysql/{id}/credentials`.
 */
export interface MySQLAttributes
  extends Omit<Cloud.MySQL, "id">, ZoneAttribute, MigrationsAttributes {
  /** The instance's ID. */
  id: string;
  /**
   * The hostname to connect to from your private networks
   * (`endpoint.hostname`). It follows the current primary.
   */
  host: string | undefined;
  /** The port to connect to, `3306` (`endpoint.port`). */
  port: number | undefined;
  /**
   * The hostname to connect to from the internet (`endpoint.publicHostname`),
   * `undefined` while `publicAccess` is off. Clients must use TLS.
   */
  publicHost: string | undefined;
  /** The admin user, `admin` (credentials `user`). */
  user: string | undefined;
  /** The admin user's password (credentials `password`). */
  password: Redacted.Redacted<string> | undefined;
  /** The default database's name (credentials `database`). */
  database: string | undefined;
  /**
   * `mysql://` URI for clients on your private networks, with the password
   * and `ssl-mode=REQUIRED` (credentials `uri`).
   */
  connectionUri: Redacted.Redacted<string> | undefined;
  /** The same for clients on the internet, `undefined` while `publicAccess` is off (credentials `public_uri`). */
  publicConnectionUri: Redacted.Redacted<string> | undefined;
  /** The CA certificate (PEM) that signs the instance's TLS certificate. */
  caCertificate: string | undefined;
  /** After a rotation: when the previous password stops working (24 hours later); `undefined` otherwise. */
  rotatingUntil: string | undefined;
}

/** Props for {@link MySQL.lookup}: find an instance this stack doesn't manage. */
export type MySQLLookup =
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

export type MySQL = Resource<
  "BetterStack.Cloud.MySQL",
  MySQLProps,
  MySQLAttributes,
  never,
  Providers,
  MySQLLookup
>;

/**
 * A managed MySQL instance on Better Stack Cloud, with a primary and up to
 * two read replicas that copy it asynchronously. It bills from creation
 * (monthly by default; `term: "annual"` commits a year).
 *
 * The deploy blocks until the instance is `running` (minutes); a `failed`
 * or `degraded` instance fails it with `WaitFailed`, and one still
 * provisioning after 30 minutes with `WaitTimeout` (the work carries on, and
 * the next deploy picks it up). An instance that ends `destroyed` reads as
 * gone, so the wait runs into `WaitTimeout` too.
 *
 * **What outlives a destroy, and keeps billing.** Snapshots outlive their
 * database: removing the instance keeps every snapshot, the ones its
 * {@link MySQLScheduledSnapshot} took included, and they stay billed ("Database snapshots
 * are billed like server snapshots"). This stack doesn't track the scheduled
 * ones (they carry no marker), so `alchemy destroy` and `nuke` leave them:
 * remove them in Databases → Snapshots, or with the SDK's
 * `listFlatMysqlSnapshot` / `deleteFlatMysqlSnapshot`. A {@link MySQLSnapshot}
 * of this stack is deleted with the stack.
 *
 * What changes in place: `name`, `term`, `metadata`, `publicAccess` and
 * the MySQL settings (`defaultTimeZone`,
 * `maxAllowedPacket`, `sqlMode`, `sqlRequirePrimaryKey`); `replicaCount`,
 * waited on until exactly that many replicas run (`members`); `type` (a rescale)
 * and `engineVersion` (an upgrade, one way), each waited on until `running`
 * again; `networkIds` and `firewallIds` (attach/detach). What replaces it:
 * `teamId` and `availabilityZone`. A replacement that keeps an explicit
 * `name` deletes the old instance first (names are unique among live
 * instances).
 *
 * Networking: the instance is reachable on `host` from the {@link Network}s
 * in `networkIds`; with `publicAccess: true` also on `publicHost`, over TLS.
 * A {@link Firewall} in `firewallIds` filters what reaches it.
 *
 * Connection details: `host`, `port` and `publicHost` come from the
 * instance's `endpoint`; `user`, `password`, `database`, `connectionUri`,
 * `publicConnectionUri` and `caCertificate` from the credentials endpoint,
 * read once the instance is `running`. Secrets are `Redacted`.
 *
 * Credentials: the deploy never rotates them on its own. Set
 * `rotateCredentials` to a new value to rotate the admin password once (the
 * previous one keeps working for 24 hours, `rotatingUntil`); a rotation done
 * in the console or CLI is read on the next deploy, without a replace. A
 * new password is accepted about ten seconds after the rotation. Known API
 * fault (observed live, 2026-12-01, three of three instances): an
 * instance's FIRST rotation hands out a password that works for a few
 * seconds and then never again, while the credentials endpoint keeps
 * serving it and the previous password keeps working; every later rotation
 * (six of six) worked. If a first rotation leaves you locked out, rotate
 * once more (a new `rotateCredentials` value).
 *
 * After delete the API keeps answering the instance with `status:
 * "destroyed"` for a while; that reads as gone. Its snapshot schedules go
 * with it.
 *
 * @see https://alchemy.run/sql/effect-sql/migrations/
 * @see https://betterstack.com/docs/cloud/databases/mysql/
 * **Ownership.** Every object the stack creates carries an `alchemy` entry in its
 * `metadata` (`<stack>/<stage>/<resource id>#<instance>`), added on every write and left out of
 * the attributes and of diffs; your own keys are untouched (it takes one of the 10
 * slots). A deploy that lost track of an object it created (a create that failed or
 * timed out after the API accepted it) finds it by that marker and converges it
 * instead of creating another; `list` (and so `alchemy nuke`) returns only
 * Alchemy-created objects; an object with the same name but no marker of this
 * resource is taken over only with `--adopt`.
 *
 * @see https://betterstack.com/docs/cloud/api/mysqls/credentials-mysql/
 *
 * ### Creating an instance
 * **Example:** The smallest instance, on a private network
 * ```typescript
 * const network = yield* BetterStack.Cloud.Network("private", {
 *   ipPrefix: "10.0.0.0",
 *   ipPrefixLength: 24,
 * });
 * const db = yield* BetterStack.Cloud.MySQL("db", {
 *   type: "MY1",
 *   networkIds: [network.id],
 * });
 * ```
 *
 * **Example:** Tuned, with a replica
 * ```typescript
 * yield* BetterStack.Cloud.MySQL("orders", {
 *   type: "MY2",
 *   replicaCount: 1,
 *   defaultTimeZone: "UTC",
 *   sqlRequirePrimaryKey: true,
 * });
 * ```
 *
 * ### Connecting
 * `connectionUri` reaches the primary from the instance's private networks;
 * `publicConnectionUri` over the internet, only with `publicAccess: true`.
 * Both require TLS and carry the password (`Redacted`).
 *
 * **Example:** A `Cloud.Service` reading the URI from its environment
 * ```typescript
 * const db = yield* BetterStack.Cloud.MySQL("db", { type: "MY1" });
 * // In the Service's props: env: { DATABASE_URL: db.connectionUri }
 * // In its program: const url = yield* Config.Redacted("DATABASE_URL");
 * ```
 *
 * **Example:** The parts, for a client configured field by field
 * ```typescript
 * const env = {
 *   MYSQL_HOST: db.host,
 *   MYSQL_PORT: db.port,
 *   MYSQL_USER: db.user,
 *   MYSQL_PASSWORD: db.password,
 *   MYSQL_DATABASE: db.database,
 * };
 * ```
 *
 * ### Migrations
 * `migrations` applies SQL migrations on every deploy, after the instance
 * is `running` and its credentials are read, through Alchemy's shared engine
 * (`@alchemy.run/sql/Migrations`; install it and `mysql2` — optional peer
 * dependencies). The deploying machine connects over the PUBLIC endpoint
 * (`publicConnectionUri`) as the admin user, TLS verified against
 * `caCertificate`, so the instance needs `publicAccess: true` and a
 * {@link Firewall} rule admitting that machine on TCP 3306; nothing is
 * opened for you. Without them the deploy fails with the typed
 * `MigrationsUnreachable` (`reason: "no-public-endpoint"` or
 * `"connection-failed"`) saying what to set. A deploy connects only when a
 * file is pending (compared with `migrationsHashes`), so once the directory is
 * applied you can turn `publicAccess` off (or drop the firewall rule) and
 * keep deploying other changes; turn it on again for the next migration.
 *
 * Each file runs once, in name order, its statements and its row in the
 * `__alchemy_migrations` table in one transaction (MySQL commits DDL implicitly, so a failing file can leave its earlier statements applied); `migrationsHashes`
 * records them, so an unchanged directory is a no-op and a new file is an
 * in-place update (never a replace). History is forward-only: editing or
 * deleting an applied file fails the deploy with
 * `RewrittenMigrationHistoryError`, and a new file that sorts before an
 * applied one with `NonLinearMigrationHistoryError` — add a new migration
 * instead. A failed file is not recorded (its bookkeeping row rolls back)
 * and the earlier files stay applied; but DDL it had already run stays too,
 * because MySQL commits DDL implicitly. Keep one DDL statement per file (or
 * make it idempotent), fix it and deploy again. Directories written by drizzle-kit or
 * Prisma work as they are, and `migrations` also takes a `Drizzle.Schema`.
 *
 * **Example:** Migrations from this machine, the app on the private network
 * ```typescript
 * const firewall = yield* BetterStack.Cloud.Firewall("db-access", {});
 * yield* BetterStack.Cloud.FirewallRule("deployer", {
 *   firewallId: firewall.id,
 *   direction: "inbound",
 *   protocol: "tcp",
 *   portFrom: 3306,
 *   ipAddresses: ["203.0.113.7/32"], // the deploying machine
 * });
 * const db = yield* BetterStack.Cloud.MySQL("db", {
 *   type: "MY1",
 *   publicAccess: true,
 *   firewallIds: [firewall.id],
 *   networkIds: [network.id],
 *   migrations: "./migrations",
 * });
 * // A Cloud.Service on the same network: env: { DATABASE_URL: db.connectionUri }
 * ```
 *
 * Without public access, run the migrations where the database is
 * reachable instead: leave `migrations` out and apply them at startup of a
 * `Cloud.Service` on the instance's network (with `@alchemy.run/sql`'s
 * `withPgExecutor`/`withMySqlExecutor` and `runMigrations` over
 * `connectionUri`), or from CI with network access.
 *
 * ### Looking up an existing instance
 * **Example:** Reference an instance by id
 * ```typescript
 * const existing = BetterStack.Cloud.MySQL.lookup({ id: "42" });
 * ```
 *
 * **Example:** Reference an instance by name (fails with `AmbiguousLookup` when several share it)
 * ```typescript
 * const byName = BetterStack.Cloud.MySQL.lookup({ name: "app-db" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const MySQL = Resource<MySQL>("BetterStack.Cloud.MySQL");

export const MySQLProvider = () =>
  managedDatabase(MySQL, {
    ops: {
      create: Cloud.createMysql,
      read: Cloud.getMysql,
      update: Cloud.updateMysql,
      delete: Cloud.deleteMysql,
      list: Cloud.listMysql,
      rescale: Cloud.rescaleMysql,
      upgrade: Cloud.upgradeMysql,
      addNetwork: Cloud.attachMysqlNetwork,
      removeNetwork: Cloud.detachMysqlNetwork,
      addFirewall: Cloud.attachMysqlFirewall,
      removeFirewall: Cloud.detachMysqlFirewall,
    },
    connection: (mysql: Cloud.MySQL) => ({
      host: mysql.endpoint?.hostname,
      port: mysql.endpoint?.port,
      publicHost: mysql.endpoint?.publicHostname ?? undefined,
    }),
    nullOnRemove: ["sqlMode"],
    lookup: { match: (lookup, instance) => "name" in lookup && instance.name === lookup.name },
    migrations: { dialect: "mysql" },
    replicas: true,
    credentials: {
      fetch: ({ id, availabilityZone }) => Cloud.credentialsMysql({ id, availabilityZone }),
      rotate: ({ id, availabilityZone }) => Cloud.rotateMysqlCredentials({ id, availabilityZone }),
      keys: [
        "user",
        "password",
        "database",
        "connectionUri",
        "publicConnectionUri",
        "caCertificate",
        "rotatingUntil",
      ],
      toAttributes: (credentials: Cloud.CredentialsMysqlResponse) => ({
        user: credentials.user,
        password: redacted(credentials.password),
        database: credentials.database,
        connectionUri: redacted(credentials.uri),
        publicConnectionUri: redacted(credentials.publicUri),
        caCertificate: present(credentials.caCertificate),
        rotatingUntil: present(credentials.rotatingUntil),
      }),
    },
  });
