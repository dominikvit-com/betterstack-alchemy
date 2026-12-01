// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region cluster
    const cluster = yield* BetterStack.Cloud.KubernetesCluster("k8s", {
      // Who may reach the Kubernetes API, such as your office or CI runners.
      apiAllowedCidrs: ["203.0.113.0/24"],
    });
    // #endregion cluster

    // #region pool
    const workers = yield* BetterStack.Cloud.KubernetesNodePool("workers", {
      kubernetesClusterId: cluster.id,
      serverType: "AM4", // at least 4 vCPU and 4 GB per worker
      nodeCount: 2,
      labels: { tier: "backend" },
      taints: [{ key: "dedicated", value: "backend", effect: "NoSchedule" }],
    });
    // #endregion pool

    // #region version
    const version = yield* BetterStack.Cloud.latestKubernetesVersion().pipe(Effect.orDie);
    const network = yield* BetterStack.Cloud.Network("private", {
      ipPrefix: "10.0.0.0",
      ipPrefixLength: 24,
    });
    const platform = yield* BetterStack.Cloud.KubernetesCluster("platform", {
      version, // such as "1.36"; a higher one upgrades in place
      podCidr: "10.100.0.0/16",
      serviceCidr: "10.101.0.0/16",
      networkIds: [network.id],
    });
    // #endregion version

    // #region connect
    const env = {
      KUBECONFIG_DATA: cluster.kubeconfig, // Redacted, admin access
    };
    // cluster.connection: { endpoint, certificateAuthorityData, auth: { kind: "token", token } }
    const api = cluster.endpoint;
    // #endregion connect

    // #region snapshot
    yield* BetterStack.Cloud.KubernetesScheduledSnapshot("daily", {
      kubernetesClusterId: cluster.id,
      frequency: "daily",
    });
    // #endregion snapshot

    return { env, api, pool: workers.id, platform: platform.id };
  }),
);
