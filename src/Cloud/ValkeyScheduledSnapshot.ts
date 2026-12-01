import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import { instancesOf } from "../internal/managedDatabase.ts";
import { listWithParent, withParent } from "../internal/ops.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link ValkeyScheduledSnapshot}. */
export interface ValkeyScheduledSnapshotProps
  extends Omit<Cloud.CreateValkeyScheduledSnapshotRequest, "availabilityZone">, ZoneProp {}

/** Attributes of {@link ValkeyScheduledSnapshot}. */
export interface ValkeyScheduledSnapshotAttributes
  extends Omit<Cloud.ValkeyScheduledSnapshot, "id" | "valkeyId">, ZoneAttribute {
  /** The schedule's ID. */
  id: string;
  /** The ID of the {@link Valkey} instance it snapshots. */
  valkeyId: string;
}

/** Props for {@link ValkeyScheduledSnapshot.lookup}: find a schedule this stack doesn't manage. */
export interface ValkeyScheduledSnapshotLookup {
  /** The ID of the {@link Valkey} instance. */
  valkeyId: string;
  /** The schedule's ID. */
  id: string;
  /** Zone the instance lives in. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type ValkeyScheduledSnapshot = Resource<
  "BetterStack.Cloud.ValkeyScheduledSnapshot",
  ValkeyScheduledSnapshotProps,
  ValkeyScheduledSnapshotAttributes,
  never,
  Providers,
  ValkeyScheduledSnapshotLookup
>;

/**
 * A schedule that snapshots a managed {@link Valkey} instance at a regular
 * interval, always from the instance's current primary. Free to define: the
 * snapshots are what is stored.
 *
 * `frequency` (`hourly`, `daily`, `weekly` or `monthly`, a calendar month)
 * changes in place; a new `valkeyId` replaces the schedule. Deleting the
 * instance removes its schedules with it. Snapshots themselves are stored
 * (and billed) by Better Stack; see the database snapshots docs for
 * retention and restore.
 *
 * **Ownership.** The API keeps no `metadata` for it and it has no generated name,
 * so nothing marks it as this stack's: `list` enumerates it under every parent, and a
 * create interrupted before its state was saved is not recognised by the next deploy
 * (which creates it again, or gets the API's conflict when its identity is unique).
 *
 * **When it runs.** The first snapshot comes a few minutes after the
 * schedule is created, not one `frequency` later; later ones follow
 * `frequency`.
 *
 * **What it leaves behind.** The snapshots it takes are not resources of
 * this stack: deleting the schedule (or the instance) keeps them, and they
 * stay billed ("Snapshots outlive their database"). Remove them in
 * Databases → Snapshots or with the SDK's `listFlatValkeySnapshot` /
 * `deleteFlatValkeySnapshot`.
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
 * const db = yield* BetterStack.Cloud.Valkey("db", { type: "VK1" });
 * yield* BetterStack.Cloud.ValkeyScheduledSnapshot("daily", {
 *   valkeyId: db.id,
 *   frequency: "daily",
 * });
 * ```
 *
 * ### Looking up an existing schedule
 * **Example:** Reference a schedule by id
 * ```typescript
 * const existing = BetterStack.Cloud.ValkeyScheduledSnapshot.lookup({ valkeyId: "42", id: "7" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const ValkeyScheduledSnapshot = Resource<ValkeyScheduledSnapshot>(
  "BetterStack.Cloud.ValkeyScheduledSnapshot",
);

export const ValkeyScheduledSnapshotProvider = () =>
  crud(ValkeyScheduledSnapshot, {
    ops: {
      create: Cloud.createValkeyScheduledSnapshot,
      // The responses may not carry the instance id: stamp it from the request.
      read: withParent(Cloud.getValkeyScheduledSnapshot, ["valkeyId"]),
      update: Cloud.updateValkeyScheduledSnapshot,
      delete: Cloud.deleteValkeyScheduledSnapshot,
      list: listWithParent(Cloud.listValkeyScheduledSnapshot, ["valkeyId"]),
    },
    key: (schedule) => ({ valkeyId: schedule.valkeyId, id: schedule.id }),
    toAttributes: (schedule, props) => ({
      ...schedule,
      id: String(schedule.id),
      valkeyId: schedule.valkeyId ?? props?.valkeyId,
    }),
    list: { parents: instancesOf(Cloud.listValkey, "valkeyId") },
    lookup: { key: ({ valkeyId, id }) => ({ valkeyId, id }) },
    stables: ["id", "valkeyId", "availabilityZone", "createdAt"],
  });
