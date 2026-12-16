import { Resource } from "alchemy/Resource";
import type * as Redacted from "effect/Redacted";
import { type RotateCredentialsProp, withCredentials } from "../internal/connection.ts";
import { crud } from "../internal/crud.ts";
import { instancesOf } from "../internal/managedDatabase.ts";
import { listWithParent, parentIdOf } from "../internal/ops.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import { unpaged } from "../internal/unpaged.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";
import { POSTGRES_CREDENTIAL_KEYS, postgresCredentials } from "./Postgres.ts";

/** Props of {@link PostgresUser}. */
export interface PostgresUserProps
  extends
    Omit<Cloud.CreatePostgresUserRequest, "availabilityZone" | "privileges">,
    ZoneProp,
    RotateCredentialsProp {
  /**
   * The user's access to each database, mapping a database name to `read`,
   * `read_write`, `all` or `none`, such as `{ app: "read_write" }`. A
   * database left out gets no access; each key must be a database of the
   * instance. Changes in place (the whole map is replaced). Removing the
   * prop keeps the current access; `{}` removes all of it.
   */
  privileges?: Record<string, "read" | "read_write" | "all" | "none" | (string & {})>;
}

/**
 * Attributes of {@link PostgresUser}: the user as the instance lists it, plus
 * its credentials from `GET /v1/postgres/{postgres_id}/users/{id}/credentials`.
 */
export interface PostgresUserAttributes
  extends Omit<Cloud.PostgresUser, "id" | "postgresId">, ZoneAttribute {
  /** The user's ID. */
  id: string;
  /** The ID of the {@link Postgres} instance it belongs to. */
  postgresId: string;
  /** The user name, as the credentials give it (the same as `username`). */
  user: string | undefined;
  /** The user's password (credentials `password`). */
  password: Redacted.Redacted<string> | undefined;
  /** The database the URIs connect to: `defaultdb` when the instance has it, else its first database. */
  database: string | undefined;
  /** `postgresql://` URI as this user, direct, from your private networks (`sslmode=verify-full`). */
  connectionUri: Redacted.Redacted<string> | undefined;
  /** The same through PgBouncer. */
  pooledConnectionUri: Redacted.Redacted<string> | undefined;
  /** Direct, from the internet; `undefined` while the instance's `publicAccess` is off. */
  publicConnectionUri: Redacted.Redacted<string> | undefined;
  /** Through PgBouncer, from the internet; `undefined` while `publicAccess` is off. */
  publicPooledConnectionUri: Redacted.Redacted<string> | undefined;
  /** The CA certificate (PEM) that signed the server's certificate. */
  caCertificate: string | undefined;
}

/** Props for {@link PostgresUser.lookup}: find a user this stack doesn't manage. */
export interface PostgresUserLookup {
  /** The ID of the {@link Postgres} instance. */
  postgresId: string;
  /** The user's ID. */
  id: string;
  /** Zone the instance lives in. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type PostgresUser = Resource<
  "BetterStack.Cloud.PostgresUser",
  PostgresUserProps,
  PostgresUserAttributes,
  never,
  Providers,
  PostgresUserLookup
>;

/**
 * A SQL user of a managed {@link Postgres} instance, with its access level
 * on each database. Free: the instance is what bills.
 *
 * `privileges` changes in place; a new `username` or `postgresId` replaces
 * the user. The API has no read endpoint for one user, so it is read by
 * listing the instance's users; deleting the instance removes its users
 * with it. The instance's default `admin` user is managed by Better Stack
 * and is not a resource here.
 *
 * Connecting: the attributes carry the user's own `password` and URIs
 * (direct, pooled, and their public variants, as on {@link Postgres}), read
 * from the user's credentials endpoint. A URI connects to `database` (the
 * API's choice: `defaultdb`, else the first database); for another
 * database, use the parts (`user`, `password` with the instance's `host`).
 * Secrets are `Redacted`.
 *
 * Credentials: the deploy never resets the password on its own. Set
 * `rotateCredentials` to a new value to reset it once; a reset done in the
 * console or CLI is read on the next deploy, without a replace.
 *
 * **Zone.** A child doesn't take its zone from its parent: it uses its own
 * `availabilityZone`, else the credentials' zone. When the parent lives in
 * another zone, pass the parent's along (`availabilityZone:
 * parent.availabilityZone`), or every call for it answers `NotFound`.
 *
 * @see https://betterstack.com/docs/cloud/databases/postgresql/
 * **Ownership.** The API keeps no `metadata` for it and it has no generated name,
 * so nothing marks it as this stack's: `list` enumerates it under every parent, and a
 * create interrupted before its state was saved is not recognised by the next deploy
 * (which creates it again, or gets the API's conflict when its identity is unique).
 *
 * @see https://betterstack.com/docs/cloud/api/postgres-users/credentials-postgres-user/
 *
 * ### Creating a user
 * **Example:** A read-only user for reporting
 * ```typescript
 * const pg = yield* BetterStack.Cloud.Postgres("db", { type: "PG1", database: "app" });
 * const reader = yield* BetterStack.Cloud.PostgresUser("reader", {
 *   postgresId: pg.id,
 *   username: "reader",
 *   privileges: { app: "read" },
 * });
 * // A Service's env: { DATABASE_URL: reader.pooledConnectionUri }
 * const env = {
 *   PGHOST: pg.host,
 *   PGPORT: pg.port,
 *   PGUSER: reader.username,
 *   PGPASSWORD: reader.password,
 *   PGDATABASE: "app",
 * };
 * ```
 *
 * ### Looking up an existing user
 * **Example:** Reference a user by id
 * ```typescript
 * const existing = BetterStack.Cloud.PostgresUser.lookup({ postgresId: "42", id: "7" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const PostgresUser = Resource<PostgresUser>("BetterStack.Cloud.PostgresUser");

const listUsers = listWithParent(unpaged(Cloud.listPostgresUser), ["postgresId"]);

export const PostgresUserProvider = () =>
  withCredentials(PostgresUser, postgresUserProvider(), {
    fetch: ({ postgresId, id, availabilityZone }) =>
      Cloud.credentialsPostgresUser({ postgresId, id, availabilityZone }),
    rotate: ({ postgresId, id, availabilityZone }) =>
      Cloud.resetPostgresUserPassword({ postgresId, id, availabilityZone }),
    keys: POSTGRES_CREDENTIAL_KEYS,
    toAttributes: postgresCredentials,
  });

/** The user itself, without its credentials. */
const postgresUserProvider = () =>
  crud(PostgresUser, {
    ops: {
      create: Cloud.createPostgresUser,
      update: Cloud.updatePostgresUser,
      delete: Cloud.deletePostgresUser,
      list: listUsers,
    },
    key: (user) => ({ postgresId: user.postgresId, id: user.id }),
    toAttributes: (user, props) => ({
      ...user,
      id: String(user.id),
      postgresId: parentIdOf("postgresId", user, props),
    }),
    // No get: read = the instance's users, found by id. A gone instance answers 404: gone.
    readViaList: {
      input: (user) => ({ postgresId: user.postgresId }),
      match: (item, user) => String(item.id) === user.id,
    },
    list: { parents: instancesOf(Cloud.listPostgres, "postgresId") },
    lookup: { key: ({ postgresId, id }) => ({ postgresId, id }) },
    stables: ["id", "postgresId", "availabilityZone", "username", "createdAt"],
  });
