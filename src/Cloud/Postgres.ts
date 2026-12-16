import { Resource } from "alchemy/Resource";
import type * as Redacted from "effect/Redacted";
import { present, redacted, type RotateCredentialsProp } from "../internal/connection.ts";
import { managedDatabase } from "../internal/managedDatabase.ts";
import type { MigrationsAttributes, MigrationsProps } from "../internal/migrations.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link Postgres}. */
export interface PostgresProps
  extends
    Omit<
      Cloud.CreatePostgresRequest,
      | "teamId"
      | "availabilityZone"
      | "name"
      | "type"
      | "engineVersion"
      | "database"
      | "networkIds"
      | "firewallIds"
      | "term"
    >,
    TeamProp,
    ZoneProp,
    RotateCredentialsProp,
    MigrationsProps {
  /**
   * The instance's name, at most 255 characters, unique among the team's
   * PostgreSQL instances that aren't destroyed or failed. Defaults to a
   * unique name generated from the stack, stage and logical id. Changes in
   * place.
   */
  name?: string;
  /**
   * The PostgreSQL type, which sets the instance's size (CPU, memory,
   * storage), such as `PG1`. List the types with the SDK's
   * `listPostgresType` (or `betterstack postgres-type list`). Changes in
   * place: a rescale, waited on until the instance is `running` again on
   * the new type.
   */
  type: string;
  /**
   * The PostgreSQL major version, such as `17`. Defaults to the newest
   * version offered. List them with the SDK's `listPostgresVersion` (or
   * `betterstack postgres-version list`); `availableEngineVersions` on the
   * attributes says which ones this instance can move to. Changes in place:
   * a major-version upgrade, waited on until the instance is `running` on the
   * new version. An upgrade can't be undone: a lower version is refused by
   * the API.
   */
  engineVersion?: string;
  /**
   * The name of the first database, created with the instance. Defaults to
   * `defaultdb`. The API never returns it (it is kept from the config), and
   * it can't change: changing it replaces the whole instance, data included.
   * Add more databases with {@link PostgresDatabase}.
   */
  database?: string;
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
   * The billing term: `monthly` (the default) or `annual`. `annual` commits
   * you to paying for a whole year. A change applies at once and starts a
   * new term.
   */
  term?: Cloud.CreatePostgresRequestTerm;
}

/**
 * Attributes of {@link Postgres}: the instance as the API returns it, plus
 * the connection details: host and ports from its `endpoint`, the `admin`
 * user's credentials and URIs from `GET /v1/postgres/{id}/credentials`.
 */
export interface PostgresAttributes
  extends Omit<Cloud.Postgres, "id">, ZoneAttribute, MigrationsAttributes {
  /** The instance's ID. */
  id: string;
  /**
   * The hostname to connect to from your private networks
   * (`endpoint.hostname`). It follows the current primary.
   */
  host: string | undefined;
  /** The port for direct connections, `5432` (`endpoint.port`). */
  port: number | undefined;
  /** The port for connections through PgBouncer, `6432` (`endpoint.pooledPort`). */
  pooledPort: number | undefined;
  /**
   * The hostname to connect to from the internet (`endpoint.publicHostname`),
   * `undefined` while `publicAccess` is off. Connections use TLS.
   */
  publicHost: string | undefined;
  /**
   * The database the URIs connect to (credentials `database`): `defaultdb`
   * when the instance has it, else its first database by name.
   */
  database: string | undefined;
  /** The instance's `admin` user (credentials `user`). */
  user: string | undefined;
  /** The `admin` user's password (credentials `password`). */
  password: Redacted.Redacted<string> | undefined;
  /**
   * `postgresql://` URI for direct connections from your private networks,
   * with the password and `sslmode=verify-full` (credentials `uri`).
   */
  connectionUri: Redacted.Redacted<string> | undefined;
  /**
   * The same through PgBouncer (`pooledPort`, transaction pooling) from your
   * private networks (credentials `pooled_uri`). Prefer it for many short
   * connections (serverless, per-request clients).
   */
  pooledConnectionUri: Redacted.Redacted<string> | undefined;
  /** Direct connections from the internet, `undefined` while `publicAccess` is off (credentials `public_uri`). */
  publicConnectionUri: Redacted.Redacted<string> | undefined;
  /** Through PgBouncer from the internet, `undefined` while `publicAccess` is off (credentials `public_pooled_uri`). */
  publicPooledConnectionUri: Redacted.Redacted<string> | undefined;
  /** Better Stack's CA certificate (PEM) that signed the server's certificate, for `verify-full`. */
  caCertificate: string | undefined;
}

/** Props for {@link Postgres.lookup}: find an instance this stack doesn't manage. */
export type PostgresLookup =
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

export type Postgres = Resource<
  "BetterStack.Cloud.Postgres",
  PostgresProps,
  PostgresAttributes,
  never,
  Providers,
  PostgresLookup
>;

/**
 * A managed PostgreSQL instance on Better Stack Cloud, with PgBouncer for
 * connection pooling and up to two read replicas. It bills from creation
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
 * {@link PostgresScheduledSnapshot} took included, and they stay billed ("Database snapshots
 * are billed like server snapshots"). This stack doesn't track the scheduled
 * ones (they carry no marker), so `alchemy destroy` and `nuke` leave them:
 * remove them in Databases → Snapshots, or with the SDK's
 * `listFlatPostgresSnapshot` / `deleteFlatPostgresSnapshot`. A {@link PostgresSnapshot}
 * of this stack is deleted with the stack.
 *
 * What changes in place: `name`, `term`, `metadata`, `publicAccess` and
 * the PostgreSQL settings (`statementTimeout`,
 * `idleInTransactionSessionTimeout`, `logMinDurationStatement`,
 * `workMemMb`); `replicaCount`, waited on until exactly that many replicas
 * run; `type` (a rescale) and `engineVersion` (a major upgrade,
 * one way), each waited on until `running` again; `networkIds` and
 * `firewallIds` (attach/detach). What replaces it: `database`, `teamId`,
 * `availabilityZone`. A replacement that keeps an explicit `name` deletes the
 * old instance first (names are unique among live instances).
 *
 * Replicas: the instance stays `running` while a replica is added, and the
 * replica shows up in `members` (`role: "replica"`) minutes later, going
 * `provisioning`, `syncing`, `running` (about five minutes for a `PG1`,
 * observed live); a create or a `replicaCount` change waits for that, a
 * removal until the member is gone. Replicas have no endpoint of their own:
 * `host` and `publicHost` always reach the primary, and a replica is
 * reached on its member's `privateIps` from a {@link Network} in
 * `networkIds` (replication is asynchronous).
 *
 * Networking: the instance is reachable on `host` from the {@link Network}s
 * in `networkIds`; with `publicAccess: true` also on `publicHost` over TLS. A
 * {@link Firewall} in `firewallIds` filters what reaches it.
 *
 * Connection details: `host`, `port`, `pooledPort` and `publicHost` come
 * from the instance's `endpoint`; `user`, `password`, `database`, the
 * connection URIs and `caCertificate` from the credentials endpoint, read
 * once the instance is `running`. Secrets are `Redacted`.
 *
 * Credentials: the deploy never rotates them on its own. Set
 * `rotateCredentials` to a new value to rotate the `admin` password once
 * (open connections keep working, new ones need the new password); a
 * rotation done in the console or CLI is read on the next deploy, without a
 * replace.
 *
 * After delete the API keeps answering the instance with `status:
 * "destroyed"` for a while; that reads as gone. Its databases, users and
 * snapshot schedules go with it.
 *
 * @see https://alchemy.run/sql/effect-sql/migrations/
 * @see https://betterstack.com/docs/cloud/databases/postgresql/
 * **Ownership.** Every object the stack creates carries an `alchemy` entry in its
 * `metadata` (`<stack>/<stage>/<resource id>#<instance>`), added on every write and left out of
 * the attributes and of diffs; your own keys are untouched (it takes one of the 10
 * slots). A deploy that lost track of an object it created (a create that failed or
 * timed out after the API accepted it) finds it by that marker and converges it
 * instead of creating another; `list` (and so `alchemy nuke`) returns only
 * Alchemy-created objects; an object with the same name but no marker of this
 * resource is taken over only with `--adopt`.
 *
 * @see https://betterstack.com/docs/cloud/api/postgreses/credentials-postgres/
 *
 * ### Creating an instance
 * **Example:** The smallest instance, on a private network
 * ```typescript
 * const network = yield* BetterStack.Cloud.Network("private", {
 *   ipPrefix: "10.0.0.0",
 *   ipPrefixLength: 24,
 * });
 * const db = yield* BetterStack.Cloud.Postgres("db", {
 *   type: "PG1",
 *   database: "app",
 *   networkIds: [network.id],
 * });
 * ```
 *
 * **Example:** Tuned, with a replica and public TLS access
 * ```typescript
 * yield* BetterStack.Cloud.Postgres("analytics", {
 *   type: "PG2",
 *   engineVersion: "17",
 *   replicaCount: 1,
 *   publicAccess: true,
 *   statementTimeout: 30_000,
 *   metadata: { team: "data" },
 * });
 * ```
 *
 * ### Connecting
 * Which URI: `connectionUri` connects directly (port `5432`) from the
 * instance's private networks — use it for migrations, long-lived pools and
 * session features (`LISTEN`, prepared statements across transactions).
 * `pooledConnectionUri` goes through PgBouncer (port `6432`) — use it for
 * many short connections. The `public*` variants are the same over the
 * internet, only with `publicAccess: true` (TLS, `sslmode=verify-full`
 * against `caCertificate`). All URIs carry the password and are `Redacted`.
 *
 * **Example:** A `Cloud.Service` reading the URI from its environment
 * ```typescript
 * const db = yield* BetterStack.Cloud.Postgres("db", { type: "PG1", networkIds: [network.id] });
 * // In the Service's props: env: { DATABASE_URL: db.pooledConnectionUri }
 * // In its program: const url = yield* Config.Redacted("DATABASE_URL");
 * ```
 *
 * **Example:** The parts, for a client configured field by field
 * ```typescript
 * const env = {
 *   PGHOST: db.host,
 *   PGPORT: db.port,
 *   PGDATABASE: db.database,
 *   PGUSER: db.user,
 *   PGPASSWORD: db.password,
 *   PGSSLMODE: "verify-full",
 * };
 * ```
 *
 * ### Rotating the password
 * **Example:** Rotate once by changing the value
 * ```typescript
 * yield* BetterStack.Cloud.Postgres("db", { type: "PG1", rotateCredentials: "2026-12" });
 * ```
 *
 * ### Rescaling and upgrading
 * **Example:** Change the type and the major version in place
 * ```typescript
 * yield* BetterStack.Cloud.Postgres("db", { type: "PG2", engineVersion: "18", database: "app" });
 * ```
 *
 * ### Migrations
 * `migrations` applies SQL migrations on every deploy, after the instance
 * is `running` and its credentials are read, through Alchemy's shared engine
 * (`@alchemy.run/sql/Migrations`; install it and `pg` — optional peer
 * dependencies). The deploying machine connects over the PUBLIC endpoint
 * (`publicConnectionUri`) as the admin user, TLS verified against
 * `caCertificate`, so the instance needs `publicAccess: true` and a
 * {@link Firewall} rule admitting that machine on TCP 5432; nothing is
 * opened for you. Without them the deploy fails with the typed
 * `MigrationsUnreachable` (`reason: "no-public-endpoint"` or
 * `"connection-failed"`) saying what to set. A deploy connects only when a
 * file is pending (compared with `migrationsHashes`), so once the directory is
 * applied you can turn `publicAccess` off (or drop the firewall rule) and
 * keep deploying other changes; turn it on again for the next migration.
 *
 * Each file runs once, in name order, its statements and its row in the
 * `__alchemy_migrations` table in one transaction; `migrationsHashes`
 * records them, so an unchanged directory is a no-op and a new file is an
 * in-place update (never a replace). History is forward-only: editing or
 * deleting an applied file fails the deploy with
 * `RewrittenMigrationHistoryError`, and a new file that sorts before an
 * applied one with `NonLinearMigrationHistoryError` — add a new migration
 * instead. A failed migration rolls back and leaves the earlier ones
 * applied; fix it and deploy again. Directories written by drizzle-kit or
 * Prisma work as they are, and `migrations` also takes a `Drizzle.Schema`.
 *
 * **Example:** Migrations from this machine, the app on the private network
 * ```typescript
 * const firewall = yield* BetterStack.Cloud.Firewall("db-access", {});
 * yield* BetterStack.Cloud.FirewallRule("deployer", {
 *   firewallId: firewall.id,
 *   direction: "inbound",
 *   protocol: "tcp",
 *   portFrom: 5432,
 *   ipAddresses: ["203.0.113.7/32"], // the deploying machine
 * });
 * const db = yield* BetterStack.Cloud.Postgres("db", {
 *   type: "PG1",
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
 * const existing = BetterStack.Cloud.Postgres.lookup({ id: "42" });
 * ```
 *
 * **Example:** Reference an instance by name (fails with `AmbiguousLookup` when several share it)
 * ```typescript
 * const byName = BetterStack.Cloud.Postgres.lookup({ name: "app-db" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const Postgres = Resource<Postgres>("BetterStack.Cloud.Postgres");

export const PostgresProvider = () =>
  managedDatabase(Postgres, {
    ops: {
      create: Cloud.createPostgres,
      read: Cloud.getPostgres,
      update: Cloud.updatePostgres,
      delete: Cloud.deletePostgres,
      list: Cloud.listPostgres,
      rescale: Cloud.rescalePostgres,
      upgrade: Cloud.upgradePostgres,
      addNetwork: Cloud.attachPostgresNetwork,
      removeNetwork: Cloud.detachPostgresNetwork,
      addFirewall: Cloud.attachPostgresFirewall,
      removeFirewall: Cloud.detachPostgresFirewall,
    },
    connection: (postgres: Cloud.Postgres, props: PostgresProps | undefined) => {
      const databases = postgres.databases ?? [];
      return {
        host: postgres.endpoint?.hostname,
        port: postgres.endpoint?.port,
        pooledPort: postgres.endpoint?.pooledPort,
        publicHost: postgres.endpoint?.publicHostname ?? undefined,
        database: props?.database ?? (databases.includes("defaultdb") ? "defaultdb" : databases[0]),
        user: postgres.users?.find((user) => user.defaultUser)?.username,
      };
    },
    lookup: { match: (lookup, instance) => "name" in lookup && instance.name === lookup.name },
    migrations: { dialect: "postgres" },
    replicas: true,
    credentials: {
      fetch: ({ id, availabilityZone }) => Cloud.credentialsPostgres({ id, availabilityZone }),
      rotate: ({ id, availabilityZone }) =>
        Cloud.rotatePostgresCredentials({ id, availabilityZone }),
      keys: POSTGRES_CREDENTIAL_KEYS,
      toAttributes: postgresCredentials,
    },
  });

/** The attributes {@link postgresCredentials} sets (shared with {@link PostgresUser}). */
export const POSTGRES_CREDENTIAL_KEYS = [
  "user",
  "password",
  "database",
  "connectionUri",
  "pooledConnectionUri",
  "publicConnectionUri",
  "publicPooledConnectionUri",
  "caCertificate",
] as const;

/** A Postgres credentials document (an instance's or a user's) as attributes. */
export const postgresCredentials = (credentials: Cloud.CredentialsPostgresResponse) => ({
  user: credentials.user,
  password: redacted(credentials.password),
  database: credentials.database,
  connectionUri: redacted(credentials.uri),
  pooledConnectionUri: redacted(credentials.pooledUri),
  publicConnectionUri: redacted(credentials.publicUri),
  publicPooledConnectionUri: redacted(credentials.publicPooledUri),
  caCertificate: present(credentials.caCertificate),
});
