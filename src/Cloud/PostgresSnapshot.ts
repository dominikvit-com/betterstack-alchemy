import { Resource } from "alchemy/Resource";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import { databaseSnapshot } from "../internal/snapshot.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link PostgresSnapshot}. */
export interface PostgresSnapshotProps
  extends Omit<Cloud.CreatePostgresSnapshotRequest, "availabilityZone" | "metadata">, ZoneProp {
  /**
   * Your own tags, as string keys and values. Can't be changed after the
   * snapshot is created: a change replaces the snapshot.
   */
  metadata?: Record<string, string>;
}

/** Attributes of {@link PostgresSnapshot}: the snapshot as the API returns it. */
export interface PostgresSnapshotAttributes
  extends Omit<Cloud.PostgresSnapshot, "id" | "postgresId" | "availabilityZone">, ZoneAttribute {
  /** The snapshot's ID, a UUID. */
  id: string;
  /** The ID of the {@link Postgres} instance the snapshot was taken from. */
  postgresId: string;
}

/**
 * Props for {@link PostgresSnapshot.lookup}: by id, or by name (optionally
 * under one instance). A name lookup needs exactly one match; several fail
 * with `AmbiguousLookup`.
 */
export type PostgresSnapshotLookup =
  | {
      /** The snapshot's ID. */
      id: string;
      /** The instance's ID (not needed to find it: snapshots are addressed by id). */
      postgresId?: string;
      /** Zone, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    }
  | {
      /** The snapshot's name. */
      name: string;
      /** Only snapshots of this instance. */
      postgresId?: string;
      /** Zone, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    };

export type PostgresSnapshot = Resource<
  "BetterStack.Cloud.PostgresSnapshot",
  PostgresSnapshotProps,
  PostgresSnapshotAttributes,
  never,
  Providers,
  PostgresSnapshotLookup
>;

/**
 * An on-demand snapshot of a managed {@link Postgres} instance: "We flush
 * the primary's data to disk first, so the snapshot is consistent." The
 * deploy waits until the snapshot is `available` (a `failed` one fails with
 * `WaitFailed` and is removed again).
 *
 * **Snapshots and schedules.** A {@link PostgresScheduledSnapshot} is a
 * schedule that takes snapshots of the same kind (`snapshotType:
 * "scheduled"`) on its own; this resource is one `manual` snapshot, taken
 * when it is created and kept until it is destroyed. Snapshots a schedule
 * took are never managed or listed by this resource.
 *
 * **Cost.** The snapshot bills by `sizeBytes` ("The size of the disk when the
 * snapshot was taken, in bytes. We bill by this size."); "Database snapshots
 * are billed like server snapshots and share their quotas."
 *
 * **Replace, never update.** The API has no update for it: a new `name`,
 * `metadata` or `postgresId` takes a new snapshot and deletes the old one.
 * The snapshot outlives its instance (deleting the instance keeps it), so it
 * is read and deleted by its own id.
 *
 * **Restore is not modelled.** Restoring is an action, not desired state:
 * `restore_postgres_snapshot` creates a *new* instance from the snapshot
 * (new IDs, hostname and passwords) and `restore_postgres` rolls the origin
 * instance back. Neither fits a prop, and {@link Postgres}'s create takes no
 * snapshot id to pair with, so nothing here restores; call
 * `Cloud.restorePostgresSnapshot` from `betterstack-alchemy/sdk/services`
 * when you need one. Observed live (a `PG1`, 2026-12-01): the new instance
 * answers `restoring` and is `running` about three minutes later with the
 * snapshot's data, databases, users and settings, the source's firewall,
 * but `publicAccess` off and empty `metadata` (so no stack owns it); read
 * its credentials with `Postgres.lookup({ id })`, and delete it yourself.
 *
 * **Ownership.** The `alchemy` marker in `metadata` identifies the snapshots
 * this stack created: an interrupted create is found again by the next
 * deploy, and `list` returns only Alchemy-created snapshots.
 *
 * **Zone.** A child doesn't take its zone from its parent: it uses its own
 * `availabilityZone`, else the credentials' zone. When the parent lives in
 * another zone, pass the parent's along (`availabilityZone:
 * parent.availabilityZone`), or every call for it answers `NotFound`.
 *
 * @see https://betterstack.com/docs/cloud/databases/snapshots/
 * @see https://betterstack.com/docs/cloud/api/postgres-snapshots/get-postgres-snapshot/
 *
 * ### Taking a snapshot
 * **Example:** A snapshot before a risky migration
 * ```typescript
 * const db = yield* BetterStack.Cloud.Postgres("db", { type: "PG1" });
 * const beforeMigration = yield* BetterStack.Cloud.PostgresSnapshot("before-migration", {
 *   postgresId: db.id,
 *   name: "db-before-migration",
 *   metadata: { reason: "migration" },
 * });
 * ```
 *
 * ### Looking up a snapshot
 * **Example:** By name under an instance
 * ```typescript
 * const existing = BetterStack.Cloud.PostgresSnapshot.lookup({
 *   postgresId: "42",
 *   name: "db-before-migration",
 * });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const PostgresSnapshot = Resource<PostgresSnapshot>("BetterStack.Cloud.PostgresSnapshot");

export const PostgresSnapshotProvider = () =>
  databaseSnapshot(PostgresSnapshot, {
    parent: "postgresId",
    ops: {
      create: Cloud.createPostgresSnapshot,
      read: Cloud.getFlatPostgresSnapshot,
      delete: Cloud.deleteFlatPostgresSnapshot,
      list: Cloud.listFlatPostgresSnapshot,
    },
  });
