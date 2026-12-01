import { Resource } from "alchemy/Resource";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import { databaseSnapshot } from "../internal/snapshot.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link ValkeySnapshot}. */
export interface ValkeySnapshotProps
  extends Omit<Cloud.CreateValkeySnapshotRequest, "availabilityZone" | "metadata">, ZoneProp {
  /**
   * Your own tags, as string keys and values. Can't be changed after the
   * snapshot is created: a change replaces the snapshot.
   */
  metadata?: Record<string, string>;
}

/** Attributes of {@link ValkeySnapshot}: the snapshot as the API returns it. */
export interface ValkeySnapshotAttributes
  extends Omit<Cloud.ValkeySnapshot, "id" | "valkeyId" | "availabilityZone">, ZoneAttribute {
  /** The snapshot's ID, a UUID. */
  id: string;
  /** The ID of the {@link Valkey} instance the snapshot was taken from. */
  valkeyId: string;
}

/**
 * Props for {@link ValkeySnapshot.lookup}: by id, or by name (optionally
 * under one instance). A name lookup needs exactly one match; several fail
 * with `AmbiguousLookup`.
 */
export type ValkeySnapshotLookup =
  | {
      /** The snapshot's ID. */
      id: string;
      /** The instance's ID (not needed to find it: snapshots are addressed by id). */
      valkeyId?: string;
      /** Zone, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    }
  | {
      /** The snapshot's name. */
      name: string;
      /** Only snapshots of this instance. */
      valkeyId?: string;
      /** Zone, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    };

export type ValkeySnapshot = Resource<
  "BetterStack.Cloud.ValkeySnapshot",
  ValkeySnapshotProps,
  ValkeySnapshotAttributes,
  never,
  Providers,
  ValkeySnapshotLookup
>;

/**
 * An on-demand snapshot of a managed {@link Valkey} instance, taken from
 * its current primary ("Valkey saves its data to disk first"). The deploy
 * waits until the snapshot is `available` (a `failed` one fails with
 * `WaitFailed` and is removed again).
 *
 * **Snapshots and schedules.** A {@link ValkeyScheduledSnapshot} is a
 * schedule that takes snapshots of the same kind (`snapshotType:
 * "scheduled"`) on its own; this resource is one `manual` snapshot, taken
 * when it is created and kept until it is destroyed. Snapshots a schedule
 * took are never managed or listed by this resource.
 *
 * **Cost.** The snapshot bills by `sizeBytes` ("The size of the instance's
 * disk when the snapshot was taken, in bytes. We bill by this size."); "Database
 * snapshots are billed like server snapshots and share their quotas."
 *
 * **Replace, never update.** The API has no update for it: a new `name`,
 * `metadata` or `valkeyId` takes a new snapshot and deletes the old one.
 * The snapshot outlives its instance (deleting the instance keeps it), so it
 * is read and deleted by its own id.
 *
 * **Restore is not modelled.** Restoring is an action, not desired state:
 * `restore_valkey_snapshot` creates a *new* instance from the snapshot
 * (new IDs, hostname and passwords) and `restore_valkey` rolls the origin
 * instance back. Neither fits a prop, and {@link Valkey}'s create takes no
 * snapshot id to pair with, so nothing here restores; call
 * `Cloud.restoreValkeySnapshot` from `betterstack-alchemy/sdk/services`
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
 * @see https://betterstack.com/docs/cloud/api/valkey-snapshots/get-valkey-snapshot/
 *
 * ### Taking a snapshot
 * **Example:** A snapshot before a risky migration
 * ```typescript
 * const db = yield* BetterStack.Cloud.Valkey("db", { type: "VK1" });
 * const beforeMigration = yield* BetterStack.Cloud.ValkeySnapshot("before-migration", {
 *   valkeyId: db.id,
 *   name: "cache-before-migration",
 *   metadata: { reason: "migration" },
 * });
 * ```
 *
 * ### Looking up a snapshot
 * **Example:** By name under an instance
 * ```typescript
 * const existing = BetterStack.Cloud.ValkeySnapshot.lookup({
 *   valkeyId: "42",
 *   name: "cache-before-migration",
 * });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const ValkeySnapshot = Resource<ValkeySnapshot>("BetterStack.Cloud.ValkeySnapshot");

export const ValkeySnapshotProvider = () =>
  databaseSnapshot(ValkeySnapshot, {
    parent: "valkeyId",
    // "already being snapshotted" (`valkey_busy`): another snapshot of the instance is running.
    busy: ["ValkeyBusy"],
    ops: {
      create: Cloud.createValkeySnapshot,
      read: Cloud.getFlatValkeySnapshot,
      delete: Cloud.deleteFlatValkeySnapshot,
      list: Cloud.listFlatValkeySnapshot,
    },
  });
