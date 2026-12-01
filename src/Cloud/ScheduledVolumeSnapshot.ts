import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link ScheduledVolumeSnapshot}. */
export interface ScheduledVolumeSnapshotProps
  extends Omit<Cloud.CreateScheduledVolumeSnapshotRequest, "availabilityZone">, ZoneProp {}

/** Attributes of {@link ScheduledVolumeSnapshot}. */
export interface ScheduledVolumeSnapshotAttributes
  extends Omit<Cloud.ScheduledVolumeSnapshot, "id">, ZoneAttribute {
  /** The schedule's ID. */
  id: string;
}

/** Props for {@link ScheduledVolumeSnapshot.lookup}. */
export interface ScheduledVolumeSnapshotLookup {
  /** The schedule's ID. */
  id: string;
  /** Zone, such as `us-west-2a`. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type ScheduledVolumeSnapshot = Resource<
  "BetterStack.Cloud.ScheduledVolumeSnapshot",
  ScheduledVolumeSnapshotProps,
  ScheduledVolumeSnapshotAttributes,
  never,
  Providers,
  ScheduledVolumeSnapshotLookup
>;

/**
 * A schedule that snapshots a volume `hourly`, `daily`, `weekly` or
 * `monthly`. Volume snapshots are stored off the volume's machine, billed by
 * the volume's allocated size, and stay after the schedule is deleted.
 * `frequency` changes in place; `volumeId` replaces the schedule.
 *
 * **Ownership.** The API keeps no `metadata` for it and it has no generated name,
 * so nothing marks it as this stack's: `list` enumerates it under every parent, and a
 * create interrupted before its state was saved is not recognised by the next deploy
 * (which creates it again, or gets the API's conflict when its identity is unique).
 *
 * @see https://betterstack.com/docs/cloud/volumes/snapshots/
 *
 * ### Scheduling volume snapshots
 * **Example:** Weekly snapshots of a volume
 * ```typescript
 * yield* BetterStack.Cloud.ScheduledVolumeSnapshot("weekly", {
 *   volumeId: volume.id,
 *   frequency: "weekly",
 * });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const ScheduledVolumeSnapshot = Resource<ScheduledVolumeSnapshot>(
  "BetterStack.Cloud.ScheduledVolumeSnapshot",
);

export const ScheduledVolumeSnapshotProvider = () =>
  crud(ScheduledVolumeSnapshot, {
    ops: {
      create: Cloud.createScheduledVolumeSnapshot,
      read: Cloud.getScheduledVolumeSnapshot,
      update: Cloud.updateScheduledVolumeSnapshot,
      delete: Cloud.deleteScheduledVolumeSnapshot,
      list: Cloud.listScheduledVolumeSnapshot,
    },
    key: (schedule) => ({ id: schedule.id }),
    toAttributes: (schedule) => ({ ...schedule, id: String(schedule.id) }),
    stables: ["id", "volumeId", "availabilityZone", "createdAt"],
  });
