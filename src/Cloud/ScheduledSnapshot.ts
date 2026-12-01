import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link ScheduledSnapshot}. */
export interface ScheduledSnapshotProps
  extends Omit<Cloud.CreateScheduledSnapshotRequest, "availabilityZone">, ZoneProp {}

/** Attributes of {@link ScheduledSnapshot}. */
export interface ScheduledSnapshotAttributes
  extends Omit<Cloud.ScheduledSnapshot, "id">, ZoneAttribute {
  /** The schedule's ID. */
  id: string;
}

/** Props for {@link ScheduledSnapshot.lookup}. */
export interface ScheduledSnapshotLookup {
  /** The schedule's ID. */
  id: string;
  /** Zone, such as `us-west-2a`. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type ScheduledSnapshot = Resource<
  "BetterStack.Cloud.ScheduledSnapshot",
  ScheduledSnapshotProps,
  ScheduledSnapshotAttributes,
  never,
  Providers,
  ScheduledSnapshotLookup
>;

/**
 * A schedule that snapshots a server's disk `hourly`, `daily`, `weekly` or
 * `monthly` (about one interval after the previous snapshot, not at a fixed
 * time). Snapshots are billable and stay after the schedule is deleted;
 * attached volumes are not included (see `Cloud.ScheduledVolumeSnapshot`).
 * `frequency` changes in place; `serverId` replaces the schedule.
 *
 * **Ownership.** The API keeps no `metadata` for it and it has no generated name,
 * so nothing marks it as this stack's: `list` enumerates it under every parent, and a
 * create interrupted before its state was saved is not recognised by the next deploy
 * (which creates it again, or gets the API's conflict when its identity is unique).
 *
 * @see https://betterstack.com/docs/cloud/servers/snapshots/
 *
 * ### Scheduling snapshots
 * **Example:** Daily snapshots of a server
 * ```typescript
 * yield* BetterStack.Cloud.ScheduledSnapshot("nightly", {
 *   serverId: server.id,
 *   frequency: "daily",
 * });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const ScheduledSnapshot = Resource<ScheduledSnapshot>("BetterStack.Cloud.ScheduledSnapshot");

export const ScheduledSnapshotProvider = () =>
  crud(ScheduledSnapshot, {
    ops: {
      create: Cloud.createScheduledSnapshot,
      read: Cloud.getScheduledSnapshot,
      update: Cloud.updateScheduledSnapshot,
      delete: Cloud.deleteScheduledSnapshot,
      list: Cloud.listScheduledSnapshot,
    },
    key: (schedule) => ({ id: schedule.id }),
    toAttributes: (schedule) => ({ ...schedule, id: String(schedule.id) }),
    stables: ["id", "serverId", "availabilityZone", "createdAt"],
  });
