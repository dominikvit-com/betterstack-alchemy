import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as CredsRedacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import { withoutOwner } from "../../src/internal/ownership.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, forFile, mock, mode, name, providers, sdk } from "../support/index.ts";
import { isolated as credsAccount } from "../support/index.ts";

/** Offline: poll every few milliseconds, give up after 2 seconds (the timeout cases rely on it). */
const waits =
  mode === "offline"
    ? Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } })
    : Layer.empty;

const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });
const adopting = Test.make({ providers: providers().pipe(Layer.provide(waits)), adopt: true });

/**
 * A mock account of its own, for a test that turns a knob (`setPolls`,
 * `failNext`): tests in one file run concurrently, and knobs are per account.
 */
const isolated = (tag: string) => {
  const bound = forFile(`${import.meta.path}.${tag}`);
  return {
    ...bound,
    test: Test.make({ providers: bound.providers().pipe(Layer.provide(waits)) }).test,
  };
};
const waitFailed = isolated("wait-failed");
const waitTimeout = isolated("wait-timeout");
const upgradeFails = isolated("upgrade-fails");
const rejected = isolated("rejected");

// A cluster provisions a control plane (and its node pools bill as servers): live runs need
// BETTERSTACK_TEST_CLOUD_BILLABLE=1 (owner's go-ahead only).
const run = test.provider.skipIf(!enabled.cloudBillable);
const offline = test.provider.skipIf(mode !== "offline");
const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 3_600_000 : 60_000,
};
const unit = { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 };

const team = mode === "offline" ? { teamId: "t1" } : {};

/**
 * Offline: give a mock cluster a ready worker (the mock has none of its own),
 * so it applies networks and firewalls as the API does once a node pool has one.
 */
const withWorker = (id: string, ready = true) => {
  if (mode === "offline") {
    mock.update("cloud", "kubernetes_cluster", id, {
      nodes_ready: ready ? 1 : 0,
      nodes_total: ready ? 1 : 0,
    });
  }
};
/** Attachments need a worker: offline seeds one; live (no node pool here) leaves them out. */
const attachable = mode === "offline";

/** The cluster as the API answers it, `undefined` once it is gone (404 or `destroyed`). */
const getCluster = (id: string) =>
  sdk(Cloud.getKubernetesCluster({ id })).pipe(
    Effect.map((cluster) => (cluster.status === "destroyed" ? undefined : cluster)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests for one object: addressed by its id, or a create carrying its name (offline). */
const writes = (id: string, objectName: string) =>
  mode === "offline"
    ? mock
        .requests()
        .filter(
          (r) =>
            r.method !== "GET" &&
            (r.path.includes(`/${id}`) ||
              (r.body as { name?: unknown } | null)?.name === objectName),
        ).length
    : 0;

/** Requests to one operation on one cluster (offline only). */
const calls = (operationId: string, id: string, requests = mock.requests()) =>
  requests.filter((r) => r.operationId === operationId && r.path.includes(`/${id}`)).length;

run(
  "create, no-op, update, upgrade, networks and firewalls, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const clusterName = name("kubernetes");
      const stackOf = (props: {
        version: string;
        apiAllowedCidrs: string[];
        metadata?: Record<string, string>;
        network: boolean;
        firewall: boolean;
      }) =>
        Effect.gen(function* () {
          const network = yield* BetterStack.Cloud.Network("Net", {
            ...team,
            ipPrefix: "10.84.0.0",
            ipPrefixLength: 24,
          });
          const firewall = yield* BetterStack.Cloud.Firewall("Fw", { ...team });
          return yield* BetterStack.Cloud.KubernetesCluster("K8s", {
            ...team,
            name: clusterName,
            version: props.version,
            apiAllowedCidrs: props.apiAllowedCidrs,
            metadata: props.metadata,
            networkIds: props.network ? [network.id] : [],
            firewallIds: props.firewall ? [firewall.id] : [],
          });
        });

      // Create: blocks until running; the API server URL is ready to use. No network yet: a
      // new cluster has no worker (see the refusal test below).
      const created = yield* stack.deploy(
        stackOf({
          version: "1.35",
          apiAllowedCidrs: ["203.0.113.0/24"],
          network: false,
          firewall: false,
        }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.status).toEqual("running");
      expect(created.version).toEqual("1.35");
      expect(created.endpoint).toEqual(
        `https://${created.apiEndpoint?.hostname}:${created.apiEndpoint?.port}`,
      );
      expect(created.endpoint).toMatch(/^https:\/\/.+:\d+$/);
      // The kubeconfig is an attribute, Redacted (see the credentials tests below).
      expect(CredsRedacted.isRedacted(created.kubeconfig)).toEqual(true);
      expect((yield* getCluster(created.id))?.status).toEqual("running");
      if (mode === "offline") {
        expect(calls("get_kubernetes_cluster", created.id)).toBeGreaterThanOrEqual(2);
      }

      // No-op redeploy: no write, though `apiAllowedCidrs` is never read back
      const before = writes(created.id, clusterName);
      yield* stack.deploy(
        stackOf({
          version: "1.35",
          apiAllowedCidrs: ["203.0.113.0/24"],
          network: false,
          firewall: false,
        }),
      );
      expect(writes(created.id, clusterName)).toEqual(before);

      // Update in place: the write-only API ranges and metadata, and (now that a node pool
      // has a worker) the network, waited for until the API lists it.
      withWorker(created.id);
      const updated = yield* stack.deploy(
        stackOf({
          version: "1.35",
          apiAllowedCidrs: ["203.0.113.0/24", "198.51.100.0/24"],
          metadata: { env: "test" },
          network: attachable,
          firewall: false,
        }),
      );
      expect(updated.id).toEqual(created.id);
      if (attachable) {
        expect(updated.networkIds?.length).toEqual(1);
        expect((yield* getCluster(created.id))?.networkIds).toEqual(updated.networkIds);
      }
      expect(withoutOwner((yield* getCluster(created.id))?.metadata)).toEqual({ env: "test" });
      if (mode === "offline") {
        const patch = mock
          .requests()
          .filter(
            (r) =>
              r.operationId === "update_kubernetes_cluster" && r.path.endsWith(`/${created.id}`),
          )
          .at(-1);
        expect(patch).toBeDefined();
        expect((patch!.body as { api_allowed_cidrs?: unknown }).api_allowed_cidrs).toEqual([
          "203.0.113.0/24",
          "198.51.100.0/24",
        ]);
      }

      // Upgrade (waits until running on the new version), attach the firewall, detach the network
      const upgraded = yield* stack.deploy(
        stackOf({
          version: "1.36",
          apiAllowedCidrs: ["203.0.113.0/24", "198.51.100.0/24"],
          metadata: { env: "test" },
          network: false,
          firewall: attachable,
        }),
      );
      expect(upgraded.id).toEqual(created.id);
      expect(upgraded.version).toEqual("1.36");
      expect(upgraded.status).toEqual("running");
      expect((yield* getCluster(created.id))?.version).toEqual("1.36");
      // The end state: the network is detached, the firewall attached.
      expect((yield* getCluster(created.id))?.networkIds ?? []).toEqual([]);
      expect((yield* getCluster(created.id))?.firewallIds?.length).toEqual(attachable ? 1 : 0);
      if (mode === "offline") {
        expect(calls("upgrade_kubernetes_cluster", created.id)).toEqual(1);
        expect(calls("attach_kubernetes_cluster_firewall", created.id)).toEqual(1);
        // Addressed by the network's id in the path.
        expect(
          mock
            .requests()
            .filter(
              (r) =>
                r.operationId === "detach_kubernetes_cluster_network" &&
                r.path ===
                  `/v1/kubernetes-clusters/${created.id}/networks/${updated.networkIds![0]}`,
            ).length,
        ).toEqual(1);
      }

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.KubernetesCluster);
      expect((yield* provider.list()).map((cluster) => cluster.id)).toContain(created.id);
      const found = yield* provider.lookup!({ id: created.id });
      expect(found?.name).toEqual(clusterName);
      expect(found?.endpoint).toEqual(created.endpoint);

      // Delete: the cluster keeps answering `destroyed` for a while; that is gone.
      yield* stack.destroy();
      expect(yield* getCluster(created.id)).toBeUndefined();
    }),
  options,
);

offline(
  "podCidr replaces the cluster; an explicit name is freed first",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const clusterName = name("kubernetes-replace");
      const first = yield* stack.deploy(
        BetterStack.Cloud.KubernetesCluster("K8s", {
          ...team,
          name: clusterName,
          podCidr: "10.42.0.0/16",
        }),
      );
      const second = yield* stack.deploy(
        BetterStack.Cloud.KubernetesCluster("K8s", {
          ...team,
          name: clusterName,
          podCidr: "10.100.0.0/16",
        }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.podCidr).toEqual("10.100.0.0/16");
      expect(yield* getCluster(first.id)).toBeUndefined();
      const order = mock
        .requests()
        .filter(
          (r) =>
            (r.operationId === "create_kubernetes_cluster" &&
              (r.body as { name?: string }).name === clusterName) ||
            (r.operationId === "delete_kubernetes_cluster" && r.path.endsWith(`/${first.id}`)),
        )
        .map((r) => r.operationId);
      expect(order).toEqual([
        "create_kubernetes_cluster",
        "delete_kubernetes_cluster",
        "create_kubernetes_cluster",
      ]);
      yield* stack.destroy();
      expect(yield* getCluster(second.id)).toBeUndefined();
    }),
  unit,
);

run(
  "a generated name; a cluster deleted out of band (still answering destroyed) is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Cloud.KubernetesCluster("K8s", { ...team, metadata: { a: "1" } }),
      );
      expect(first.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      yield* sdk(Cloud.deleteKubernetesCluster({ id: first.id }));
      // The delete is asynchronous (202): reads until it answers `destroyed` (or 404).
      yield* sdk(Cloud.getKubernetesCluster({ id: first.id })).pipe(
        Effect.repeat({ until: (o) => o.status === "destroyed", times: 5 }),
        Effect.catchTag("NotFound", () => Effect.void),
      );
      expect((yield* sdk(Cloud.getKubernetesCluster({ id: first.id }))).status).toEqual(
        "destroyed",
      );
      const again = yield* stack.deploy(
        BetterStack.Cloud.KubernetesCluster("K8s", { ...team, metadata: { a: "2" } }),
      );
      expect(again.id).not.toEqual(first.id);
      expect(again.name).toEqual(first.name);
      expect(withoutOwner((yield* getCluster(again.id))?.metadata)).toEqual({ a: "2" });
      yield* stack.destroy();
      expect(yield* getCluster(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloudBillable)(
  "an existing cluster with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const clusterName = name("kubernetes-adopt");
      const outside = yield* sdk(
        Cloud.createKubernetesCluster({
          ...team,
          name: clusterName,
        } as Cloud.CreateKubernetesClusterRequest),
      );
      const id = String(outside.id);
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.KubernetesCluster("K8s", {
          ...team,
          name: clusterName,
          metadata: { owner: "stack" },
        }),
      );
      expect(adopted.id).toEqual(id);
      expect(adopted.status).toEqual("running");
      expect(withoutOwner((yield* getCluster(id))?.metadata)).toEqual({ owner: "stack" });
      yield* stack.destroy();
      expect(yield* getCluster(id)).toBeUndefined();
    }),
  options,
);

rejected.test.provider.skipIf(!enabled.cloudBillable)(
  "overlapping ranges are refused with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The manual spec can't say "ranges must not overlap", so offline the mock is told to.
      if (mode === "offline") {
        rejected.mock.failNext({ operationId: "create_kubernetes_cluster" }, { status: 422 });
      }
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.KubernetesCluster("Bad", {
            ...team,
            podCidr: "10.42.0.0/16",
            serviceCidr: "10.42.0.0/16",
          }),
        ),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

waitFailed.test.provider.skipIf(mode !== "offline")(
  "a create that ends failed is a typed WaitFailed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const clusterName = name("kubernetes-failed");
      waitFailed.mock.setPolls({ create_kubernetes_cluster: 100_000 });
      const fiber = yield* Effect.forkChild(
        Effect.flip(
          stack.deploy(
            BetterStack.Cloud.KubernetesCluster("Failing", { ...team, name: clusterName }),
          ),
        ),
      );
      const record = yield* Effect.gen(function* () {
        for (let i = 0; i < 200; i++) {
          const found = waitFailed.mock
            .all("cloud", "kubernetes_cluster")
            .find((r) => r.attributes.name === clusterName);
          if (found !== undefined) return found;
          yield* Effect.sleep("5 millis");
        }
        return yield* Effect.die(new Error("the create never reached the mock"));
      });
      waitFailed.mock.update("cloud", "kubernetes_cluster", record.id, {
        status: "failed",
        status_message: "the control plane did not boot",
      });
      const error = yield* Fiber.join(fiber);
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { phase?: string }).phase).toEqual("create");
      yield* stack.destroy();
    }),
  unit,
);

waitTimeout.test.provider.skipIf(mode !== "offline")(
  "a create that never settles is a typed WaitTimeout",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      waitTimeout.mock.setPolls({ create_kubernetes_cluster: 100_000 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.KubernetesCluster("Slow", {
            ...team,
            name: name("kubernetes-slow"),
          }),
        ),
      );
      expect(error._tag).toEqual("WaitTimeout");
      expect((error as { phase?: string }).phase).toEqual("create");
      yield* stack.destroy();
    }),
  unit,
);

upgradeFails.test.provider.skipIf(mode !== "offline")(
  "an upgrade that ends degraded is a typed WaitFailed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const clusterName = name("kubernetes-upgrade-fails");
      const created = yield* stack.deploy(
        BetterStack.Cloud.KubernetesCluster("K8s", { ...team, name: clusterName, version: "1.35" }),
      );
      upgradeFails.mock.setPolls({ upgrade_kubernetes_cluster: 100_000 });
      const fiber = yield* Effect.forkChild(
        Effect.flip(
          stack.deploy(
            BetterStack.Cloud.KubernetesCluster("K8s", {
              ...team,
              name: clusterName,
              version: "1.36",
            }),
          ),
        ),
      );
      const upgrades = () =>
        calls("upgrade_kubernetes_cluster", created.id, upgradeFails.mock.requests());
      yield* Effect.gen(function* () {
        for (let i = 0; i < 200 && upgrades() === 0; i++) yield* Effect.sleep("5 millis");
      });
      expect(upgrades()).toEqual(1);
      upgradeFails.mock.update("cloud", "kubernetes_cluster", created.id, {
        status: "degraded",
        status_message: "a worker did not rejoin",
      });
      const error = yield* Fiber.join(fiber);
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { phase?: string }).phase).toEqual("version");
      yield* stack.destroy();
    }),
  unit,
);

offline(
  "the documentation examples plan",
  (stack) =>
    Effect.gen(function* () {
      const examples = [
        Effect.gen(function* () {
          const cluster = yield* BetterStack.Cloud.KubernetesCluster("k8s", {
            apiAllowedCidrs: ["203.0.113.0/24"],
          });
          yield* BetterStack.Cloud.KubernetesNodePool("workers", {
            kubernetesClusterId: cluster.id,
            serverType: "AM4",
            nodeCount: 2,
          });
        }),
        Effect.gen(function* () {
          const network = yield* BetterStack.Cloud.Network("private", {
            ipPrefix: "10.0.0.0",
            ipPrefixLength: 24,
          });
          yield* BetterStack.Cloud.KubernetesCluster("platform", {
            name: "platform",
            version: "1.36",
            podCidr: "10.100.0.0/16",
            serviceCidr: "10.101.0.0/16",
            networkIds: [network.id],
          });
        }),
      ];
      const plans = [];
      for (const example of examples) plans.push(yield* stack.plan(example));
      expect(plans.map((plan) => Object.keys(plan.resources).sort())).toEqual([
        ["k8s", "workers"],
        ["platform", "private"],
      ]);
      // The JSDoc lookup example, type-checked only: a lookup resolves during a deploy
      // (see the list and lookup cases above), and this id doesn't exist.
      void BetterStack.Cloud.KubernetesCluster.lookup({ id: "42" });
    }),
  unit,
);

// ---------------------------------------------------------------------------
// Credentials: the connection attributes from the credentials endpoint
// ---------------------------------------------------------------------------

/** A secret as the SDK answers it (`Redacted` or a string), in clear, for comparison only. */
const credsReveal = (value: unknown): unknown =>
  CredsRedacted.isRedacted(value) ? CredsRedacted.value(value) : value;

/** A stack holding the resource under test, logical id `Creds` (with its parent, if any). */
const credsStack = (suffix: string, extra: Record<string, unknown> = {}) =>
  BetterStack.Cloud.KubernetesCluster("Creds", {
    ...team,
    name: name(`kubernetes-creds-${suffix}`),
    ...extra,
  });

/** The live credentials of `target`, through the SDK. */
const credsOf = (target: any) => sdk(Cloud.kubeconfigKubernetesCluster({ id: target.id }));

/** The secret attributes and the credentials member each one carries. */
const credsSecrets = (attrs: any, live: any): ReadonlyArray<[string, unknown, unknown]> => [
  ["kubeconfig", attrs.kubeconfig, live.kubeconfig],
  [
    "connection.auth.token",
    attrs.connection?.auth?.kind === "token" ? attrs.connection.auth.token : undefined,
    live.kubeconfig === undefined
      ? undefined
      : String(credsReveal(live.kubeconfig)).match(/^\s*token:\s*(\S+)\s*$/m)?.[1],
  ],
];

/** The plain attributes and the credentials member each one carries. */
const credsPlain = (attrs: any, live: any): ReadonlyArray<[string, unknown, unknown]> => [
  ["connection.endpoint", attrs.connection?.endpoint, live.server],
  [
    "connection.auth.kind",
    attrs.connection?.auth?.kind,
    live.server === undefined ? undefined : "token",
  ],
];

/** Write requests against the object since `mark` (offline only). */
const credsCalls = (account: { mock: typeof mock }, path: string, mark: number) =>
  account.mock
    .requests({ since: mark, writes: true })
    .filter((r) => r.path === path || r.path.startsWith(`${path}/`))
    .map((r) => r.operationId);

run(
  "credentials: attributes match the API after create, secrets Redacted and never serialized",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(credsStack("attrs"));
      const live = yield* credsOf(created);
      const json = JSON.stringify(created);
      for (const [key, attr, value] of credsSecrets(created, live)) {
        // Present, Redacted, the API's value, and nowhere in the serialized attributes.
        expect([key, CredsRedacted.isRedacted(attr)]).toEqual([key, true]);
        expect([key, credsReveal(attr)]).toEqual([key, credsReveal(value)]);
        expect(String(credsReveal(value)).length).toBeGreaterThan(0);
        expect(json).not.toContain(String(credsReveal(value)));
        expect(String(attr)).not.toContain(String(credsReveal(value)));
      }
      for (const [key, attr, value] of credsPlain(created, live)) {
        expect([key, attr]).toEqual([key, value]);
      }
      // A redeploy with the same props makes no write and plans nothing.
      const mark = mode === "offline" ? mock.mark() : 0;
      const again = yield* stack.deploy(credsStack("attrs"));
      if (mode === "offline") {
        expect(mock.requests({ since: mark, writes: true })).toEqual([]);
      }
      // The secrets survive the state round trip still Redacted.
      for (const [key, attr] of credsSecrets(again, live)) {
        expect([key, CredsRedacted.isRedacted(attr)]).toEqual([key, true]);
      }
      const plan = yield* stack.plan(credsStack("attrs"));
      expect((plan.resources as Record<string, { action?: string }>).Creds?.action).toEqual("noop");
      yield* stack.destroy();
    }),
  options,
);

run(
  "credentials: a rotation made elsewhere is read on the next deploy, without a replace",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(credsStack("elsewhere"));
      const before = credsReveal(credsSecrets(created, {})[0]![1]);
      // Rotated in the console / CLI: the props didn't change.
      yield* sdk(Cloud.rotateKubernetesClusterKubeconfig({ id: created.id }));
      const plan = yield* stack.plan(credsStack("elsewhere"));
      expect((plan.resources as Record<string, { action?: string }>).Creds?.action).toEqual(
        "update",
      );
      const mark = mode === "offline" ? mock.mark() : 0;
      const after = yield* stack.deploy(credsStack("elsewhere"));
      expect(after.id).toEqual(created.id);
      const live = yield* credsOf(after);
      const [, attr, value] = credsSecrets(after, live)[0]!;
      expect(credsReveal(attr)).toEqual(credsReveal(value));
      expect(credsReveal(attr)).not.toEqual(before);
      if (mode === "offline") {
        // Only reads: nothing created, deleted or rotated by the deploy.
        expect(mock.requests({ since: mark, writes: true })).toEqual([]);
      }
      expect(
        (
          (yield* stack.plan(credsStack("elsewhere"))).resources as Record<
            string,
            { action?: string }
          >
        ).Creds?.action,
      ).toEqual("noop");
      yield* stack.destroy();
    }),
  options,
);

run(
  "credentials: rotateCredentials rotates once per new value, never on create",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const mark = mode === "offline" ? mock.mark() : 0;
      const created = yield* stack.deploy(credsStack("keeper", { rotateCredentials: "v1" }));
      const path = `/v1/kubernetes-clusters/${created.id}`;
      const rotations = () =>
        mode === "offline"
          ? credsCalls({ mock }, path, mark).filter(
              (op) => op === "rotate_kubernetes_cluster_kubeconfig",
            ).length
          : undefined;
      if (mode === "offline") expect(rotations()).toEqual(0);
      const first = credsReveal(credsSecrets(created, {})[0]![1]);
      const rotated = yield* stack.deploy(credsStack("keeper", { rotateCredentials: "v2" }));
      if (mode === "offline") expect(rotations()).toEqual(1);
      expect(rotated.id).toEqual(created.id);
      const live = yield* credsOf(rotated);
      const [, attr, value] = credsSecrets(rotated, live)[0]!;
      expect(credsReveal(attr)).toEqual(credsReveal(value));
      expect(credsReveal(attr)).not.toEqual(first);
      // The attributes carry the rotation's time, not the one of the cluster read before it.
      expect(rotated.kubeconfigRotatedAt).toEqual(live.rotatedAt);
      expect(rotated.kubeconfigRotatedAt).not.toEqual(created.kubeconfigRotatedAt);
      // Same value again, then the prop left out: no further rotation.
      yield* stack.deploy(credsStack("keeper", { rotateCredentials: "v2" }));
      yield* stack.deploy(credsStack("keeper"));
      if (mode === "offline") expect(rotations()).toEqual(1);
      yield* stack.destroy();
    }),
  options,
);

const credsBusy = credsAccount("creds-busy");
const credsBusyTest = Test.make({
  providers: credsBusy.providers().pipe(Layer.provide(waits)),
}).test;

credsBusyTest.provider.skipIf(mode !== "offline")(
  "credentials: a typed not-ready 409 is retried; a destroyed one is not; a read keeps the previous ones",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Not ready twice (`kubeconfig_not_ready`), then served: the deploy succeeds.
      credsBusy.mock.failNext(
        { operationId: "kubeconfig_kubernetes_cluster" },
        {
          status: 409,
          body: { error: { code: "kubeconfig_not_ready", message: "Not ready." } },
          times: 2,
        },
      );
      const created = yield* stack.deploy(credsStack("busy"));
      const path = `/v1/kubernetes-clusters/${created.id}`;
      const fetches = () =>
        credsBusy.mock
          .requests({ operationId: "kubeconfig_kubernetes_cluster" })
          .filter((r) => r.path.startsWith(path)).length;
      expect(fetches()).toEqual(3);
      expect(CredsRedacted.isRedacted(credsSecrets(created, {})[0]![1])).toEqual(true);

      // A read while the credentials are refused (an object being destroyed) keeps the previous ones.
      credsBusy.mock.failNext(
        { operationId: "kubeconfig_kubernetes_cluster" },
        {
          // A deleted cluster: the kubeconfig page's 404 (its only 409 means "not ready yet").
          status: 404,
          body: { error: { code: "not_found", message: "Destroyed." } },
        },
      );
      const provider = yield* Provider.findProvider(BetterStack.Cloud.KubernetesCluster);
      const read = (yield* provider.read!({
        id: "Creds",
        instanceId: "creds",
        olds: {},
        output: created,
      } as any)) as any;
      expect(read?.id).toEqual(created.id);
      expect(credsReveal(credsSecrets(read, {})[0]![1])).toEqual(
        credsReveal(credsSecrets(created, {})[0]![1]),
      );

      // A deploy that needs them fails on the 404 at once (not retried).
      const before = fetches();
      credsBusy.mock.failNext(
        { operationId: "kubeconfig_kubernetes_cluster" },
        {
          // A deleted cluster: the kubeconfig page's 404 (its only 409 means "not ready yet").
          status: 404,
          body: { error: { code: "not_found", message: "Destroyed." } },
        },
      );
      const error = yield* Effect.flip(
        stack.deploy(credsStack("busy", { metadata: { round: "2" } })),
      );
      expect(error._tag).toEqual("NotFound");
      expect(fetches()).toEqual(before + 1);
      // Its message carries no secret.
      expect(String((error as { message?: string }).message)).not.toContain(
        String(credsReveal(credsSecrets(created, {})[0]![1])),
      );

      // Destroy needs no credentials: it succeeds while they are refused.
      credsBusy.mock.failNext(
        { operationId: "kubeconfig_kubernetes_cluster" },
        {
          // A deleted cluster: the kubeconfig page's 404 (its only 409 means "not ready yet").
          status: 404,
          body: { error: { code: "not_found", message: "Destroyed." } },
          times: 5,
        },
      );
      yield* stack.destroy();
    }),
  options,
);

offline(
  "networks and firewalls need a ready worker: refused, typed, without one; waited for with one",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const firewall = (suffix: string) =>
        sdk(Cloud.createFirewall({ ...team, name: name(`k8s-empty-fw-${suffix}`) })).pipe(
          Effect.map((f) => String(f.id)),
        );
      const [fwA, fwB] = [yield* firewall("a"), yield* firewall("b")];
      const props = { ...team, name: name("k8s-empty") };
      const actions = (since: number) =>
        mock
          .requests({ since, writes: true })
          .filter((r) => (r.operationId ?? "").endsWith("_kubernetes_cluster_firewall"))
          .map((r) => [r.method, r.path]);

      // A create with a firewall (no worker can exist yet) is refused before anything is created.
      const creating = mock.mark();
      const refused = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.KubernetesCluster("Empty", { ...props, firewallIds: [fwA] }),
        ),
      );
      expect(refused._tag).toEqual("KubernetesClusterHasNoWorkers");
      expect((refused as BetterStack.Cloud.KubernetesClusterHasNoWorkers).ids).toEqual([fwA]);
      expect(
        (refused as BetterStack.Cloud.KubernetesClusterHasNoWorkers).clusterId,
      ).toBeUndefined();
      expect(
        mock
          .requests({ since: creating, writes: true })
          .filter((r) => (r.operationId ?? "").includes("kubernetes_cluster")),
      ).toEqual([]);

      // Created without it; still no worker: attaching it is refused, nothing is sent.
      const created = yield* stack.deploy(BetterStack.Cloud.KubernetesCluster("Empty", props));
      const early = mock.mark();
      const noWorker = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.KubernetesCluster("Empty", { ...props, firewallIds: [fwA] }),
        ),
      );
      expect(noWorker._tag).toEqual("KubernetesClusterHasNoWorkers");
      expect((noWorker as BetterStack.Cloud.KubernetesClusterHasNoWorkers).clusterId).toEqual(
        created.id,
      );
      expect(actions(early)).toEqual([]);
      // What the API does with such a request: `202`, and nothing attached.
      yield* sdk(Cloud.attachKubernetesClusterFirewall({ id: created.id, firewallId: fwA }));
      expect((yield* getCluster(created.id))?.firewallIds).toEqual([]);

      // With a ready worker: attached, and the deploy returns once the API lists it.
      withWorker(created.id);
      const attached = yield* stack.deploy(
        BetterStack.Cloud.KubernetesCluster("Empty", { ...props, firewallIds: [fwA] }),
      );
      expect(attached.firewallIds).toEqual([fwA]);
      expect((yield* getCluster(created.id))?.firewallIds).toEqual([fwA]);

      // The workers go (the lists read back empty): the kept firewall plans and sends nothing.
      withWorker(created.id, false);
      mock.update("cloud", "kubernetes_cluster", created.id, { firewall_ids: [] });
      const kept = mock.mark();
      yield* stack.deploy(
        BetterStack.Cloud.KubernetesCluster("Empty", {
          ...props,
          firewallIds: [fwA],
          metadata: { round: "2" },
        }),
      );
      expect(actions(kept)).toEqual([]);
      // A swap without a worker is refused before the detach (nothing half-done).
      const swapEarly = mock.mark();
      const swapRefused = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.KubernetesCluster("Empty", {
            ...props,
            firewallIds: [fwB],
            metadata: { round: "2" },
          }),
        ),
      );
      expect(swapRefused._tag).toEqual("KubernetesClusterHasNoWorkers");
      expect(actions(swapEarly)).toEqual([]);

      // With a worker again, a swap detaches the previous firewall before attaching the new one.
      withWorker(created.id);
      mock.update("cloud", "kubernetes_cluster", created.id, { firewall_ids: [fwA] });
      const swap = mock.mark();
      const swapped = yield* stack.deploy(
        BetterStack.Cloud.KubernetesCluster("Empty", {
          ...props,
          firewallIds: [fwB],
          metadata: { round: "2" },
        }),
      );
      expect(actions(swap)).toEqual([
        ["DELETE", `/v1/kubernetes-clusters/${created.id}/firewalls/${fwA}`],
        ["POST", `/v1/kubernetes-clusters/${created.id}/firewalls`],
      ]);
      expect(swapped.firewallIds).toEqual([fwB]);
      yield* stack.destroy();
    }),
  unit,
);

const gone = credsAccount("gone");
const goneTest = Test.make({ providers: gone.providers().pipe(Layer.provide(waits)) }).test;

goneTest.provider.skipIf(mode !== "offline")(
  "a cluster already destroyed out of band is not deleted again (its delete would answer 409)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(
        BetterStack.Cloud.KubernetesCluster("Gone", { ...team, name: name("kubernetes-gone") }),
      );
      yield* gone.sdk(Cloud.deleteKubernetesCluster({ id: created.id }));
      // The delete is asynchronous (202): reads until it answers `destroyed` (or 404).
      yield* gone.sdk(Cloud.getKubernetesCluster({ id: created.id })).pipe(
        Effect.repeat({ until: (o) => o.status === "destroyed", times: 5 }),
        Effect.catchTag("NotFound", () => Effect.void),
      );
      // Any delete now answers what the API answers for a destroyed object.
      gone.mock.failNext(
        { operationId: "delete_kubernetes_cluster" },
        {
          status: 409,
          body: { error: { code: "conflict", message: "Already destroyed." } },
          times: 5,
        },
      );
      const mark = gone.mock.mark();
      yield* stack.destroy();
      const deletes = gone.mock
        .requests({ operationId: "delete_kubernetes_cluster", since: mark })
        .filter((r) => r.path.endsWith(`/${created.id}`));
      expect(deletes).toHaveLength(0);
    }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 30_000 },
);
