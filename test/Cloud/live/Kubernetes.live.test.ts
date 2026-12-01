/**
 * ONE live Kubernetes cluster, one phase per invocation, resumable: a cluster
 * is free but its workers bill as servers, and a fixable failure late in the
 * run must not cost a new cluster. Each invocation runs the phase named by
 * `BETTERSTACK_TEST_K8S_PHASE` against a DURABLE scratch stack (state in
 * `.alchemy/state/Cloud-live-Kubernetes.live-kubernetes/<stage>`) that is never
 * destroyed when a phase ends or fails; only the `destroy` phase destroys.
 *
 * Phases, in order, always with the SAME `ALCHEMY_TEST_STAGE`:
 *
 * - `cluster`: a cluster (metadata, `apiAllowedCidrs`) and a daily scheduled
 *   snapshot. Records the statuses seen while it provisions, checks the
 *   attributes against the API, calls the Kubernetes API server with the
 *   kubeconfig's credentials (`/version`, `/api/v1/nodes`), an unchanged
 *   redeploy plans no change, drift detection finds none, lookup by id and
 *   by name.
 * - `updated`: rename, new metadata and `apiAllowedCidrs`, a private network
 *   created (not attached), the schedule set to `weekly`; then a rename out of
 *   band that `Drift.repair` reverts. Attaching the network now (no workers:
 *   the API would answer `202` and drop it) fails with the typed
 *   `KubernetesClusterHasNoWorkers`, and nothing is attached.
 * - `pool`: a node pool of ONE worker; the worker joins the cluster (seen by
 *   the API server).
 * - `networks`: the network attached through `networkIds` now that a worker
 *   is ready: the deploy returns once the API lists it, and the worker has an
 *   address on it; an unchanged redeploy plans no change. Later phases keep it.
 * - `scale-up`: the pool scaled to 2 in place (+ a label); both workers join.
 * - `scale-down`: back to 1; the API server sees one worker.
 * - `pool-removed`: the pool and the snapshot schedule deleted; no worker left.
 * - `rotated`: `rotateCredentials` set: the kubeconfig's old token stops working, the new
 *   one works.
 * - `destroy`: destroys the stack, then checks the account holds none of it.
 * - `status`: prints state, facts and what the account holds.
 *
 * ```sh
 * export BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
 *   BETTERSTACK_TEST_CLOUD=1 BETTERSTACK_TEST_CLOUD_BILLABLE=1 ALCHEMY_TEST_STAGE=k8s
 * for phase in cluster updated pool scale-up scale-down pool-removed rotated destroy; do
 *   BETTERSTACK_TEST_K8S_PHASE=$phase bun run test:live test/Cloud/live/Kubernetes.live.test.ts || break
 * done
 * ```
 *
 * Guard rails: every phase plans first and refuses, before deploying, a plan
 * that would create a cluster outside `cluster`, replace or delete the
 * cluster, or create, replace or delete the node pool outside the phase that
 * should (a row a refused create left without an id may be created again).
 * `cluster` refuses when the account already holds a cluster this state
 * doesn't. The worker server type is `BETTERSTACK_TEST_K8S_NODE_TYPE`
 * (default `AM1`, the cheapest). Facts (ids, names, the statuses seen, the
 * billable tally; never a secret) are kept in `.alchemy/live/k8s-<stage>.json`.
 *
 * Skipped unless live with `BETTERSTACK_TEST_CLOUD_BILLABLE=1` AND the phase
 * variable set, so neither the offline suite nor a plain live run starts it.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { currentFile, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Core from "@alchemy.run/test/Core";
import * as Drift from "alchemy/Drift";
import type * as Plan from "alchemy/Plan";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as BetterStack from "../../../src/index.ts";
import type { BetterStackOpContext } from "../../../src/sdk/protocol.ts";
import * as Cloud from "../../../src/sdk/services/cloud.ts";
import { enabled, mode, name, providers, sdk } from "../../support/index.ts";
import { GuardRefused, stateSummary } from "./shared.ts";

const PHASES = [
  "cluster",
  "updated",
  "pool",
  "networks",
  "scale-up",
  "scale-down",
  "pool-removed",
  "rotated",
  "destroy",
  "status",
] as const;
type Phase = (typeof PHASES)[number];

const requested = process.env.BETTERSTACK_TEST_K8S_PHASE;
const phase = PHASES.find((p) => p === requested);
if (requested !== undefined && requested !== "" && phase === undefined) {
  throw new Error(`BETTERSTACK_TEST_K8S_PHASE=${requested} is not one of ${PHASES.join(", ")}`);
}
const active = mode === "live" && enabled.cloudBillable && phase !== undefined;
const NODE_TYPE = process.env.BETTERSTACK_TEST_K8S_NODE_TYPE || "AM1";

// ---------------------------------------------------------------------------
// The stack
// ---------------------------------------------------------------------------

/** Workers per phase; `undefined`: no node pool in that phase. */
const NODES: Partial<Record<Phase, number>> = {
  pool: 1,
  networks: 1,
  "scale-up": 2,
  "scale-down": 1,
};

/** Phases whose cluster has the network attached (only once a worker can take it). */
const ATTACHED: ReadonlyArray<Phase> = [
  "networks",
  "scale-up",
  "scale-down",
  "pool-removed",
  "rotated",
];

const ALLOWED = ["0.0.0.0/0", "::/0"];
// Adds a documentation range: the in-place change keeps the API server reachable from here.
const ALLOWED_UPDATED = ["0.0.0.0/0", "::/0", "203.0.113.0/24"];

const k8sStack = (p: Phase, attach = ATTACHED.includes(p)) =>
  Effect.gen(function* () {
    const updated = p !== "cluster";
    const network = updated
      ? yield* BetterStack.Cloud.Network("Net", {
          name: name("k8s-net"),
          ipPrefix: "10.95.0.0",
          ipPrefixLength: 24,
        })
      : undefined;
    const cluster = yield* BetterStack.Cloud.KubernetesCluster("Cluster", {
      name: updated ? name("k8s-renamed") : name("k8s"),
      metadata: updated ? { suite: "k8s", phase: "updated" } : { suite: "k8s" },
      apiAllowedCidrs: updated ? ALLOWED_UPDATED : ALLOWED,
      ...(network === undefined || !attach ? {} : { networkIds: [network.id] }),
      ...(p === "rotated" ? { rotateCredentials: "rotation-2" } : {}),
    });
    // `pool-removed` also removes the schedule: its delete is checked while the cluster lives.
    const snapshot =
      p === "pool-removed" || p === "rotated"
        ? undefined
        : yield* BetterStack.Cloud.KubernetesScheduledSnapshot("Snapshots", {
            kubernetesClusterId: cluster.id,
            frequency: updated ? "weekly" : "daily",
          });
    const nodeCount = NODES[p];
    const pool =
      nodeCount === undefined
        ? undefined
        : yield* BetterStack.Cloud.KubernetesNodePool("Pool", {
            kubernetesClusterId: cluster.id,
            name: name("pool"),
            serverType: NODE_TYPE,
            nodeCount,
            labels: p === "scale-up" ? { suite: "k8s", scaled: "yes" } : { suite: "k8s" },
          });
    return { network, cluster, snapshot, pool };
  });

// ---------------------------------------------------------------------------
// Facts (ids, names and observations only: never a secret)
// ---------------------------------------------------------------------------

interface Facts {
  clusterId?: string;
  clusterName?: string;
  poolId?: string;
  networkId?: string;
  snapshotId?: string;
  clusterCreates: number;
  nodeCreates: number;
  observations: Record<string, unknown>;
}

const factsFile = (stage: string) => join(process.cwd(), ".alchemy", "live", `k8s-${stage}.json`);
const readFacts = (file: string): Facts =>
  existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as Facts)
    : { clusterCreates: 0, nodeCreates: 0, observations: {} };
const writeFacts = (file: string, facts: Facts) => {
  mkdirSync(dirname(file), { recursive: true });
  const text = `${JSON.stringify(facts, null, 2)}\n`;
  if (/PRIVATE KEY|client-key-data|token:/.test(text)) {
    throw new Error(`refusing to write a secret to ${file}`);
  }
  writeFileSync(file, text);
};
const observe = (file: string, key: string, value: unknown) => {
  const facts = readFacts(file);
  facts.observations[key] = value;
  writeFacts(file, facts);
  return Effect.logInfo(`[observed] ${key}: ${JSON.stringify(value)}`);
};

// ---------------------------------------------------------------------------
// Out of band: the Better Stack API and the Kubernetes API server
// ---------------------------------------------------------------------------

/** Every item of a paginated list. */
const all = <A, E>(stream: Stream.Stream<A, E, BetterStackOpContext>) =>
  sdk(Stream.runCollect(stream)).pipe(Effect.map((items) => Array.from(items)));

const getCluster = (id: string) =>
  sdk(Cloud.getKubernetesCluster({ id })).pipe(
    Effect.catchTag("NotFound", () => Effect.succeed(undefined)),
  );

const listOurClusters = all(Cloud.listKubernetesCluster.items({})).pipe(
  Effect.map((clusters) =>
    clusters.filter((c) => c.name?.startsWith(name("")) && c.status !== "destroyed"),
  ),
);

const pools = (clusterId: string) =>
  sdk(Cloud.listKubernetesNodePool({ kubernetesClusterId: clusterId })).pipe(
    Effect.map((list) => list.data ?? []),
  );

type Connection = NonNullable<BetterStack.Cloud.KubernetesClusterAttributes["connection"]>;

/** GET a path on the cluster's API server with the kubeconfig's credentials. */
const kube = (connection: Connection, path: string) =>
  Effect.tryPromise(async () => {
    const auth = connection.auth;
    const headers: Record<string, string> = {};
    const tls: Record<string, unknown> = {};
    if (connection.certificateAuthorityData !== undefined) {
      tls.ca = Buffer.from(connection.certificateAuthorityData, "base64").toString("utf8");
    }
    if (connection.insecureSkipTlsVerify) tls.rejectUnauthorized = false;
    if (auth?.kind === "token") headers.Authorization = `Bearer ${Redacted.value(auth.token)}`;
    if (auth?.kind === "client-cert") {
      tls.cert = Buffer.from(auth.certificate, "base64").toString("utf8");
      tls.key = Buffer.from(Redacted.value(auth.key), "base64").toString("utf8");
    }
    const response = await fetch(`${connection.endpoint}${path}`, {
      headers,
      tls,
      signal: AbortSignal.timeout(15_000),
    } as RequestInit);
    const text = await response.text();
    return { status: response.status, body: text };
  });

interface KubeNode {
  metadata: { name: string; labels?: Record<string, string> };
  status?: { conditions?: Array<{ type: string; status: string }>; nodeInfo?: unknown };
}
const nodesOf = (connection: Connection) =>
  kube(connection, "/api/v1/nodes").pipe(
    Effect.flatMap(({ status, body }) =>
      status === 200
        ? Effect.succeed((JSON.parse(body) as { items: KubeNode[] }).items)
        : Effect.fail(new Error(`/api/v1/nodes answered ${status}: ${body.slice(0, 300)}`)),
    ),
  );
const readyNodes = (nodes: ReadonlyArray<KubeNode>) =>
  nodes.filter((n) => n.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True"));

/** Poll the API server until `ok(nodes)` (bounded). */
const waitForNodes = (
  connection: Connection,
  ok: (nodes: ReadonlyArray<KubeNode>) => boolean,
  minutes: number,
) =>
  Effect.gen(function* () {
    const start = Date.now();
    let last: ReadonlyArray<KubeNode> = [];
    while (Date.now() - start < minutes * 60_000) {
      const result = yield* Effect.result(nodesOf(connection));
      if (result._tag === "Success") {
        last = result.success;
        if (ok(last)) return { nodes: last, seconds: Math.round((Date.now() - start) / 1000) };
      }
      yield* Effect.sleep("10 seconds");
    }
    return yield* Effect.fail(
      new Error(
        `nodes did not converge in ${minutes} min; last: ${JSON.stringify(last.map((n) => n.metadata.name))}`,
      ),
    );
  });

/** Every status the cluster passes through while `effect` runs (sampled every 10 s). */
const watchStatuses = <A, E, R>(clusterName: string, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const seen: Array<{ at: number; status: string | undefined; message: unknown }> = [];
    const start = Date.now();
    const sampler = yield* Effect.forkChild(
      Effect.gen(function* () {
        while (true) {
          const clusters = yield* Effect.result(all(Cloud.listKubernetesCluster.items({})));
          if (clusters._tag === "Success") {
            const c = clusters.success.find((x) => x.name === clusterName);
            const last = seen.at(-1);
            if (c !== undefined && (last === undefined || last.status !== c.status)) {
              seen.push({
                at: Math.round((Date.now() - start) / 1000),
                status: c.status,
                message: c.statusMessage,
              });
            }
          }
          yield* Effect.sleep("10 seconds");
        }
      }),
    );
    const result = yield* effect;
    yield* Fiber.interrupt(sampler);
    return { result, seen, seconds: Math.round((Date.now() - start) / 1000) };
  });

// ---------------------------------------------------------------------------
// The plan guard
// ---------------------------------------------------------------------------

const CLUSTER = "BetterStack.Cloud.KubernetesCluster";
const POOL = "BetterStack.Cloud.KubernetesNodePool";

const planNodes = (plan: Plan.Plan) =>
  [
    ...Object.entries(plan.resources),
    ...Object.entries(plan.deletions as Record<string, Plan.Delete | undefined>),
  ].flatMap(([fqn, node]) => {
    if (node === undefined) return [];
    const type =
      (node.resource as { Type?: string } | undefined)?.Type ??
      (node.state as { resourceType?: string } | undefined)?.resourceType;
    return [{ fqn, type, action: node.action as string }];
  });

const guard = (p: Phase, plan: Plan.Plan, rows: ReadonlyArray<{ fqn: string; id: unknown }>) =>
  Effect.suspend(() => {
    const hasId = (fqn: string) =>
      rows.some((r) => r.fqn === fqn && r.id !== undefined && r.id !== null);
    const bad = planNodes(plan).filter(({ fqn, type, action }) => {
      if (action === "noop" || action === "update") return false;
      if (type === CLUSTER) return !(action === "create" && p === "cluster" && !hasId(fqn));
      if (type === POOL) {
        if (action === "create") return p !== "pool";
        if (action === "replace") return hasId(fqn); // a refused create left no worker
        if (action === "delete") return p !== "pool-removed";
        return true;
      }
      return false;
    });
    return bad.length === 0
      ? Effect.logInfo(
          `[${p}] plan: ${planNodes(plan)
            .map((n) => `${n.fqn} ${n.action}`)
            .join(", ")}`,
        )
      : Effect.fail(
          new GuardRefused(
            `phase '${p}' refused before deploying: its plan would ${bad
              .map((b) => `${b.action} ${b.fqn}`)
              .join(", ")}. Nothing was changed.`,
          ),
        );
  });

// ---------------------------------------------------------------------------
// The phases
// ---------------------------------------------------------------------------

const scratch = Core.scratchStack({ providers: providers() }, "kubernetes", currentFile());
const { test } = Test.make({ providers: providers(), state: scratch.state });
const file = factsFile(scratch.stage);

const deploy = (p: Phase) =>
  Effect.gen(function* () {
    const plan = yield* scratch.plan(k8sStack(p));
    yield* guard(p, plan as Plan.Plan, yield* stateSummary(scratch));
    const facts = readFacts(file);
    for (const node of planNodes(plan as Plan.Plan)) {
      if (node.type === CLUSTER && node.action === "create") facts.clusterCreates += 1;
      if (node.type === POOL && (node.action === "create" || node.action === "replace")) {
        facts.nodeCreates += NODES[p] ?? 0;
      }
      if (node.type === POOL && node.action === "update" && p === "scale-up") {
        facts.nodeCreates += 1;
      }
    }
    writeFacts(file, facts);
    return yield* scratch.deploy(k8sStack(p));
  });

/** The state must hold the cluster the facts record. */
const resume = (p: Phase) =>
  Effect.gen(function* () {
    const facts = readFacts(file);
    const row = (yield* stateSummary(scratch)).find((r) => r.fqn === "Cluster");
    if (facts.clusterId === undefined || row === undefined || String(row.id) !== facts.clusterId) {
      return yield* Effect.fail(
        new GuardRefused(
          `phase '${p}' refused: facts record cluster ${facts.clusterId}, state holds ${row?.id}. Run 'cluster' first, or 'status'.`,
        ),
      );
    }
    return facts;
  });

const checkCommon = (deployed: Effect.Success<ReturnType<typeof deploy>>) =>
  Effect.gen(function* () {
    const { cluster } = deployed;
    const live = yield* getCluster(cluster.id);
    expect(live?.status).toEqual("running");
    expect(cluster.name).toEqual(live?.name);
    expect(cluster.endpoint).toEqual(
      `https://${live?.endpoint?.hostname}:${live?.endpoint?.port ?? 6443}`,
    );
    expect(cluster.connection?.endpoint).toEqual(cluster.endpoint);
    const connection = cluster.connection!;
    const version = yield* kube(connection, "/version");
    expect(version.status).toEqual(200);
    return { live: live!, connection, version: JSON.parse(version.body) as unknown };
  });

const runPhase = (p: Phase) =>
  Effect.gen(function* () {
    switch (p) {
      case "cluster": {
        const rows = yield* stateSummary(scratch);
        if (!rows.some((r) => r.fqn === "Cluster" && r.id !== undefined && r.id !== null)) {
          const existing = yield* listOurClusters;
          if (existing.length > 0) {
            return yield* Effect.fail(
              new GuardRefused(
                `phase 'cluster' refused: state holds no cluster, but the account has ${existing.map((c) => `${c.id} (${c.name}, ${c.status})`).join(", ")}.`,
              ),
            );
          }
        }
        const watched = yield* watchStatuses(name("k8s"), deploy(p));
        const deployed = watched.result;
        const { cluster, snapshot } = deployed;
        const facts = readFacts(file);
        facts.clusterId = cluster.id;
        facts.clusterName = cluster.name;
        facts.snapshotId = snapshot?.id;
        writeFacts(file, facts);
        yield* observe(file, "cluster.provisioning", {
          seconds: watched.seconds,
          statuses: watched.seen,
        });
        const { live, connection, version } = yield* checkCommon(deployed);
        // What the API returns, next to what we declare (no secrets in a cluster object).
        yield* observe(file, "cluster.api", live);
        yield* observe(file, "cluster.attributes.keys", Object.keys(cluster).sort());
        yield* observe(file, "cluster.connection", {
          endpoint: connection.endpoint,
          auth: connection.auth?.kind,
          hasCa: connection.certificateAuthorityData !== undefined,
          insecure: connection.insecureSkipTlsVerify ?? false,
        });
        yield* observe(file, "kube./version", version);
        const nodes = yield* nodesOf(connection);
        yield* observe(
          file,
          "kube.nodes(no pool)",
          nodes.map((n) => n.metadata.name),
        );
        expect(cluster.metadata).toEqual({ suite: "k8s" });
        expect(cluster.apiEndpoint?.apiAllowedCidrs).toEqual(ALLOWED);
        expect(snapshot?.frequency).toEqual("daily");
        const schedules = yield* sdk(
          Cloud.listKubernetesScheduledSnapshot({ kubernetesClusterId: cluster.id }),
        );
        yield* observe(file, "snapshot.list", schedules);
        expect((schedules.data ?? []).map((s) => String(s.id))).toEqual([snapshot?.id]);

        // An unchanged redeploy plans no change.
        const again = yield* scratch.plan(k8sStack(p));
        const changes = planNodes(again as Plan.Plan).filter((n) => n.action !== "noop");
        expect(changes).toEqual([]);
        // Drift: nothing changed out of band, so nothing drifted.
        const drift = { name: scratch.name, stage: scratch.stage };
        const detected = yield* Drift.detect(drift).pipe(Effect.provide(scratch.state));
        yield* observe(
          file,
          "drift.detect(unchanged)",
          Object.fromEntries(
            Object.entries(detected.resources).map(([k, v]) => [
              k,
              (v as { action: string }).action,
            ]),
          ),
        );
        // Lookup by id and by name.
        const provider = yield* Provider.findProvider(BetterStack.Cloud.KubernetesCluster);
        const byId = yield* provider.lookup!({ id: cluster.id });
        expect(byId?.id).toEqual(cluster.id);
        expect(byId?.name).toEqual(cluster.name);
        const byName = yield* provider.lookup!({ name: cluster.name! });
        expect(byName?.id).toEqual(cluster.id);
        expect(Redacted.isRedacted(cluster.kubeconfig)).toBe(true);
        return;
      }
      case "updated": {
        const facts = yield* resume(p);
        const deployed = yield* deploy(p);
        const { cluster, snapshot, network } = deployed;
        expect(cluster.id).toEqual(facts.clusterId);
        const { live } = yield* checkCommon(deployed);
        expect(live.name).toEqual(name("k8s-renamed"));
        expect(cluster.metadata).toEqual({ suite: "k8s", phase: "updated" });
        yield* observe(file, "updated.api", live);
        expect(snapshot?.id).toEqual(facts.snapshotId);
        const schedules = yield* sdk(
          Cloud.listKubernetesScheduledSnapshot({ kubernetesClusterId: cluster.id }),
        );
        expect(schedules.data?.find((s) => String(s.id) === snapshot?.id)?.frequency).toEqual(
          "weekly",
        );
        const f = readFacts(file);
        f.networkId = network?.id;
        f.clusterName = cluster.name;
        writeFacts(file, f);
        yield* observe(file, "updated.apiAllowedCidrs", live.endpoint?.apiAllowedCidrs);
        yield* observe(file, "updated.networkIds(no workers)", live.networkIds);
        // Renamed out of band: an unchanged deploy leaves it, drift repair reverts it.
        yield* sdk(Cloud.updateKubernetesCluster({ id: cluster.id, name: name("k8s-by-hand") }));
        const drift = { name: scratch.name, stage: scratch.stage };
        const detected = yield* Drift.detect(drift).pipe(Effect.provide(scratch.state));
        yield* observe(
          file,
          "drift.detect(renamed by hand)",
          Object.fromEntries(
            Object.entries(detected.resources).map(([k, v]) => [
              k,
              (v as { action: string }).action,
            ]),
          ),
        );
        expect(detected.resources.Cluster?.action).toEqual("drifted");
        const repaired = yield* Drift.repair(drift).pipe(Effect.provide(scratch.state));
        expect(repaired.resources.Cluster?.action).toEqual("repaired");
        expect((yield* getCluster(cluster.id))?.name).toEqual(name("k8s-renamed"));
        // No worker yet: attaching the network is refused, typed, before the API drops it.
        const refused = yield* Effect.flip(scratch.deploy(k8sStack(p, true)));
        yield* observe(file, "updated.attachWithoutWorkers", {
          tag: (refused as { _tag?: string })._tag,
          message: (refused as { message?: string }).message,
        });
        expect((refused as { _tag?: string })._tag).toEqual("KubernetesClusterHasNoWorkers");
        expect((yield* getCluster(cluster.id))?.networkIds).toEqual([]);
        // The refused update leaves the cluster's state unsettled: the next plan updates it
        // (and plans its schedule as a replace while the cluster's output is unresolved). A
        // deploy without the network converges, keeping the cluster and its schedule.
        const after = planNodes((yield* scratch.plan(k8sStack(p))) as Plan.Plan);
        yield* observe(file, "updated.planAfterRefusal", after);
        const converged = yield* scratch.deploy(k8sStack(p));
        expect(converged.cluster.id).toEqual(cluster.id);
        yield* observe(file, "updated.snapshotAfterRefusal", {
          before: snapshot?.id,
          after: converged.snapshot?.id,
        });
        const settled = readFacts(file);
        settled.snapshotId = converged.snapshot?.id;
        writeFacts(file, settled);
        expect(
          planNodes((yield* scratch.plan(k8sStack(p))) as Plan.Plan).filter(
            (n) => n.action !== "noop",
          ),
        ).toEqual([]);
        return;
      }
      case "networks": {
        const facts = yield* resume(p);
        const started = Date.now();
        const deployed = yield* deploy(p);
        const seconds = Math.round((Date.now() - started) / 1000);
        const { cluster, network, pool } = deployed;
        expect(cluster.id).toEqual(facts.clusterId);
        const live = (yield* getCluster(cluster.id))!;
        yield* observe(file, "networks.deploySeconds", seconds);
        yield* observe(file, "networks.cluster.api", live);
        // The deploy returned once the API listed the network.
        expect(live.networkIds).toEqual([network!.id]);
        expect(cluster.networkIds).toEqual([network!.id]);
        // ... and the worker has an address on it (bounded: the server's list may lag).
        const livePool = yield* sdk(
          Cloud.getKubernetesNodePool({ kubernetesClusterId: cluster.id, id: pool!.id }),
        );
        const serverId = String(livePool.nodes?.[0]?.serverId);
        let onNet: ReadonlyArray<string> = [];
        for (let i = 0; i < 24 && onNet.length === 0; i++) {
          const ips = yield* all(Cloud.listServerPrivateIp.items({ serverId }));
          onNet = ips.filter((ip) => ip.networkId === network!.id).map((ip) => ip.ipAddress ?? "");
          if (onNet.length === 0) yield* Effect.sleep("5 seconds");
        }
        yield* observe(file, "networks.workerAddress", onNet);
        expect(onNet.length).toEqual(1);
        const again = yield* scratch.plan(k8sStack(p));
        expect(planNodes(again as Plan.Plan).filter((n) => n.action !== "noop")).toEqual([]);
        return;
      }
      case "pool":
      case "scale-up":
      case "scale-down": {
        const facts = yield* resume(p);
        const watched = yield* Effect.gen(function* () {
          const start = Date.now();
          const result = yield* deploy(p);
          return { result, seconds: Math.round((Date.now() - start) / 1000) };
        });
        const { cluster, pool } = watched.result;
        expect(cluster.id).toEqual(facts.clusterId);
        const want = NODES[p]!;
        expect(pool?.nodeCount).toEqual(want);
        if (facts.poolId !== undefined && p !== "pool") expect(pool?.id).toEqual(facts.poolId);
        const f = readFacts(file);
        f.poolId = pool?.id;
        writeFacts(file, f);
        const livePool = yield* sdk(
          Cloud.getKubernetesNodePool({ kubernetesClusterId: cluster.id, id: pool!.id }),
        );
        yield* observe(file, `${p}.deploySeconds`, watched.seconds);
        yield* observe(file, `${p}.pool.api`, livePool);
        const { connection, live } = yield* checkCommon(watched.result);
        yield* observe(file, `${p}.cluster.api`, live);
        const joined = yield* waitForNodes(
          connection,
          (nodes) => readyNodes(nodes).length === want && nodes.length === want,
          p === "scale-down" ? 15 : 20,
        );
        yield* observe(file, `${p}.kube.nodes`, {
          seconds: joined.seconds,
          nodes: joined.nodes.map((n) => ({
            name: n.metadata.name,
            labels: Object.fromEntries(
              Object.entries(n.metadata.labels ?? {}).filter(
                ([k]) => !k.startsWith("kubernetes.io") && !k.startsWith("beta.kubernetes.io"),
              ),
            ),
            nodeInfo: n.status?.nodeInfo,
          })),
        });
        // The pool's workers are servers: visible in the server list?
        const servers = yield* all(Cloud.listServer.items({}));
        yield* observe(
          file,
          `${p}.servers`,
          servers.map((s) => ({ id: s.id, name: s.name, status: s.status, type: s.serverType })),
        );
        // Which networks each worker is on (the cluster's `networkIds` reach the workers).
        const workerNetworks = yield* Effect.forEach(livePool.nodes ?? [], (node) =>
          all(Cloud.listServerPrivateIp.items({ serverId: String(node.serverId) })).pipe(
            Effect.map((ips) => ({
              serverId: node.serverId,
              networks: ips.map((ip) => `${ip.networkId} ${ip.ipAddress}`),
            })),
          ),
        );
        yield* observe(file, `${p}.workerNetworks`, workerNetworks);
        return;
      }
      case "pool-removed": {
        const facts = yield* resume(p);
        const deployed = yield* deploy(p);
        expect(deployed.pool).toBeUndefined();
        const remaining = (yield* pools(facts.clusterId!)).filter((x) => x.status !== "destroyed");
        yield* observe(file, "pool-removed.pools", remaining);
        expect(remaining).toEqual([]);
        const schedules = yield* sdk(
          Cloud.listKubernetesScheduledSnapshot({ kubernetesClusterId: facts.clusterId! }),
        );
        yield* observe(file, "pool-removed.schedules", schedules);
        expect(schedules.data ?? []).toEqual([]);
        const { connection, live } = yield* checkCommon(deployed);
        const gone = yield* waitForNodes(connection, (nodes) => nodes.length === 0, 15);
        yield* observe(file, "pool-removed.kube.nodes", { seconds: gone.seconds });
        // No worker left: the lists read back empty; the kept network plans no change.
        yield* observe(file, "pool-removed.networkIds", live.networkIds);
        const again = yield* scratch.plan(k8sStack(p));
        expect(planNodes(again as Plan.Plan).filter((n) => n.action !== "noop")).toEqual([]);
        return;
      }
      case "rotated": {
        const facts = yield* resume(p);
        // The admin credentials before the rotation, as the API hands them out now.
        const before = yield* sdk(Cloud.kubeconfigKubernetesCluster({ id: facts.clusterId! }));
        const raw = before.kubeconfig!;
        const old = BetterStack.Cloud.connectionOfKubeconfig(
          Redacted.isRedacted(raw) ? raw : Redacted.make(raw),
          undefined,
        );
        expect((yield* kube(old, "/version")).status).toEqual(200);
        const deployed = yield* deploy(p);
        const { cluster } = deployed;
        yield* observe(file, "rotated.kubeconfigRotatedAt", {
          before: before.rotatedAt,
          after: cluster.kubeconfigRotatedAt,
        });
        expect(cluster.kubeconfigRotatedAt).not.toEqual(before.rotatedAt);
        const fresh = yield* kube(cluster.connection!, "/version");
        expect(fresh.status).toEqual(200);
        // The old token is refused (bounded: the API server may take a moment).
        let oldStatus = 0;
        for (let i = 0; i < 12; i++) {
          oldStatus = (yield* kube(old, "/version")).status;
          if (oldStatus === 401) break;
          yield* Effect.sleep("5 seconds");
        }
        yield* observe(file, "rotated.oldTokenStatus", oldStatus);
        expect(oldStatus).toEqual(401);
        // Unchanged value: no second rotation.
        const again = yield* scratch.plan(k8sStack(p));
        expect(planNodes(again as Plan.Plan).filter((n) => n.action !== "noop")).toEqual([]);
        return;
      }
      case "destroy": {
        const facts = readFacts(file);
        yield* scratch.destroy();
        expect(yield* stateSummary(scratch)).toEqual([]);
        if (facts.clusterId !== undefined) {
          const after = yield* getCluster(facts.clusterId);
          yield* observe(file, "destroy.cluster.get", after ?? "NotFound");
          expect(after === undefined || after.status === "destroyed").toBe(true);
        }
        expect(yield* listOurClusters).toEqual([]);
        const servers = yield* all(Cloud.listServer.items({}));
        yield* observe(
          file,
          "destroy.servers",
          servers.map((s) => ({ id: s.id, name: s.name, status: s.status })),
        );
        const networks = yield* all(Cloud.listNetwork.items({}));
        expect(networks.filter((n) => n.name === name("k8s-net"))).toEqual([]);
        const done = readFacts(file);
        writeFacts(file.replace(/\.json$/, ".destroyed.json"), done);
        rmSync(file, { force: true });
        return;
      }
      case "status": {
        const facts = readFacts(file);
        const rows = yield* stateSummary(scratch);
        const clusters = yield* listOurClusters;
        console.log(JSON.stringify({ stage: scratch.stage, facts, rows, clusters }, null, 2));
        return;
      }
    }
  });

const TIMEOUT: Record<Phase, number> = {
  cluster: 50 * 60_000,
  updated: 20 * 60_000,
  pool: 40 * 60_000,
  networks: 20 * 60_000,
  "scale-up": 40 * 60_000,
  "scale-down": 30 * 60_000,
  "pool-removed": 30 * 60_000,
  rotated: 15 * 60_000,
  destroy: 40 * 60_000,
  status: 5 * 60_000,
};

test.skipIf(!active)(
  `kubernetes phase: ${phase ?? "(BETTERSTACK_TEST_K8S_PHASE unset)"}`,
  // No `Effect.ensuring(scratch.destroy())`: a failed phase leaves the cluster to fix and re-run.
  Core.withProviders(runPhase(phase ?? "status"), { providers: providers() }, scratch.name),
  { tags: ["provider:betterstack:cloud", "live"], timeout: TIMEOUT[phase ?? "status"] },
);
