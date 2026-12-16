import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import { instancesOf } from "../internal/managedDatabase.ts";
import { listWithParent, parentIdOf } from "../internal/ops.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import { unpaged } from "../internal/unpaged.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link PostgresDatabase}. */
export interface PostgresDatabaseProps
  extends Omit<Cloud.CreatePostgresDatabaseRequest, "availabilityZone">, ZoneProp {}

/** Attributes of {@link PostgresDatabase}. */
export interface PostgresDatabaseAttributes
  extends Omit<Cloud.PostgresDatabase, "id" | "postgresId" | "name">, ZoneAttribute {
  /** The database's ID. */
  id: string;
  /** The database name (always known: the API returns the one it was created with). */
  name: string;
  /** The ID of the {@link Postgres} instance it lives in. */
  postgresId: string;
}

/** Props for {@link PostgresDatabase.lookup}: find a database this stack doesn't manage. */
export interface PostgresDatabaseLookup {
  /** The ID of the {@link Postgres} instance. */
  postgresId: string;
  /** The database's ID. */
  id: string;
  /** Zone the instance lives in. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type PostgresDatabase = Resource<
  "BetterStack.Cloud.PostgresDatabase",
  PostgresDatabaseProps,
  PostgresDatabaseAttributes,
  never,
  Providers,
  PostgresDatabaseLookup
>;

/**
 * A database inside a managed {@link Postgres} instance. Free: the instance
 * is what bills.
 *
 * It can't be changed: a new `name` or `postgresId` replaces it (the old
 * database, and its data, is dropped). The API has no read endpoint for one
 * database, so it is read by listing the instance's databases; deleting the
 * instance removes its databases with it.
 *
 * Grant a {@link PostgresUser} access to it through its `privileges`.
 *
 * **Ownership.** The API keeps no `metadata` for it and it has no generated name,
 * so nothing marks it as this stack's: `list` enumerates it under every parent, and a
 * create interrupted before its state was saved is not recognised by the next deploy
 * (which creates it again, or gets the API's conflict when its identity is unique).
 *
 * **Zone.** A child doesn't take its zone from its parent: it uses its own
 * `availabilityZone`, else the credentials' zone. When the parent lives in
 * another zone, pass the parent's along (`availabilityZone:
 * parent.availabilityZone`), or every call for it answers `NotFound`.
 *
 * @see https://betterstack.com/docs/cloud/databases/postgresql/
 *
 * ### Creating a database
 * **Example:** A second database with a user that can write to it
 * ```typescript
 * const pg = yield* BetterStack.Cloud.Postgres("db", { type: "PG1" });
 * const reports = yield* BetterStack.Cloud.PostgresDatabase("reports", {
 *   postgresId: pg.id,
 *   name: "reports",
 * });
 * // Keyed by the database's output, so the user is created after it exists.
 * yield* BetterStack.Cloud.PostgresUser("reporter", {
 *   postgresId: pg.id,
 *   username: "reporter",
 *   privileges: Output.map(reports.name, (database) => ({ [database]: "read_write" })),
 * });
 * ```
 *
 * ### Looking up an existing database
 * **Example:** Reference a database by id
 * ```typescript
 * const existing = BetterStack.Cloud.PostgresDatabase.lookup({ postgresId: "42", id: "7" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const PostgresDatabase = Resource<PostgresDatabase>("BetterStack.Cloud.PostgresDatabase");

const listDatabases = listWithParent(unpaged(Cloud.listPostgresDatabase), ["postgresId"]);

export const PostgresDatabaseProvider = () =>
  crud(PostgresDatabase, {
    ops: {
      create: Cloud.createPostgresDatabase,
      delete: Cloud.deletePostgresDatabase,
      list: listDatabases,
    },
    key: (db) => ({ postgresId: db.postgresId, id: db.id }),
    toAttributes: (db, props) => ({
      ...db,
      id: String(db.id),
      postgresId: parentIdOf("postgresId", db, props),
      name: db.name ?? props?.name,
    }),
    // No get: read = the instance's databases, found by id. A gone instance answers 404: gone.
    readViaList: {
      input: (db) => ({ postgresId: db.postgresId }),
      match: (item, db) => String(item.id) === db.id,
    },
    list: { parents: instancesOf(Cloud.listPostgres, "postgresId") },
    lookup: { key: ({ postgresId, id }) => ({ postgresId, id }) },
    stables: ["id", "postgresId", "availabilityZone", "name", "createdAt"],
  });
