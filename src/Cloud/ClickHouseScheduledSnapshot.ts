import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import { parentsOf } from "../internal/managedService.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link ClickHouseScheduledSnapshot}. */
export interface ClickHouseScheduledSnapshotProps
  extends Omit<Cloud.CreateClickhouseScheduledSnapshotRequest, "availabilityZone">, ZoneProp {}

/** Attributes of {@link ClickHouseScheduledSnapshot}: the schedule as the API returns it. */
export interface ClickHouseScheduledSnapshotAttributes
  extends Omit<Cloud.ClickhouseScheduledSnapshot, "id" | "clickhouseId">, ZoneAttribute {
  /** The schedule's ID. */
  id: string;
  /** The ID of the ClickHouse instance the schedule belongs to. */
  clickhouseId: string;
}

/** Props for {@link ClickHouseScheduledSnapshot.lookup}. */
export interface ClickHouseScheduledSnapshotLookup {
  /** The ID of the ClickHouse instance. */
  clickhouseId: string;
  /** The schedule's ID. */
  id: string;
  /** Zone the instance lives in. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type ClickHouseScheduledSnapshot = Resource<
  "BetterStack.Cloud.ClickHouseScheduledSnapshot",
  ClickHouseScheduledSnapshotProps,
  ClickHouseScheduledSnapshotAttributes,
  never,
  Providers,
  ClickHouseScheduledSnapshotLookup
>;

/**
 * A schedule that creates snapshots of a {@link ClickHouse} instance at a
 * regular interval: `hourly`, `daily`, `weekly` or `monthly`. A ClickHouse
 * instance runs on one node without replicas, so its latest snapshot is what
 * you get back when its data is lost. Snapshots outlive the instance; the
 * schedule doesn't (it is gone with its instance).
 *
 * `frequency` changes in place; `clickhouseId` and `availabilityZone`
 * replace the schedule.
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
 * Databases → Snapshots or with the SDK's `listClickhouseSnapshot` /
 * `deleteClickhouseSnapshot`.
 *
 * **Zone.** A child doesn't take its zone from its parent: it uses its own
 * `availabilityZone`, else the credentials' zone. When the parent lives in
 * another zone, pass the parent's along (`availabilityZone:
 * parent.availabilityZone`), or every call for it answers `NotFound`.
 *
 * @see https://betterstack.com/docs/cloud/databases/snapshots/
 *
 * ### Scheduling snapshots
 * **Example:** A daily snapshot
 * ```typescript
 * const analytics = yield* BetterStack.Cloud.ClickHouse("analytics", { type: "CH1" });
 * yield* BetterStack.Cloud.ClickHouseScheduledSnapshot("daily", {
 *   clickhouseId: analytics.id,
 *   frequency: "daily",
 * });
 * ```
 *
 * ### Looking up an existing schedule
 * **Example:** Reference a schedule by instance and id
 * ```typescript
 * const existing = BetterStack.Cloud.ClickHouseScheduledSnapshot.lookup({
 *   clickhouseId: "42",
 *   id: "7",
 * });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const ClickHouseScheduledSnapshot = Resource<ClickHouseScheduledSnapshot>(
  "BetterStack.Cloud.ClickHouseScheduledSnapshot",
);

export const ClickHouseScheduledSnapshotProvider = () =>
  crud(ClickHouseScheduledSnapshot, {
    ops: {
      create: Cloud.createClickhouseScheduledSnapshot,
      read: Cloud.getClickhouseScheduledSnapshot,
      update: Cloud.updateClickhouseScheduledSnapshot,
      delete: Cloud.deleteClickhouseScheduledSnapshot,
      list: Cloud.listClickhouseScheduledSnapshot,
    },
    key: (schedule) => ({ clickhouseId: schedule.clickhouseId, id: schedule.id }),
    // The spec leaves the wire type of `id` open (`unknown`); the parent comes from the
    // props when the response leaves it out.
    toAttributes: (schedule, props) => ({
      ...schedule,
      id: String(schedule.id),
      clickhouseId: schedule.clickhouseId ?? props?.clickhouseId,
    }),
    list: { parents: parentsOf(Cloud.listClickhouse, "clickhouseId") },
    lookup: { key: ({ clickhouseId, id }) => ({ clickhouseId, id }) },
    stables: ["id", "clickhouseId", "availabilityZone", "createdAt"],
  });
