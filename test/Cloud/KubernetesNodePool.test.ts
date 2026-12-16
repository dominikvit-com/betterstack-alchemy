import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, forFile, mock, mode, name, providers, sdk } from "../support/index.ts";

/** Offline: poll every few milliseconds, give up after 2 seconds (the timeout cases rely on it). */
const waits =
  mode === "offline"
    ? Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } })
    : Layer.empty;

const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });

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
const updateFails = isolated("update-fails");
const rejected = isolated("rejected");
const updateTimeout = isolated("update-timeout");

// Node pools are servers, billed: live runs need BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(!enabled.cloudBillable);
const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 3_600_000 : 60_000,
};
const unit = { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 };

const team = mode === "offline" ? { teamId: "t1" } : {};

/** The node pool as the API answers it, `undefined` once it is gone (404 or `destroyed`). */
const getPool = (kubernetesClusterId: string, id: string) =>
  sdk(Cloud.getKubernetesNodePool({ kubernetesClusterId, id })).pipe(
    Effect.map((pool) => (pool.status === "destroyed" ? undefined : pool)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Requests to one node pool operation in one cluster (offline only). */
const poolCalls = (operationId: string, clusterId: string, requests = mock.requests()) =>
  requests.filter(
    (r) => r.operationId === operationId && r.path.includes(`/kubernetes-clusters/${clusterId}/`),
  );

/** A cluster and one node pool on it. */
const poolStack = (
  suffix: string,
  props: Omit<BetterStack.Cloud.KubernetesNodePoolProps, "kubernetesClusterId">,
) =>
  Effect.gen(function* () {
    const cluster = yield* BetterStack.Cloud.KubernetesCluster("K8s", {
      ...team,
      name: name(`kubernetes-pool-${suffix}`),
    });
    const pool = yield* BetterStack.Cloud.KubernetesNodePool("Workers", {
      kubernetesClusterId: cluster.id,
      ...props,
    });
    return { cluster, pool };
  });

run(
  "create, no-op, scale (waits), list, lookup, replace keeping the name, delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create: blocks until active
      const { cluster, pool } = yield* stack.deploy(
        poolStack("main", {
          name: "workers",
          serverType: "AM4",
          nodeCount: 1,
          labels: { tier: "backend" },
        }),
      );
      expect(pool.id).toEqual(expect.any(String));
      expect(pool.kubernetesClusterId).toEqual(cluster.id);
      expect(pool.name).toEqual("workers");
      expect(pool.status).toEqual("active");
      expect((yield* getPool(cluster.id, pool.id))?.labels).toEqual({ tier: "backend" });

      // No-op redeploy: no write reaches the API
      const before = mode === "offline" ? mock.requests().filter((r) => r.method !== "GET") : [];
      yield* stack.deploy(
        poolStack("main", {
          name: "workers",
          serverType: "AM4",
          nodeCount: 1,
          labels: { tier: "backend" },
        }),
      );
      if (mode === "offline") {
        const after = mock.requests().filter((r) => r.method !== "GET");
        expect(
          after
            .slice(before.length)
            .filter((r) => r.path.includes(`/kubernetes-clusters/${cluster.id}`)),
        ).toEqual([]);
      }

      // Scale in place: the update waits until the pool is active again
      const mark = mode === "offline" ? mock.mark() : 0;
      const scaled = yield* stack.deploy(
        poolStack("main", {
          name: "workers",
          serverType: "AM4",
          nodeCount: 3,
          labels: { tier: "backend" },
          taints: [{ key: "dedicated", value: "backend", effect: "NoSchedule" }],
        }),
      );
      expect(scaled.pool.id).toEqual(pool.id);
      expect(scaled.pool.status).toEqual("active");
      expect(scaled.pool.nodeCount).toEqual(3);
      expect((yield* getPool(cluster.id, pool.id))?.taints).toEqual([
        { key: "dedicated", value: "backend", effect: "NoSchedule" },
      ]);
      if (mode === "offline") {
        const since = mock.requests({ since: mark });
        expect(poolCalls("update_kubernetes_node_pool", cluster.id, since).length).toEqual(1);
        // At least one read answered the in-progress status before `active`.
        expect(
          poolCalls("get_kubernetes_node_pool", cluster.id, since).length,
        ).toBeGreaterThanOrEqual(2);
      }

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.KubernetesNodePool);
      expect((yield* provider.list()).map((p) => `${p.kubernetesClusterId}/${p.id}`)).toContain(
        `${cluster.id}/${pool.id}`,
      );
      const found = yield* provider.lookup!({ kubernetesClusterId: cluster.id, id: pool.id });
      expect(found?.name).toEqual("workers");

      // Replace via serverType, keeping the name: delete first, then retry the create while
      // the name stays reserved (the mock keeps it for one create).
      const replaced = yield* stack.deploy(
        poolStack("main", {
          name: "workers",
          serverType: "AM8",
          nodeCount: 3,
          labels: { tier: "backend" },
          taints: [{ key: "dedicated", value: "backend", effect: "NoSchedule" }],
        }),
      );
      expect(replaced.pool.name).toEqual("workers");
      expect(replaced.pool.serverType).toEqual("AM8");
      expect(replaced.pool.status).toEqual("active");
      expect((yield* getPool(cluster.id, replaced.pool.id))?.serverType).toEqual("AM8");
      if (mode === "offline") {
        const writes = mock
          .requests()
          .filter(
            (r) =>
              r.path.includes(`/kubernetes-clusters/${cluster.id}/node-pools`) &&
              (r.operationId === "create_kubernetes_node_pool" ||
                r.operationId === "delete_kubernetes_node_pool"),
          )
          .map((r) => `${r.operationId} ${r.status}`);
        // Statuses per the API reference: async create and delete answer 202.
        expect(writes).toEqual([
          "create_kubernetes_node_pool 202",
          "delete_kubernetes_node_pool 202",
          "create_kubernetes_node_pool 422",
          "create_kubernetes_node_pool 202",
        ]);
      }

      // Delete
      yield* stack.destroy();
      expect(yield* getPool(cluster.id, replaced.pool.id)).toBeUndefined();
    }),
  options,
);

run(
  "a generated name is replaced create-before-delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        poolStack("generated", { serverType: "AM4", nodeCount: 1 }),
      );
      expect(first.pool.name).toMatch(/^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$/);
      const second = yield* stack.deploy(
        poolStack("generated", { serverType: "AM8", nodeCount: 1 }),
      );
      expect(second.pool.name).not.toEqual(first.pool.name);
      expect(yield* getPool(first.cluster.id, first.pool.id)).toBeUndefined();
      expect((yield* getPool(second.cluster.id, second.pool.id))?.serverType).toEqual("AM8");
      yield* stack.destroy();
      expect(yield* getPool(second.cluster.id, second.pool.id)).toBeUndefined();
    }),
  options,
);

run(
  "a node pool deleted out of band (still answering destroyed) is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(poolStack("oob", { serverType: "AM4", nodeCount: 1 }));
      yield* sdk(
        Cloud.deleteKubernetesNodePool({
          kubernetesClusterId: first.cluster.id,
          id: first.pool.id,
        }),
      );
      // The delete is asynchronous (202): reads until it answers `destroyed` (or 404).
      yield* sdk(
        Cloud.getKubernetesNodePool({ kubernetesClusterId: first.cluster.id, id: first.pool.id }),
      ).pipe(
        Effect.repeat({ until: (o) => o.status === "destroyed", times: 5 }),
        Effect.catchTag("NotFound", () => Effect.void),
      );
      expect(
        (yield* sdk(
          Cloud.getKubernetesNodePool({ kubernetesClusterId: first.cluster.id, id: first.pool.id }),
        )).status,
      ).toEqual("destroyed");
      // The generated name was freed by the out-of-band delete, so the create retries past it.
      const again = yield* stack.deploy(poolStack("oob", { serverType: "AM4", nodeCount: 2 }));
      expect(again.pool.id).not.toEqual(first.pool.id);
      expect((yield* getPool(again.cluster.id, again.pool.id))?.nodeCount).toEqual(2);
      yield* stack.destroy();
      expect(yield* getPool(again.cluster.id, again.pool.id)).toBeUndefined();
    }),
  options,
);

run(
  "a node pool is gone with its cluster",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { cluster, pool } = yield* stack.deploy(
        poolStack("parent", { serverType: "AM4", nodeCount: 1 }),
      );
      yield* sdk(Cloud.deleteKubernetesCluster({ id: cluster.id }));
      expect(yield* getPool(cluster.id, pool.id)).toBeUndefined();
      yield* stack.destroy();
    }),
  options,
);

rejected.test.provider.skipIf(!enabled.cloudBillable)(
  "too many workers are refused with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          Effect.gen(function* () {
            const cluster = yield* BetterStack.Cloud.KubernetesCluster("K8s", {
              ...team,
              name: name("kubernetes-pool-rejected"),
            });
            // The manual spec has no range for nodeCount, so offline the mock is told to refuse it.
            if (mode === "offline") {
              rejected.mock.failNext(
                { operationId: "create_kubernetes_node_pool" },
                { status: 422 },
              );
            }
            return yield* BetterStack.Cloud.KubernetesNodePool("Workers", {
              kubernetesClusterId: cluster.id,
              serverType: "AM4",
              nodeCount: 500,
            });
          }),
        ),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

updateFails.test.provider.skipIf(mode !== "offline")(
  "a scale that ends with the pool being deleted is a typed WaitFailed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { cluster, pool } = yield* stack.deploy(
        poolStack("update-fails", { serverType: "AM4", nodeCount: 1 }),
      );
      updateFails.mock.setPolls({ update_kubernetes_node_pool: 100_000 });
      const fiber = yield* Effect.forkChild(
        Effect.flip(stack.deploy(poolStack("update-fails", { serverType: "AM4", nodeCount: 4 }))),
      );
      const updates = () =>
        poolCalls("update_kubernetes_node_pool", cluster.id, updateFails.mock.requests()).length;
      yield* Effect.gen(function* () {
        for (let i = 0; i < 200 && updates() === 0; i++) yield* Effect.sleep("5 millis");
      });
      expect(updates()).toEqual(1);
      const record = updateFails.mock
        .all("cloud", "kubernetes_node_pool")
        .find((r) => r.id === pool.id && r.scope.kubernetes_cluster_id === cluster.id);
      expect(record).toBeDefined();
      updateFails.mock.update("cloud", "kubernetes_node_pool", record!.id, {
        status: "deleting",
      });
      const error = yield* Fiber.join(fiber);
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { phase?: string }).phase).toEqual("update");
      yield* stack.destroy();
    }),
  unit,
);

updateTimeout.test.provider.skipIf(mode !== "offline")(
  "a scale that never settles is a typed WaitTimeout",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      yield* stack.deploy(poolStack("update-timeout", { serverType: "AM4", nodeCount: 1 }));
      updateTimeout.mock.setPolls({ update_kubernetes_node_pool: 100_000 });
      const error = yield* Effect.flip(
        stack.deploy(poolStack("update-timeout", { serverType: "AM4", nodeCount: 2 })),
      );
      expect(error._tag).toEqual("WaitTimeout");
      expect((error as { phase?: string }).phase).toEqual("update");
      updateTimeout.mock.setPolls({});
      yield* stack.destroy();
    }),
  unit,
);

test.provider.skipIf(mode !== "offline")(
  "the documentation examples plan",
  (stack) =>
    Effect.gen(function* () {
      const plan = yield* stack.plan(
        Effect.gen(function* () {
          const cluster = yield* BetterStack.Cloud.KubernetesCluster("k8s", {});
          const pool = yield* BetterStack.Cloud.KubernetesNodePool("workers", {
            kubernetesClusterId: cluster.id,
            name: "workers",
            serverType: "AM4",
            nodeCount: 2,
            labels: { tier: "backend" },
            taints: [{ key: "dedicated", value: "backend", effect: "NoSchedule" }],
          });
          return pool;
        }),
      );
      expect(Object.keys(plan.resources).sort()).toEqual(["k8s", "workers"]);
      // The JSDoc lookup example, type-checked only: a lookup resolves during a deploy
      // (see the list and lookup cases above), and this id doesn't exist.
      void BetterStack.Cloud.KubernetesNodePool.lookup({
        kubernetesClusterId: "42",
        id: "7",
      });
    }),
  unit,
);

test.provider.skipIf(mode !== "offline")(
  "an explicit name another live pool holds fails at once, without waiting for it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { cluster } = yield* stack.deploy(
        poolStack("taken", { name: "workers", serverType: "AM4", nodeCount: 1 }),
      );
      const mark = mock.mark();
      // The API refuses a name a live pool of the cluster has (the mock doesn't model it).
      mock.failNext(
        { operationId: "create_kubernetes_node_pool" },
        {
          status: 422,
          body: {
            error: {
              code: "validation_failed",
              message: "Name has already been taken",
              details: { name: ["has already been taken"] },
            },
          },
        },
      );
      const error = yield* Effect.flip(
        stack.deploy(
          Effect.gen(function* () {
            const { cluster: c, pool } = yield* poolStack("taken", {
              name: "workers",
              serverType: "AM4",
              nodeCount: 1,
            });
            const twin = yield* BetterStack.Cloud.KubernetesNodePool("Twin", {
              kubernetesClusterId: c.id,
              name: "workers",
              serverType: "AM4",
              nodeCount: 1,
            });
            return { pool, twin };
          }),
        ),
      );
      expect(error._tag).toEqual("ValidationFailed");
      // One create, refused, and no retry: the name belongs to a live pool.
      const since = mock.requests({ since: mark });
      expect(poolCalls("create_kubernetes_node_pool", cluster.id, since)).toHaveLength(1);
      yield* stack.destroy();
    }),
  unit,
);

const listRefused = isolated("list-refused");

listRefused.test.provider.skipIf(mode !== "offline")(
  "a reserved-name retry stops when the pool list itself is refused (403), instead of waiting",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { cluster } = yield* stack.deploy(
        poolStack("list-refused", { name: "first", serverType: "AM4", nodeCount: 1 }),
      );
      const mark = listRefused.mock.mark();
      listRefused.mock.failNext(
        { operationId: "create_kubernetes_node_pool" },
        {
          status: 422,
          body: {
            error: {
              code: "validation_failed",
              message: "Name has already been taken",
              details: { name: ["taken"] },
            },
          },
        },
      );
      listRefused.mock.failNext(
        { operationId: "list_kubernetes_node_pool" },
        { status: 403, times: 50 },
      );
      const error = yield* Effect.flip(
        stack.deploy(
          Effect.gen(function* () {
            const { cluster: c, pool } = yield* poolStack("list-refused", {
              name: "first",
              serverType: "AM4",
              nodeCount: 1,
            });
            const second = yield* BetterStack.Cloud.KubernetesNodePool("Second", {
              kubernetesClusterId: c.id,
              name: "second",
              serverType: "AM4",
              nodeCount: 1,
            });
            return { pool, second };
          }),
        ),
      );
      expect(error._tag).toEqual("ValidationFailed");
      const creates = listRefused.mock
        .requests({ since: mark })
        .filter(
          (r) =>
            r.operationId === "create_kubernetes_node_pool" &&
            r.path.includes(`/kubernetes-clusters/${cluster.id}/`),
        );
      expect(creates).toHaveLength(1);
      yield* stack.destroy();
    }),
  { ...unit, timeout: 20_000 },
);

const interrupted = isolated("interrupted");

interrupted.test.provider.skipIf(mode !== "offline")(
  "a pool whose create was interrupted (timed out) is found by its name and deleted on destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The cluster lives outside the stack, so destroy deletes only the pool.
      const cluster = yield* interrupted.sdk(
        Cloud.createKubernetesCluster({ ...team, name: name("kubernetes-pool-interrupted") }),
      );
      const clusterId = String(cluster.id);
      const pools = () =>
        interrupted
          .sdk(Cloud.listKubernetesNodePool({ kubernetesClusterId: clusterId }))
          .pipe(
            Effect.map((list) =>
              (list.data ?? []).filter(
                (pool) => !["deleting", "destroyed"].includes(pool.status ?? ""),
              ),
            ),
          );
      interrupted.mock.setPolls({ create_kubernetes_node_pool: 1_000_000 });
      const error = yield* Effect.flip(
        stack.deploy(
          // A generated name: only the name (`owner: "name"`) identifies it afterwards.
          BetterStack.Cloud.KubernetesNodePool("Workers", {
            kubernetesClusterId: clusterId,
            serverType: "AM4",
            nodeCount: 1,
          }),
        ),
      );
      interrupted.mock.setPolls({ create_kubernetes_node_pool: 1 });
      expect(error._tag).toEqual("WaitTimeout");
      expect(yield* pools()).toHaveLength(1);
      yield* stack.destroy();
      // The timed-out pool was recovered by its name and deleted.
      expect(yield* pools()).toEqual([]);
      yield* interrupted.sdk(Cloud.deleteKubernetesCluster({ id: clusterId }));
    }),
  { ...unit, timeout: 30_000 },
);
