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

/** Props of {@link Snapshot}. */
export interface SnapshotProps
  extends Omit<Cloud.CreateSnapshotRequest, "availabilityZone" | "metadata">, ZoneProp {
  /**
   * Your own tags, as string keys and values. Changes in place; an update
   * replaces every tag.
   */
  metadata?: Record<string, string>;
}

/** Attributes of {@link Snapshot}: the snapshot as the API returns it. */
export interface SnapshotAttributes
  extends Omit<Cloud.Snapshot, "id" | "serverId" | "availabilityZone">, ZoneAttribute {
  /** The snapshot's ID, a UUID. */
  id: string;
  /**
   * The ID of the {@link Server} the snapshot was taken from. The API answers
   * `null` once that server is deleted; the attributes keep the ID the props
   * named.
   */
  serverId?: string | undefined;
}

/**
 * Props for {@link Snapshot.lookup}: by id, or by name (optionally of one
 * server). A name lookup needs exactly one match; several fail with
 * `AmbiguousLookup`.
 */
export type SnapshotLookup =
  | {
      /** The snapshot's ID. */
      id: string;
      /** Zone, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    }
  | {
      /** The snapshot's name. */
      name: string;
      /** Only snapshots of this server. */
      serverId?: string;
      /** Zone, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    };

export type Snapshot = Resource<
  "BetterStack.Cloud.Snapshot",
  SnapshotProps,
  SnapshotAttributes,
  never,
  Providers,
  SnapshotLookup
>;

/**
 * An on-demand snapshot of a {@link Server}'s own disk: "The server keeps
 * running, and its disk can be slower while we copy it." Attached volumes
 * aren't included (see {@link VolumeSnapshot}). The deploy waits until the
 * snapshot is `available` (a `failed` one fails with `WaitFailed` and is
 * removed again). A snapshot of a running server is crash-consistent: stop
 * the server, or flush its databases, first when that matters.
 *
 * **Snapshots and schedules.** A {@link ScheduledSnapshot} is a schedule that
 * takes server snapshots on its own (`snapshotType: "scheduled"`); this
 * resource is one `manual` snapshot, taken when it is created and kept until
 * it is destroyed. Snapshots a schedule took are never managed or listed by
 * this resource.
 *
 * **Cost.** It bills by `sizeBytes`: "The size of the server's root disk
 * when the snapshot was taken, in bytes. We bill by this size."
 *
 * **Updates and replacement.** `name` and `metadata` change in place;
 * `serverId` (and the zone) take a new snapshot. The snapshot outlives its
 * server: it can still be read, restored and deleted after the server is
 * gone.
 *
 * **Restoring.** Restoring is an action, not desired state, so no prop
 * restores: `restore_snapshot` creates a new server (and `restore_server`
 * rolls the origin server back), and {@link Server}'s create takes no
 * snapshot id. The one create-time pairing is {@link ServerPool}'s
 * `snapshotId`: its warm servers boot from the snapshot (changing it replaces
 * the pool).
 *
 * **Ownership.** The `alchemy` marker in `metadata` identifies the snapshots
 * this stack created: an interrupted create is found again by the next
 * deploy, and `list` returns only Alchemy-created snapshots.
 *
 * @see https://betterstack.com/docs/cloud/api/snapshots/get-snapshot/
 *
 * ### Taking a snapshot
 * **Example:** A golden image of a configured server
 * ```typescript
 * const golden = yield* BetterStack.Cloud.Snapshot("golden", {
 *   serverId: server.id,
 *   name: "web-golden",
 *   metadata: { role: "web" },
 * });
 * ```
 *
 * ### Booting a server pool from it
 * **Example:** Warm servers that start from the snapshot
 * ```typescript
 * yield* BetterStack.Cloud.ServerPool("web-pool", {
 *   snapshotId: golden.id,
 *   minSize: 1,
 *   maxSize: 2,
 * });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const Snapshot = Resource<Snapshot>("BetterStack.Cloud.Snapshot");

const byName = matchesName("serverId");

export const SnapshotProvider = () =>
  crud(Snapshot, {
    ops: {
      create: Cloud.createSnapshot,
      read: Cloud.getSnapshot,
      update: Cloud.updateSnapshot,
      delete: Cloud.deleteSnapshot,
      list: Cloud.listSnapshot,
    },
    key: (snapshot) => ({ id: snapshot.id }),
    toAttributes: (snapshot, props) => ({
      ...snapshot,
      id: String(snapshot.id),
      // `null` once the server is deleted: keep the server the props named.
      serverId: snapshot.serverId ?? props?.serverId ?? undefined,
    }),
    // A server already being snapshotted or rescaled refuses a new snapshot for a while.
    retryCreate: retryBusyCreate("ServerSnapshotting", "ServerRescaling"),
    goneWhen: snapshotGone,
    wait: { create: snapshotReady() },
    // A snapshot still being taken refuses the delete with `SnapshotBusy`.
    retryDelete: retryBusyDelete("SnapshotBusy"),
    // Ownership: an `alchemy` marker in `metadata` (`internal/ownership.ts`).
    owner: { metadata: "metadata" },
    lookup: { match: (lookup, item) => "name" in lookup && byName(lookup, item) },
    adoptBy: {
      match: (props) =>
        props.name === undefined
          ? undefined
          : (item) => item.status !== "failed" && byName(props, item),
    },
    stables: ["id", "serverId", "availabilityZone", "createdAt", "snapshotType"],
  });
