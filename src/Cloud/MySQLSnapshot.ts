import { Resource } from "alchemy/Resource";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import { databaseSnapshot } from "../internal/snapshot.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link MySQLSnapshot}. */
export interface MySQLSnapshotProps
  extends Omit<Cloud.CreateMysqlSnapshotRequest, "availabilityZone" | "metadata">, ZoneProp {
  /**
   * Your own tags, as string keys and values. Can't be changed after the
   * snapshot is created: a change replaces the snapshot.
   */
  metadata?: Record<string, string>;
}

/** Attributes of {@link MySQLSnapshot}: the snapshot as the API returns it. */
export interface MySQLSnapshotAttributes
  extends Omit<Cloud.MysqlSnapshot, "id" | "mysqlId" | "availabilityZone">, ZoneAttribute {
  /** The snapshot's ID, a UUID. */
  id: string;
  /** The ID of the {@link MySQL} instance the snapshot was taken from. */
  mysqlId: string;
}

/**
 * Props for {@link MySQLSnapshot.lookup}: by id, or by name (optionally
 * under one instance). A name lookup needs exactly one match; several fail
 * with `AmbiguousLookup`.
 */
export type MySQLSnapshotLookup =
  | {
      /** The snapshot's ID. */
      id: string;
      /** The instance's ID (not needed to find it: snapshots are addressed by id). */
      mysqlId?: string;
      /** Zone, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    }
  | {
      /** The snapshot's name. */
      name: string;
      /** Only snapshots of this instance. */
      mysqlId?: string;
      /** Zone, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    };

export type MySQLSnapshot = Resource<
  "BetterStack.Cloud.MySQLSnapshot",
  MySQLSnapshotProps,
  MySQLSnapshotAttributes,
  never,
  Providers,
  MySQLSnapshotLookup
>;

/**
 * An on-demand snapshot of a managed {@link MySQL} instance: "We flush
 * MySQL's data to disk first, so the snapshot is consistent." The deploy
 * waits until the snapshot is `available` (a `failed` one fails with
 * `WaitFailed` and is removed again).
 *
 * **Snapshots and schedules.** A {@link MySQLScheduledSnapshot} is a
 * schedule that takes snapshots of the same kind (`snapshotType:
 * "scheduled"`) on its own; this resource is one `manual` snapshot, taken
 * when it is created and kept until it is destroyed. Snapshots a schedule
 * took are never managed or listed by this resource.
 *
 * **Cost.** The snapshot bills by `sizeBytes` ("The size of the instance's
 * disk when the snapshot was taken, in bytes. We bill this size."); "Database
 * snapshots are billed like server snapshots and share their quotas."
 *
 * **Replace, never update.** The API has no update for it: a new `name`,
 * `metadata` or `mysqlId` takes a new snapshot and deletes the old one.
 * The snapshot outlives its instance (deleting the instance keeps it), so it
 * is read and deleted by its own id.
 *
 * **Restore is not modelled.** Restoring is an action, not desired state:
 * `restore_mysql_snapshot` creates a *new* instance from the snapshot
 * (new IDs, hostname and passwords) and `restore_mysql` rolls the origin
 * instance back. Neither fits a prop, and {@link MySQL}'s create takes no
 * snapshot id to pair with, so nothing here restores; call
 * `Cloud.restoreMysqlSnapshot` from `betterstack-alchemy/sdk/services`
 * when you need one.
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
 * @see https://betterstack.com/docs/cloud/api/mysql-snapshots/get-mysql-snapshot/
 *
 * ### Taking a snapshot
 * **Example:** A snapshot before a risky migration
 * ```typescript
 * const db = yield* BetterStack.Cloud.MySQL("db", { type: "MY1" });
 * const beforeMigration = yield* BetterStack.Cloud.MySQLSnapshot("before-migration", {
 *   mysqlId: db.id,
 *   name: "orders-before-migration",
 *   metadata: { reason: "migration" },
 * });
 * ```
 *
 * ### Looking up a snapshot
 * **Example:** By name under an instance
 * ```typescript
 * const existing = BetterStack.Cloud.MySQLSnapshot.lookup({
 *   mysqlId: "42",
 *   name: "orders-before-migration",
 * });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const MySQLSnapshot = Resource<MySQLSnapshot>("BetterStack.Cloud.MySQLSnapshot");

export const MySQLSnapshotProvider = () =>
  databaseSnapshot(MySQLSnapshot, {
    parent: "mysqlId",
    ops: {
      create: Cloud.createMysqlSnapshot,
      read: Cloud.getFlatMysqlSnapshot,
      delete: Cloud.deleteFlatMysqlSnapshot,
      list: Cloud.listFlatMysqlSnapshot,
    },
  });
