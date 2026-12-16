import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import { parentsOf, unpaginated } from "../internal/managedService.ts";
import { listWithParent, parentIdOf } from "../internal/ops.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link KubernetesScheduledSnapshot}. */
export interface KubernetesScheduledSnapshotProps
  extends Omit<Cloud.CreateKubernetesScheduledSnapshotRequest, "availabilityZone">, ZoneProp {}

/** Attributes of {@link KubernetesScheduledSnapshot}: the schedule as the API lists it. */
export interface KubernetesScheduledSnapshotAttributes
  extends Omit<Cloud.KubernetesScheduledSnapshot, "id" | "kubernetesClusterId">, ZoneAttribute {
  /** The schedule's ID. */
  id: string;
  /** The ID of the Kubernetes cluster the schedule belongs to. */
  kubernetesClusterId: string;
}

/** Props for {@link KubernetesScheduledSnapshot.lookup}. */
export interface KubernetesScheduledSnapshotLookup {
  /** The ID of the Kubernetes cluster. */
  kubernetesClusterId: string;
  /** The schedule's ID. */
  id: string;
  /** Zone the cluster lives in. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type KubernetesScheduledSnapshot = Resource<
  "BetterStack.Cloud.KubernetesScheduledSnapshot",
  KubernetesScheduledSnapshotProps,
  KubernetesScheduledSnapshotAttributes,
  never,
  Providers,
  KubernetesScheduledSnapshotLookup
>;

/**
 * A schedule that creates snapshots of a {@link KubernetesCluster}'s control
 * plane: `hourly`, `daily`, `weekly` or `monthly` (a monthly schedule runs on
 * the same day each month). A snapshot captures the cluster's state on the
 * control plane, not the workers or persistent volume data (use volume
 * snapshots for those); restoring one rolls the cluster back in place.
 * Snapshots and their schedule are removed with the cluster.
 *
 * `frequency` changes in place; `kubernetesClusterId` and
 * `availabilityZone` replace the schedule. The API has no endpoint for one
 * schedule, so it is read through the cluster's list of schedules.
 *
 * **Ownership.** The API keeps no `metadata` for it and it has no generated name,
 * so nothing marks it as this stack's: `list` enumerates it under every parent, and a
 * create interrupted before its state was saved is not recognised by the next deploy
 * (which creates it again, or gets the API's conflict when its identity is unique).
 *
 * **Zone.** A child doesn't take its zone from its parent: it uses its own
 * `availabilityZone`, else the credentials' zone. When the parent lives in
 * another zone, pass the parent's along (`availabilityZone:
 * parent.availabilityZone`), or every call for it answers `NotFound`.
 *
 * @see https://betterstack.com/docs/cloud/kubernetes/getting-started/
 *
 * ### Scheduling snapshots
 * **Example:** A daily snapshot of the control plane
 * ```typescript
 * const cluster = yield* BetterStack.Cloud.KubernetesCluster("k8s", {});
 * yield* BetterStack.Cloud.KubernetesScheduledSnapshot("daily", {
 *   kubernetesClusterId: cluster.id,
 *   frequency: "daily",
 * });
 * ```
 *
 * ### Looking up an existing schedule
 * **Example:** Reference a schedule by cluster and id
 * ```typescript
 * const existing = BetterStack.Cloud.KubernetesScheduledSnapshot.lookup({
 *   kubernetesClusterId: "42",
 *   id: "7",
 * });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const KubernetesScheduledSnapshot = Resource<KubernetesScheduledSnapshot>(
  "BetterStack.Cloud.KubernetesScheduledSnapshot",
);

export const KubernetesScheduledSnapshotProvider = () =>
  crud(KubernetesScheduledSnapshot, {
    ops: {
      create: Cloud.createKubernetesScheduledSnapshot,
      update: Cloud.updateKubernetesScheduledSnapshot,
      delete: Cloud.deleteKubernetesScheduledSnapshot,
      list: listWithParent(unpaginated(Cloud.listKubernetesScheduledSnapshot), [
        "kubernetesClusterId",
      ]),
    },
    key: (schedule) => ({ kubernetesClusterId: schedule.kubernetesClusterId, id: schedule.id }),
    // The spec leaves the wire type of `id` open (`unknown`); the parent comes from the
    // props when the response leaves it out.
    toAttributes: (schedule, props) => ({
      ...schedule,
      id: String(schedule.id),
      kubernetesClusterId: parentIdOf("kubernetesClusterId", schedule, props),
    }),
    // No get endpoint (catalog `readViaList`): find the id in the cluster's schedules.
    readViaList: {
      input: (schedule) => ({ kubernetesClusterId: schedule.kubernetesClusterId }),
      match: (item, schedule) => String(item.id) === String(schedule.id),
    },
    list: { parents: parentsOf(Cloud.listKubernetesCluster, "kubernetesClusterId") },
    lookup: {
      key: ({ kubernetesClusterId, id }) => ({ kubernetesClusterId, id }),
    },
    stables: ["id", "kubernetesClusterId", "availabilityZone", "createdAt"],
  });
