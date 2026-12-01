import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

// Offline, the parent load balancer's create wait polls the mock every few milliseconds.
const waits =
  mode === "offline"
    ? Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } })
    : Layer.empty;
const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });
const adopting = Test.make({ providers: providers().pipe(Layer.provide(waits)), adopt: true });

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 1_800_000 : 60_000,
};
// A target needs a load balancer, which bills: live only behind BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(!enabled.cloudBillable);
// Server targets need a server, outside the live server budget: offline, the server is seeded.
const offline = test.provider.skipIf(mode !== "offline");

const team = mode === "offline" ? { teamId: "t1" } : {};

/** The target as the API lists it, or `undefined` once it (or its load balancer) is gone. */
const getTarget = (loadBalancerId: string, id: string) =>
  sdk(Cloud.listLoadBalancerTarget({ loadBalancerId })).pipe(
    Effect.map((list) => list.data?.find((target) => String(target.id) === id)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** A load balancer and one target on it. */
const withTarget = (
  suffix: string,
  target: Omit<BetterStack.Cloud.LoadBalancerTargetProps, "loadBalancerId">,
) =>
  Effect.gen(function* () {
    const lb = yield* BetterStack.Cloud.LoadBalancer("Lb", {
      ...team,
      name: name(`lbt-${suffix}`),
      type: "LB1",
    });
    const tgt = yield* BetterStack.Cloud.LoadBalancerTarget("Target", {
      loadBalancerId: lb.id,
      ...target,
    });
    return { lb, tgt };
  });

run(
  "label selector: create, no-op, a change replaces, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create: the selector is an object
      const created = yield* stack.deploy(
        withTarget("selector", { type: "label_selector", selector: { role: "web" } }),
      );
      expect(created.tgt.id).toEqual(expect.any(String));
      expect(created.tgt.loadBalancerId).toEqual(created.lb.id);
      expect(created.tgt.type).toEqual("label_selector");
      expect(created.tgt.selector).toEqual({ role: "web" });
      expect((yield* getTarget(created.lb.id, created.tgt.id))?.selector).toEqual({ role: "web" });
      if (mode === "offline") {
        const [create] = mock.requests({ operationId: "create_load_balancer_target" }).slice(-1);
        expect((create!.body as Record<string, unknown>).selector).toEqual({ role: "web" });
      }

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(
        withTarget("selector", { type: "label_selector", selector: { role: "web" } }),
      );
      expect(writes()).toEqual(before);

      // No update endpoint: a new selector replaces the target
      const replaceMark = mode === "offline" ? mock.mark() : 0;
      const replaced = yield* stack.deploy(
        withTarget("selector", {
          type: "label_selector",
          selector: { role: "web", tier: "front" },
        }),
      );
      expect(replaced.tgt.id).not.toEqual(created.tgt.id);
      expect(replaced.tgt.selector).toEqual({ role: "web", tier: "front" });
      expect(yield* getTarget(created.lb.id, created.tgt.id)).toBeUndefined();
      if (mode === "offline") {
        // Create the new one, then delete the old one: nothing else writes.
        expect(
          mock.requests({ since: replaceMark, writes: true }).map((r) => r.operationId),
        ).toEqual(["create_load_balancer_target", "delete_load_balancer_target"]);
      }

      // The load balancer lists it too (with its selector parsed)
      const lbProvider = yield* Provider.findProvider(BetterStack.Cloud.LoadBalancer);
      const lb = yield* lbProvider.lookup!({ id: created.lb.id });
      expect(lb?.targets?.map((t) => [String(t.id), t.selector])).toEqual([
        [replaced.tgt.id, { role: "web", tier: "front" }],
      ]);

      // list (per load balancer) and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.LoadBalancerTarget);
      const mine = (yield* provider.list()).find((t) => t.id === replaced.tgt.id);
      expect(mine?.loadBalancerId).toEqual(created.lb.id);
      const found = yield* provider.lookup!({ loadBalancerId: created.lb.id, id: replaced.tgt.id });
      expect(found?.selector).toEqual({ role: "web", tier: "front" });

      // Delete
      yield* stack.destroy();
      expect(yield* getTarget(created.lb.id, replaced.tgt.id)).toBeUndefined();
    }),
  options,
);

offline(
  "server target: create with a server, usePrivateIp replaces it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = mock.seed("cloud", "server", {
        name: name("lbt-server"),
        server_type: "AM1",
        image: "ubuntu-24.04",
        status: "running",
      });
      const created = yield* stack.deploy(
        withTarget("server", { type: "server", serverId: server.id }),
      );
      expect(created.tgt.serverId).toEqual(server.id);
      expect(created.tgt.type).toEqual("server");
      const lb = yield* sdk(Cloud.getLoadBalancer({ id: created.lb.id }));
      expect(lb.targets?.map((t) => t.serverId)).toEqual([server.id]);

      // Same server on the same load balancer: the old target goes first.
      const replaceMark = mock.mark();
      const privately = yield* stack.deploy(
        withTarget("server", { type: "server", serverId: server.id, usePrivateIp: true }),
      );
      expect(privately.tgt.id).not.toEqual(created.tgt.id);
      expect(mock.requests({ since: replaceMark, writes: true }).map((r) => r.operationId)).toEqual(
        ["delete_load_balancer_target", "create_load_balancer_target"],
      );
      expect((yield* getTarget(created.lb.id, privately.tgt.id))?.usePrivateIp).toEqual(true);
      expect(yield* getTarget(created.lb.id, created.tgt.id)).toBeUndefined();
      yield* stack.destroy();
      expect(yield* getTarget(created.lb.id, privately.tgt.id)).toBeUndefined();
    }),
  options,
);

run(
  "a target deleted out of band does not block the next change",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        withTarget("oob", { type: "label_selector", selector: { role: "oob" } }),
      );
      yield* sdk(Cloud.deleteLoadBalancerTarget({ loadBalancerId: first.lb.id, id: first.tgt.id }));
      const provider = yield* Provider.findProvider(BetterStack.Cloud.LoadBalancerTarget);
      expect(
        yield* provider.lookup!({ loadBalancerId: first.lb.id, id: first.tgt.id }),
      ).toBeUndefined();
      // Every change replaces a target: the replacement is created and the
      // delete of the vanished one counts as done.
      const again = yield* stack.deploy(
        withTarget("oob", { type: "label_selector", selector: { role: "oob2" } }),
      );
      expect(again.tgt.id).not.toEqual(first.tgt.id);
      expect((yield* getTarget(first.lb.id, again.tgt.id))?.selector).toEqual({ role: "oob2" });
      yield* stack.destroy();
      expect(yield* getTarget(first.lb.id, again.tgt.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloudBillable)(
  "an existing target with the same selector is adopted",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const lbOnly = BetterStack.Cloud.LoadBalancer("Lb", {
        ...team,
        name: name("lbt-adopt"),
        type: "LB1",
      });
      const lb = yield* stack.deploy(lbOnly);
      const outside = yield* sdk(
        Cloud.createLoadBalancerTarget({
          loadBalancerId: lb.id,
          type: "label_selector",
          selector: { role: "adopted" },
        }),
      );
      const adopted = yield* stack.deploy(
        Effect.gen(function* () {
          const parent = yield* lbOnly;
          return yield* BetterStack.Cloud.LoadBalancerTarget("Target", {
            loadBalancerId: parent.id,
            type: "label_selector",
            selector: { role: "adopted" },
          });
        }),
      );
      expect(adopted.id).toEqual(String(outside.id));
      yield* stack.destroy();
      expect(yield* getTarget(lb.id, adopted.id)).toBeUndefined();
    }),
  options,
);

run(
  "a rejected create fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // An empty selector is refused; the manual spec can't say so, so steer the mock.
      if (mode === "offline") {
        mock.failNext({ operationId: "create_load_balancer_target" }, { status: 422 });
      }
      const error = yield* Effect.flip(
        stack.deploy(withTarget("bad", { type: "label_selector", selector: {} })),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);
