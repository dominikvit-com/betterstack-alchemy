import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import {
  matchesName,
  retryBusyCreate,
  retryBusyDelete,
  snapshotGone,
  snapshotReady,
} from "../internal/snapshot.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link VolumeSnapshot}. */
export interface VolumeSnapshotProps
  extends Omit<Cloud.CreateVolumeSnapshotRequest, "availabilityZone" | "metadata">, ZoneProp {
  /**
   * Your own tags, as string keys and values. Changes in place; an update
   * replaces every tag.
   */
  metadata?: Record<string, string>;
}

/** Attributes of {@link VolumeSnapshot}: the snapshot as the API returns it. */
export interface VolumeSnapshotAttributes
  extends Omit<Cloud.VolumeSnapshot, "id" | "volumeId" | "availabilityZone">, ZoneAttribute {
  /** The volume snapshot's ID, a UUID. */
  id: string;
  /**
   * The ID of the {@link Volume} the snapshot was taken from. The API answers
   * `null` once that volume is deleted; the attributes keep the ID the props
   * named.
   */
  volumeId?: string | undefined;
}

/**
 * Props for {@link VolumeSnapshot.lookup}: by id, or by name (optionally of
 * one volume). A name lookup needs exactly one match; several fail with
 * `AmbiguousLookup`.
 */
export type VolumeSnapshotLookup =
  | {
      /** The volume snapshot's ID. */
      id: string;
      /** Zone, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    }
  | {
      /** The snapshot's name. */
      name: string;
      /** Only snapshots of this volume. */
      volumeId?: string;
      /** Zone, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    };

export type VolumeSnapshot = Resource<
  "BetterStack.Cloud.VolumeSnapshot",
  VolumeSnapshotProps,
  VolumeSnapshotAttributes,
  never,
  Providers,
  VolumeSnapshotLookup
>;

/**
 * An on-demand snapshot of a {@link Volume}: "a point-in-time copy of a
 * volume, stored encrypted off the machine the volume runs on. It survives
 * the volume and its machine." The volume stays attached and in use while it
 * is captured, so the copy is crash-consistent. The deploy waits until the
 * snapshot is `available` (a `failed` one fails with `WaitFailed` and is
 * removed again). A volume that is busy with another change refuses the
 * create (`409`, `volume_busy`).
 *
 * **Snapshots and schedules.** A {@link ScheduledVolumeSnapshot} is a
 * schedule that takes volume snapshots on its own (`snapshotType:
 * "scheduled"`); this resource is one `manual` snapshot, taken when it is
 * created and kept until it is destroyed. Snapshots a schedule took are
 * never managed or listed by this resource.
 *
 * **Cost.** "Volume snapshots are billed by the allocated size of the volume
 * they were taken from" (`sizeGb`; `sizeBytes`: "We bill by this size.").
 *
 * **Updates and replacement.** `name` and `metadata` change in place;
 * `volumeId` (and the zone) take a new snapshot.
 *
 * **Restoring.** Restoring is an action, not desired state, so no prop
 * restores: `restore_volume_snapshot` creates a *new* volume (with the
 * snapshot's `sizeGb`) attached to a server, and {@link Volume}'s create
 * takes no snapshot id to pair with. Call `Cloud.restoreVolumeSnapshot` from
 * `betterstack-alchemy/sdk/services` when you need one.
 *
 * **Ownership.** The `alchemy` marker in `metadata` identifies the snapshots
 * this stack created: an interrupted create is found again by the next
 * deploy, and `list` returns only Alchemy-created snapshots.
 *
 * @see https://betterstack.com/docs/cloud/api/volume-snapshots/get-volume-snapshot/
 *
 * ### Snapshotting a volume
 * **Example:** Before an upgrade
 * ```typescript
 * const data = yield* BetterStack.Cloud.Volume("data", {
 *   serverId: server.id,
 *   sizeGb: 20,
 *   format: "ext4",
 * });
 * yield* BetterStack.Cloud.VolumeSnapshot("pre-upgrade", {
 *   volumeId: data.id,
 *   name: "pg-data-pre-upgrade",
 * });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const VolumeSnapshot = Resource<VolumeSnapshot>("BetterStack.Cloud.VolumeSnapshot");

const byName = matchesName("volumeId");

export const VolumeSnapshotProvider = () =>
  crud(VolumeSnapshot, {
    ops: {
      create: Cloud.createVolumeSnapshot,
      read: Cloud.getVolumeSnapshot,
      update: Cloud.updateVolumeSnapshot,
      delete: Cloud.deleteVolumeSnapshot,
      list: Cloud.listVolumeSnapshot,
    },
    key: (snapshot) => ({ id: snapshot.id }),
    toAttributes: (snapshot, props) => ({
      ...snapshot,
      id: String(snapshot.id),
      // `null` once the volume is deleted: keep the volume the props named.
      volumeId: snapshot.volumeId ?? props?.volumeId ?? undefined,
    }),
    // A volume busy with another change (`volume_busy`) refuses a new snapshot for a while.
    retryCreate: retryBusyCreate("VolumeBusy"),
    goneWhen: snapshotGone,
    wait: { create: snapshotReady() },
    // A snapshot still being taken refuses the delete with `VolumeSnapshotBusy`.
    retryDelete: retryBusyDelete("VolumeSnapshotBusy"),
    // Ownership: an `alchemy` marker in `metadata` (`internal/ownership.ts`).
    owner: { metadata: "metadata" },
    lookup: { match: (lookup, item) => "name" in lookup && byName(lookup, item) },
    adoptBy: {
      match: (props) =>
        props.name === undefined
          ? undefined
          : (item) => item.status !== "failed" && byName(props, item),
    },
    stables: ["id", "volumeId", "availabilityZone", "createdAt", "snapshotType", "sizeGb"],
  });
