import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { crud } from "../internal/crud.ts";
import { isTransient } from "../internal/DeployRetry.ts";
import { rejectedFields } from "../internal/fields.ts";
import {
  budget,
  destroyed,
  goneWait,
  parentsOf,
  readyWait,
  unpaginated,
} from "../internal/managedService.ts";
import { listWithParent, parentIdOf, withParent } from "../internal/ops.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link KubernetesNodePool}. */
export interface KubernetesNodePoolProps
  extends Omit<Cloud.CreateKubernetesNodePoolRequest, "availabilityZone" | "name">, ZoneProp {
  /**
   * The node pool's name, unique among the cluster's node pools: up to 30
   * lowercase letters, digits and hyphens, starting and ending with a letter
   * or digit. Defaults to a unique name generated from the stack, stage and
   * logical id. Changing it replaces the node pool.
   */
  name?: string;
}

/** Attributes of {@link KubernetesNodePool}: the node pool as the API returns it. */
export interface KubernetesNodePoolAttributes
  extends Omit<Cloud.KubernetesNodePool, "id" | "kubernetesClusterId" | "name">, ZoneAttribute {
  /** The node pool's ID. */
  id: string;
  /** The ID of the Kubernetes cluster the node pool belongs to. */
  kubernetesClusterId: string;
  /** The node pool's name. */
  name: string;
}

/** Props for {@link KubernetesNodePool.lookup}. */
export interface KubernetesNodePoolLookup {
  /** The ID of the Kubernetes cluster. */
  kubernetesClusterId: string;
  /** The node pool's ID. */
  id: string;
  /** Zone the cluster lives in. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type KubernetesNodePool = Resource<
  "BetterStack.Cloud.KubernetesNodePool",
  KubernetesNodePoolProps,
  KubernetesNodePoolAttributes,
  never,
  Providers,
  KubernetesNodePoolLookup
>;

/** How long a deleted node pool's name can stay taken (Terraform retries for 15 minutes). */
const reserved = budget("15 minutes", "10 seconds");

/**
 * A group of workers in a {@link KubernetesCluster}, all of one server type
 * (`Cloud.listServerType` lists them; pick at least 4 vCPU and 4 GB, since
 * Kubernetes itself takes some of every node). Workers are ordinary servers,
 * billed as such. A cluster has at most 10 node pools and 100 workers.
 *
 * Deploying blocks until the node pool is `active` (up to 30 minutes), after
 * create and after every update; it fails with a typed `WaitFailed` when the
 * pool is being deleted, or `WaitTimeout` past the budget. `active` means the
 * pool isn't changing size; its workers can still be joining (see `nodes`).
 *
 * **What changes in place.** `nodeCount` (0 to 100; scaling down drains each
 * worker first), `labels` and `taints`. `serverType`, `name`,
 * `kubernetesClusterId` and `availabilityZone` replace the node pool — the
 * documented way to change the server type of your workers.
 *
 * **Reserved names.** A deleted node pool's name stays taken in its cluster
 * until the delete finishes (a create reusing it gets a `422` on `name`).
 * Replacing a pool that keeps an explicit `name` therefore deletes the old
 * pool first, and every create retries (for up to 15 minutes) while the API
 * rejects the name — also when the pool was deleted out of band and is
 * created again under its generated name. Leave `name` out to replace
 * create-before-delete under a fresh generated name. An explicit name held by
 * another live pool of the cluster fails with the `422` at once.
 *
 * **Ownership.** The API keeps no `metadata` for it, so the generated `name` (it ends
 * in the resource instance's random suffix) is what identifies an object this stack
 * created: a create interrupted before its state was saved is found by that name on
 * the next deploy. An explicitly named object can't be told apart from someone
 * else's (it is taken over only with `--adopt`), and `list` returns every object.
 *
 * **Zone.** A child doesn't take its zone from its parent: it uses its own
 * `availabilityZone`, else the credentials' zone. When the parent lives in
 * another zone, pass the parent's along (`availabilityZone:
 * parent.availabilityZone`), or every call for it answers `NotFound`.
 *
 * @see https://betterstack.com/docs/cloud/kubernetes/getting-started/
 *
 * ### Adding workers
 * **Example:** Two workers with a label and a taint
 * ```typescript
 * const cluster = yield* BetterStack.Cloud.KubernetesCluster("k8s", {});
 * const pool = yield* BetterStack.Cloud.KubernetesNodePool("workers", {
 *   kubernetesClusterId: cluster.id,
 *   name: "workers",
 *   serverType: "AM4",
 *   nodeCount: 2,
 *   labels: { tier: "backend" },
 *   taints: [{ key: "dedicated", value: "backend", effect: "NoSchedule" }],
 * });
 * ```
 *
 * ### Looking up an existing node pool
 * **Example:** Reference a node pool by cluster and id
 * ```typescript
 * const existing = BetterStack.Cloud.KubernetesNodePool.lookup({
 *   kubernetesClusterId: "42",
 *   id: "7",
 * });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const KubernetesNodePool = Resource<KubernetesNodePool>(
  "BetterStack.Cloud.KubernetesNodePool",
);

// The API's pools don't carry the cluster they belong to.
const getPool = withParent(Cloud.getKubernetesNodePool, ["kubernetesClusterId"]);

export const KubernetesNodePoolProvider = () =>
  crud(KubernetesNodePool, {
    ops: {
      create: Cloud.createKubernetesNodePool,
      read: getPool,
      update: Cloud.updateKubernetesNodePool,
      delete: Cloud.deleteKubernetesNodePool,
      list: listWithParent(
        unpaginated(Cloud.listKubernetesNodePool, (pool) => !destroyed(pool)),
        ["kubernetesClusterId"],
      ),
    },
    key: (pool) => ({ kubernetesClusterId: pool.kubernetesClusterId, id: pool.id }),
    // Ownership: no `metadata`; the generated name identifies it (see the Ownership note in the JSDoc).
    owner: "name",
    // The spec leaves the wire type of `id` open (`unknown`); the parent comes from the
    // props when the response leaves it out.
    toAttributes: (pool, props) => ({
      ...pool,
      id: String(pool.id),
      kubernetesClusterId: parentIdOf("kubernetesClusterId", pool, props),
    }),
    physicalName: { prop: "name", maxLength: 30, lowercase: true },
    // An explicit name must be freed before the replacement can take it.
    deleteFirst: (news, olds) => news.name !== undefined && news.name === olds.name,
    retryCreate: {
      // Only a 422 on `name` itself. A generated name is this resource's alone, so a 422 on
      // it is its own earlier generation (deleted out of band) still holding it. An explicit
      // name held by another live pool of the cluster fails at once; only a name no live pool
      // has (a deleted one still reserving it) is waited for.
      while: (error, props) => {
        const invalid = error._tag === "ValidationFailed" || error._tag === "UnprocessableEntity";
        if (!invalid || !rejectedFields(error).includes("name")) return false;
        if (props.name === undefined) return true;
        return Cloud.listKubernetesNodePool({
          kubernetesClusterId: props.kubernetesClusterId,
          availabilityZone: props.availabilityZone,
        }).pipe(
          Effect.map(
            (pools) =>
              !(pools.data ?? []).some(
                (pool) =>
                  pool.name === props.name &&
                  !["deleting", "destroyed"].includes(pool.status ?? ""),
              ),
          ),
          // Can't tell for a transient reason (5xx, timeout, throttling): keep waiting
          // within the budget. Any other failure (403, 404, …) stops: the 422 surfaces.
          Effect.catch((cause) => Effect.succeed(isTransient(cause))),
        );
      },
      get timeout() {
        return reserved.timeout;
      },
      get interval() {
        return reserved.interval;
      },
    },
    goneWhen: destroyed,
    wait: {
      create: readyWait("active", ["deleting", "destroyed"], budget("30 minutes", "10 seconds")),
      update: readyWait("active", ["deleting", "destroyed"], budget("60 minutes", "10 seconds")),
      delete: goneWait<Cloud.KubernetesNodePool>(budget("30 minutes", "10 seconds")),
    },
    list: { parents: parentsOf(Cloud.listKubernetesCluster, "kubernetesClusterId") },
    lookup: { key: ({ kubernetesClusterId, id }) => ({ kubernetesClusterId, id }) },
    stables: ["id", "kubernetesClusterId", "name", "serverType", "availabilityZone"],
  });
