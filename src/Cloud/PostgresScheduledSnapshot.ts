import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import { instancesOf } from "../internal/managedDatabase.ts";
import { listWithParent, withParent } from "../internal/ops.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link PostgresScheduledSnapshot}. */
export interface PostgresScheduledSnapshotProps
  extends Omit<Cloud.CreatePostgresScheduledSnapshotRequest, "availabilityZone">, ZoneProp {}

/** Attributes of {@link PostgresScheduledSnapshot}. */
export interface PostgresScheduledSnapshotAttributes
  extends Omit<Cloud.PostgresScheduledSnapshot, "id" | "postgresId">, ZoneAttribute {
  /** The schedule's ID. */
  id: string;
  /** The ID of the {@link Postgres} instance it snapshots. */
  postgresId: string;
}

/** Props for {@link PostgresScheduledSnapshot.lookup}: find a schedule this stack doesn't manage. */
export interface PostgresScheduledSnapshotLookup {
  /** The ID of the {@link Postgres} instance. */
  postgresId: string;
  /** The schedule's ID. */
  id: string;
  /** Zone the instance lives in. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type PostgresScheduledSnapshot = Resource<
  "BetterStack.Cloud.PostgresScheduledSnapshot",
  PostgresScheduledSnapshotProps,
  PostgresScheduledSnapshotAttributes,
  never,
  Providers,
  PostgresScheduledSnapshotLookup
>;

/**
 * A schedule that snapshots a managed {@link Postgres} instance at a regular
 * interval. Free to define: the snapshots are what is stored.
 *
 * `frequency` (`hourly`, `daily`, `weekly` or `monthly`, a calendar month)
 * changes in place; a new `postgresId` replaces the schedule. Deleting the
 * instance removes its schedules with it. Snapshots themselves are stored
 * (and billed) by Better Stack; see the database snapshots docs for
 * retention and restore.
 *
 * **Ownership.** The API keeps no `metadata` for it and it has no generated name,
 * so nothing marks it as this stack's: `list` enumerates it under every parent, and a
 * create interrupted before its state was saved is not recognised by the next deploy
 * (which creates it again, or gets the API's conflict when its identity is unique).
 *
 * **What it leaves behind.** The snapshots it takes are not resources of
 * this stack: deleting the schedule (or the instance) keeps them, and they
 * stay billed ("Snapshots outlive their database"). Remove them in
 * Databases → Snapshots or with the SDK's `listFlatPostgresSnapshot` /
 * `deleteFlatPostgresSnapshot`.
 *
 * **Zone.** A child doesn't take its zone from its parent: it uses its own
 * `availabilityZone`, else the credentials' zone. When the parent lives in
 * another zone, pass the parent's along (`availabilityZone:
 * parent.availabilityZone`), or every call for it answers `NotFound`.
 *
 * @see https://betterstack.com/docs/cloud/databases/snapshots/
 *
 * ### Scheduling snapshots
 * **Example:** Daily snapshots of an instance
 * ```typescript
 * const db = yield* BetterStack.Cloud.Postgres("db", { type: "PG1" });
 * yield* BetterStack.Cloud.PostgresScheduledSnapshot("daily", {
 *   postgresId: db.id,
 *   frequency: "daily",
 * });
 * ```
 *
 * ### Looking up an existing schedule
 * **Example:** Reference a schedule by id
 * ```typescript
 * const existing = BetterStack.Cloud.PostgresScheduledSnapshot.lookup({ postgresId: "42", id: "7" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const PostgresScheduledSnapshot = Resource<PostgresScheduledSnapshot>(
  "BetterStack.Cloud.PostgresScheduledSnapshot",
);

export const PostgresScheduledSnapshotProvider = () =>
  crud(PostgresScheduledSnapshot, {
    ops: {
      create: Cloud.createPostgresScheduledSnapshot,
      // The responses may not carry the instance id: stamp it from the request.
      read: withParent(Cloud.getPostgresScheduledSnapshot, ["postgresId"]),
      update: Cloud.updatePostgresScheduledSnapshot,
      delete: Cloud.deletePostgresScheduledSnapshot,
      list: listWithParent(Cloud.listPostgresScheduledSnapshot, ["postgresId"]),
    },
    key: (schedule) => ({ postgresId: schedule.postgresId, id: schedule.id }),
    toAttributes: (schedule, props) => ({
      ...schedule,
      id: String(schedule.id),
      postgresId: schedule.postgresId ?? props?.postgresId,
    }),
    list: { parents: instancesOf(Cloud.listPostgres, "postgresId") },
    lookup: { key: ({ postgresId, id }) => ({ postgresId, id }) },
    stables: ["id", "postgresId", "availabilityZone", "createdAt"],
  });
