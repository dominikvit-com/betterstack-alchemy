import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Redacted from "effect/Redacted";
import { redacted, type RotateCredentialsProp } from "../internal/connection.ts";
import { budget, engineProvider, httpsUrl } from "../internal/managedService.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link KubernetesCluster}. */
export interface KubernetesClusterProps
  extends
    Omit<
      Cloud.CreateKubernetesClusterRequest,
      // `nodePools`: `Cloud.KubernetesNodePool`.
      "teamId" | "availabilityZone" | "name" | "nodePools"
    >,
    TeamProp,
    ZoneProp,
    RotateCredentialsProp {
  /**
   * The cluster's name, up to 255 characters, unique among the
   * organization's clusters that aren't `failed` or `destroyed`. Defaults to
   * a unique name generated from the stack, stage and logical id. Changes in
   * place.
   */
  name?: string;
}

/**
 * Attributes of {@link KubernetesCluster}: the cluster as the API returns it,
 * with the API server reachable the way Alchemy's other cluster resources
 * expose it (`endpoint` is a URL, as on `AWS.EKS.Cluster` and
 * `GCP.Container.Cluster`).
 */
export interface KubernetesClusterAttributes
  extends Omit<Cloud.KubernetesCluster, "id" | "endpoint">, ZoneAttribute {
  /** The cluster's ID. */
  id: string;
  /**
   * The Kubernetes API server URL, `https://<hostname>:6443`, built from the
   * API's `endpoint.hostname` and `endpoint.port`. `undefined` until the
   * control plane has one.
   */
  endpoint: string | undefined;
  /**
   * Where the Kubernetes API is, as the API returns it: `hostname`, `port`
   * (always `6443`) and the `apiAllowedCidrs` currently in force.
   */
  apiEndpoint: Cloud.KubernetesClusterEndpoint | undefined;
  /**
   * A kubeconfig with admin access to the cluster (`GET
   * /v1/kubernetes-clusters/{id}/kubeconfig`), ready for `kubectl
   * --kubeconfig` or `KUBECONFIG`. Carries the admin credentials.
   */
  kubeconfig: Redacted.Redacted<string> | undefined;
  /**
   * The base64-encoded PEM CA bundle of the API server, from the kubeconfig's
   * `certificate-authority-data`; `undefined` when the cluster's CA isn't
   * available (the kubeconfig then skips the certificate check).
   */
  certificateAuthorityData: string | undefined;
  /**
   * How to reach and authenticate to the API server, shaped like the
   * `connection` of `AWS.EKS.Cluster` and `GCP.Container.Cluster`
   * (`@alchemy.run/kubernetes`'s `Connection`): `endpoint`,
   * `certificateAuthorityData`, and `auth` from the kubeconfig's user — a
   * bearer `token`, or a `client-cert` — with the secret `Redacted`.
   */
  connection: KubernetesClusterConnection | undefined;
}

/** {@link KubernetesClusterAttributes.connection}. */
export interface KubernetesClusterConnection {
  /** The API server URL (the kubeconfig's `server`). */
  readonly endpoint: string | undefined;
  /** Base64-encoded PEM CA bundle. */
  readonly certificateAuthorityData: string | undefined;
  /** `true` when the kubeconfig skips the certificate check (no CA available). */
  readonly insecureSkipTlsVerify?: boolean;
  /** The admin credentials of the kubeconfig. */
  readonly auth:
    | { readonly kind: "token"; readonly token: Redacted.Redacted<string> }
    | {
        readonly kind: "client-cert";
        /** Base64-encoded PEM client certificate. */
        readonly certificate: string;
        /** Base64-encoded PEM client key. */
        readonly key: Redacted.Redacted<string>;
      }
    | undefined;
}

/** One `key: value` of a kubeconfig (flat YAML scalars only), or `undefined`. */
const kubeconfigValue = (kubeconfig: string, key: string): string | undefined => {
  const match = kubeconfig.match(new RegExp(`^\\s*${key}:\\s*"?([^"\\n]+?)"?\\s*$`, "m"));
  return match?.[1];
};

/** The connection a kubeconfig describes: server, CA, and the user's token or client certificate. */
export const connectionOfKubeconfig = (
  kubeconfig: Redacted.Redacted<string>,
  server: string | undefined,
): KubernetesClusterConnection => {
  const text = Redacted.value(kubeconfig);
  const token = kubeconfigValue(text, "token");
  const certificate = kubeconfigValue(text, "client-certificate-data");
  const key = kubeconfigValue(text, "client-key-data");
  const insecure = kubeconfigValue(text, "insecure-skip-tls-verify") === "true";
  return {
    endpoint: server ?? kubeconfigValue(text, "server"),
    certificateAuthorityData: kubeconfigValue(text, "certificate-authority-data"),
    ...(insecure ? { insecureSkipTlsVerify: true } : {}),
    auth:
      token !== undefined
        ? { kind: "token", token: Redacted.make(token) }
        : certificate !== undefined && key !== undefined
          ? { kind: "client-cert", certificate, key: Redacted.make(key) }
          : undefined,
  };
};

/**
 * `networkIds` or `firewallIds` asked of a {@link KubernetesCluster} that has
 * no ready worker. The API applies a network or firewall to the cluster's
 * workers: while it has none, it answers the attach `202` and drops it, and a
 * create drops `network_ids` and `firewall_ids` (observed live, 2026-12-01).
 * The deploy refuses instead of reporting an attachment that isn't there.
 * Deploy the cluster and a `KubernetesNodePool` first, then add the
 * networks and firewall in a later deploy.
 */
export class KubernetesClusterHasNoWorkers extends Data.TaggedError(
  "KubernetesClusterHasNoWorkers",
)<{
  readonly message: string;
  /** The cluster's ID; `undefined` when the create was refused (nothing was created). */
  readonly clusterId: string | undefined;
  /** `networkIds` or `firewallIds`. */
  readonly field: string;
  /** The networks or firewalls that would have been dropped. */
  readonly ids: ReadonlyArray<string>;
}> {}

/** Props for {@link KubernetesCluster.lookup}: find a cluster this stack doesn't manage. */
export type KubernetesClusterLookup =
  | {
      /** The cluster's ID. */
      id: string;
      /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    }
  | {
      /** The cluster's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    };

export type KubernetesCluster = Resource<
  "BetterStack.Cloud.KubernetesCluster",
  KubernetesClusterProps,
  KubernetesClusterAttributes,
  never,
  Providers,
  KubernetesClusterLookup
>;

/**
 * A managed Kubernetes cluster: a control plane on a single server,
 * and groups of workers added with {@link KubernetesNodePool}. Better Stack
 * runs the control plane for you, for free; workers are ordinary servers
 * billed at ordinary server prices and count against your server quotas
 * (both from Better Stack's "Get started with managed Kubernetes").
 * Deleting the cluster removes its control plane, workers, snapshots and
 * the load balancers its Services created, but **persistent volumes and the
 * volume snapshots of your `VolumeSnapshot`s stay in your account and stay
 * billed**: remove them in Volumes (or with `Cloud.Volume` /
 * `Cloud.VolumeSnapshot` lookups and the SDK).
 * Deploying blocks until the control plane is `running` (up to 45 minutes),
 * and fails with a typed `WaitFailed` when it ends `failed` or `degraded`,
 * or `WaitTimeout` past the budget. Workers come from node pools, each
 * waited for on its own.
 *
 * **Versions.** `version` is the Kubernetes major.minor, such as `1.36`,
 * defaulting to the newest; `Cloud.listKubernetesVersion` lists them. Patch
 * releases are applied for you. A higher `version` upgrades in place (one
 * minor version at a time; a snapshot of the control plane is taken first),
 * and the deploy waits until the cluster is `running` on it.
 *
 * **What changes in place.** `name`, `metadata` and `apiAllowedCidrs` (the
 * ranges allowed to reach the Kubernetes API; the API never returns this
 * prop, so it is compared with what was last deployed, and the ranges in
 * force show under `apiEndpoint.apiAllowedCidrs`) update in place;
 * `version` upgrades; `networkIds` and `firewallIds` (at most one firewall)
 * attach and detach one at a time, and the deploy waits until the API shows
 * them. `podCidr`, `serviceCidr` (default
 * `10.42.0.0/16` and `10.43.0.0/16`), `teamId` and `availabilityZone`
 * replace the cluster, which removes its control plane, workers, snapshots
 * and the load balancers its Services created: a replace that keeps an
 * explicit `name` deletes the old cluster first.
 *
 * **Networks and firewalls need a worker.** The API attaches a private
 * network or a firewall to the cluster's workers: while the cluster has no
 * ready worker it answers the attach `202` and drops it, and a create drops
 * `networkIds`/`firewallIds` (observed live, 2026-12-01). So a deploy that
 * asks for a network or firewall the cluster doesn't have while it has no
 * ready worker fails with the typed {@link KubernetesClusterHasNoWorkers}
 * (a create with either list fails before anything is created). Deploy the
 * cluster with a `KubernetesNodePool` first, then add `networkIds` /
 * `firewallIds`; once applied, they reach workers added later. With
 * workers, the deploy waits (up to 10 minutes) until `networkIds` /
 * `firewallIds` show the change. With no workers, the lists read back empty
 * and the previous config stands for what is attached.
 *
 * **Connecting.** `endpoint` is the API server URL; `kubeconfig`
 * (`Redacted`, admin access), `certificateAuthorityData` and `connection`
 * (endpoint + CA + the admin token, as `AWS.EKS.Cluster` and
 * `GCP.Container.Cluster` expose it) come from the kubeconfig endpoint,
 * read once the cluster is `running` (it answers a typed 409 until the
 * control plane has issued its admin token: retried, bounded). Reach the API
 * from addresses in `apiAllowedCidrs`.
 *
 * Credentials: the deploy never rotates the kubeconfig on its own. Set
 * `rotateCredentials` to a new value to rotate it once (the previous admin
 * credentials stop working); a rotation done in the console or CLI is read
 * on the next deploy, without a replace.
 *
 * @see https://betterstack.com/docs/cloud/kubernetes/getting-started/
 * **Ownership.** Every object the stack creates carries an `alchemy` entry in its
 * `metadata` (`<stack>/<stage>/<resource id>#<instance>`), added on every write and left out of
 * the attributes and of diffs; your own keys are untouched (it takes one of the 10
 * slots). A deploy that lost track of an object it created (a create that failed or
 * timed out after the API accepted it) finds it by that marker and converges it
 * instead of creating another; `list` (and so `alchemy nuke`) returns only
 * Alchemy-created objects; an object with the same name but no marker of this
 * resource is taken over only with `--adopt`.
 *
 * @see https://betterstack.com/docs/cloud/api/kubernetes-clusters/kubeconfig-kubernetes-cluster/
 *
 * ### Creating a cluster
 * **Example:** A cluster with one node pool
 * ```typescript
 * const cluster = yield* BetterStack.Cloud.KubernetesCluster("k8s", {
 *   apiAllowedCidrs: ["203.0.113.0/24"],
 * });
 * yield* BetterStack.Cloud.KubernetesNodePool("workers", {
 *   kubernetesClusterId: cluster.id,
 *   serverType: "AM4",
 *   nodeCount: 2,
 * });
 * ```
 *
 * **Example:** Pinned version and custom ranges
 * ```typescript
 * yield* BetterStack.Cloud.KubernetesCluster("platform", {
 *   name: "platform",
 *   version: "1.36",
 *   podCidr: "10.100.0.0/16",
 *   serviceCidr: "10.101.0.0/16",
 * });
 * ```
 *
 * **Example:** On a private network, once the cluster has a worker (a later deploy)
 * ```typescript
 * const network = yield* BetterStack.Cloud.Network("private", {
 *   ipPrefix: "10.0.0.0",
 *   ipPrefixLength: 24,
 * });
 * const cluster = yield* BetterStack.Cloud.KubernetesCluster("k8s", {
 *   networkIds: [network.id],
 * });
 * yield* BetterStack.Cloud.KubernetesNodePool("workers", {
 *   kubernetesClusterId: cluster.id,
 *   serverType: "AM1",
 *   nodeCount: 1,
 * });
 * ```
 *
 * ### Connecting
 * **Example:** The kubeconfig for `kubectl` in a CI step or a Service's env
 * ```typescript
 * const cluster = yield* BetterStack.Cloud.KubernetesCluster("k8s", {});
 * // env: { KUBECONFIG_DATA: cluster.kubeconfig }
 * // cluster.connection: { endpoint, certificateAuthorityData, auth: { kind: "token", token } }
 * ```
 *
 * ### Looking up an existing cluster
 * **Example:** Reference a cluster by id
 * ```typescript
 * const existing = BetterStack.Cloud.KubernetesCluster.lookup({ id: "42" });
 * ```
 *
 * **Example:** Reference a cluster by name (fails with `AmbiguousLookup` when several share it)
 * ```typescript
 * const byName = BetterStack.Cloud.KubernetesCluster.lookup({ name: "production" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const KubernetesCluster = Resource<KubernetesCluster>("BetterStack.Cloud.KubernetesCluster");

export const KubernetesClusterProvider = () =>
  engineProvider(KubernetesCluster, {
    ops: {
      create: Cloud.createKubernetesCluster,
      read: Cloud.getKubernetesCluster,
      update: Cloud.updateKubernetesCluster,
      delete: Cloud.deleteKubernetesCluster,
      list: Cloud.listKubernetesCluster,
    },
    derive: ({ endpoint }) => ({
      endpoint: httpsUrl(endpoint?.hostname, endpoint?.port),
      apiEndpoint: endpoint,
    }),
    actions: {
      version: ({ id, availabilityZone }, version) =>
        Cloud.upgradeKubernetesCluster({ id, availabilityZone, version }),
    },
    networks: {
      add: ({ id, availabilityZone }, networkId) =>
        Cloud.attachKubernetesClusterNetwork({ id, availabilityZone, networkId }),
      remove: ({ id, availabilityZone }, networkId) =>
        Cloud.detachKubernetesClusterNetwork({ id, availabilityZone, networkId }),
    },
    firewalls: {
      add: ({ id, availabilityZone }, firewallId) =>
        Cloud.attachKubernetesClusterFirewall({ id, availabilityZone, firewallId }),
      remove: ({ id, availabilityZone }, firewallId) =>
        Cloud.detachKubernetesClusterFirewall({ id, availabilityZone, firewallId }),
    },
    // The API applies networks and firewalls only to a cluster with workers (else `202`, dropped).
    attachmentsNeedWorkers: {
      ready: (cluster) => (cluster.nodesReady ?? 0) > 0,
      refuse: (cluster, field, ids) =>
        new KubernetesClusterHasNoWorkers({
          message:
            cluster === undefined
              ? `A new Kubernetes cluster has no workers, and the API drops ${field} given to it: create the cluster and a node pool first, then add ${field} (${ids.join(", ")}) in a later deploy.`
              : `Kubernetes cluster ${cluster.id} has no ready worker, and the API drops a network or firewall attached to it then: deploy a node pool first, then add ${field} (${ids.join(", ")}).`,
          clusterId: cluster?.id,
          field,
          ids,
        }),
    },
    limits: {
      create: budget("45 minutes", "15 seconds"),
      // The control plane upgrades, then the workers one at a time.
      action: budget("120 minutes", "15 seconds"),
      delete: budget("30 minutes", "15 seconds"),
    },
    lookup: { match: (lookup, cluster) => "name" in lookup && cluster.name === lookup.name },
    stables: ["id", "teamId", "availabilityZone", "podCidr", "serviceCidr", "createdAt"],
    credentials: {
      // 409 `kubeconfig_not_ready` until the control plane issued its admin token (retried).
      fetch: ({ id, availabilityZone }) =>
        Cloud.kubeconfigKubernetesCluster({ id, availabilityZone }),
      rotate: ({ id, availabilityZone }) =>
        Cloud.rotateKubernetesClusterKubeconfig({ id, availabilityZone }),
      keys: ["kubeconfig", "certificateAuthorityData", "connection", "kubeconfigRotatedAt"],
      toAttributes: (response: Cloud.KubeconfigKubernetesClusterResponse, attrs) => {
        const kubeconfig = redacted(response.kubeconfig);
        const connection =
          kubeconfig === undefined
            ? undefined
            : connectionOfKubeconfig(kubeconfig, response.server ?? attrs.endpoint);
        return {
          kubeconfig,
          certificateAuthorityData: connection?.certificateAuthorityData,
          connection,
          // The cluster was read before a rotation: its `kubeconfig_rotated_at` is the old
          // one (observed live, 2026-12-01). The kubeconfig answers the current time.
          kubeconfigRotatedAt: response.rotatedAt ?? attrs.kubeconfigRotatedAt,
        };
      },
    },
  });
