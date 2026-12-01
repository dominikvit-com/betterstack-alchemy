import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import { instancesOf } from "../internal/managedDatabase.ts";
import { listWithParent, withParent } from "../internal/ops.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link MySQLScheduledSnapshot}. */
export interface MySQLScheduledSnapshotProps
  extends Omit<Cloud.CreateMysqlScheduledSnapshotRequest, "availabilityZone">, ZoneProp {}

/** Attributes of {@link MySQLScheduledSnapshot}. */
export interface MySQLScheduledSnapshotAttributes
  extends Omit<Cloud.MysqlScheduledSnapshot, "id" | "mysqlId">, ZoneAttribute {
  /** The schedule's ID. */
  id: string;
  /** The ID of the {@link MySQL} instance it snapshots. */
  mysqlId: string;
}

/** Props for {@link MySQLScheduledSnapshot.lookup}: find a schedule this stack doesn't manage. */
export interface MySQLScheduledSnapshotLookup {
  /** The ID of the {@link MySQL} instance. */
  mysqlId: string;
  /** The schedule's ID. */
  id: string;
  /** Zone the instance lives in. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type MySQLScheduledSnapshot = Resource<
  "BetterStack.Cloud.MySQLScheduledSnapshot",
  MySQLScheduledSnapshotProps,
  MySQLScheduledSnapshotAttributes,
  never,
  Providers,
  MySQLScheduledSnapshotLookup
>;

/**
 * A schedule that snapshots a managed {@link MySQL} instance at a regular
 * interval. Free to define: the snapshots are what is stored.
 *
 * `frequency` (`hourly`, `daily`, `weekly` or `monthly`, a calendar month)
 * changes in place; a new `mysqlId` replaces the schedule. Deleting the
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
 * Databases → Snapshots or with the SDK's `listFlatMysqlSnapshot` /
 * `deleteFlatMysqlSnapshot`.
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
 * const db = yield* BetterStack.Cloud.MySQL("db", { type: "MY1" });
 * yield* BetterStack.Cloud.MySQLScheduledSnapshot("daily", {
 *   mysqlId: db.id,
 *   frequency: "daily",
 * });
 * ```
 *
 * ### Looking up an existing schedule
 * **Example:** Reference a schedule by id
 * ```typescript
 * const existing = BetterStack.Cloud.MySQLScheduledSnapshot.lookup({ mysqlId: "42", id: "7" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const MySQLScheduledSnapshot = Resource<MySQLScheduledSnapshot>(
  "BetterStack.Cloud.MySQLScheduledSnapshot",
);

export const MySQLScheduledSnapshotProvider = () =>
  crud(MySQLScheduledSnapshot, {
    ops: {
      create: Cloud.createMysqlScheduledSnapshot,
      // The responses may not carry the instance id: stamp it from the request.
      read: withParent(Cloud.getMysqlScheduledSnapshot, ["mysqlId"]),
      update: Cloud.updateMysqlScheduledSnapshot,
      delete: Cloud.deleteMysqlScheduledSnapshot,
      list: listWithParent(Cloud.listMysqlScheduledSnapshot, ["mysqlId"]),
    },
    key: (schedule) => ({ mysqlId: schedule.mysqlId, id: schedule.id }),
    toAttributes: (schedule, props) => ({
      ...schedule,
      id: String(schedule.id),
      mysqlId: schedule.mysqlId ?? props?.mysqlId,
    }),
    list: { parents: instancesOf(Cloud.listMysql, "mysqlId") },
    lookup: { key: ({ mysqlId, id }) => ({ mysqlId, id }) },
    stables: ["id", "mysqlId", "availabilityZone", "createdAt"],
  });
