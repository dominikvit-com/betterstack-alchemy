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
// A service needs a load balancer, which bills: live only behind BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(!enabled.cloudBillable);

const team = mode === "offline" ? { teamId: "t1" } : {};

/** The service as the API lists it, or `undefined` once it (or its load balancer) is gone. */
const getService = (loadBalancerId: string, id: string) =>
  sdk(Cloud.listLoadBalancerService({ loadBalancerId })).pipe(
    Effect.map((list) => list.data?.find((service) => String(service.id) === id)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, list, lookup, replace via the load balancer and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const service = (
        lbKey: "a" | "b",
        extra: Partial<BetterStack.Cloud.LoadBalancerServiceProps>,
      ) =>
        Effect.gen(function* () {
          const a = yield* BetterStack.Cloud.LoadBalancer("LbA", {
            ...team,
            name: name("lbs-a"),
            type: "LB1",
          });
          const b = yield* BetterStack.Cloud.LoadBalancer("LbB", {
            ...team,
            name: name("lbs-b"),
            type: "LB1",
          });
          const svc = yield* BetterStack.Cloud.LoadBalancerService("Http", {
            loadBalancerId: (lbKey === "a" ? a : b).id,
            protocol: "http",
            listenPort: 80,
            destinationPort: 8080,
            healthCheck: { protocol: "http", path: "/health" },
            ...extra,
          });
          return { a, b, svc };
        });

      // Create, with the parent's id
      const created = yield* stack.deploy(service("a", {}));
      expect(created.svc.id).toEqual(expect.any(String));
      expect(created.svc.loadBalancerId).toEqual(created.a.id);
      expect(created.svc.listenPort).toEqual(80);
      expect(created.svc.destinationPort).toEqual(8080);
      expect(created.svc.healthCheck?.path).toEqual("/health");
      const live = yield* getService(created.a.id, created.svc.id);
      expect(live?.protocol).toEqual("http");
      expect(live?.healthCheck?.path).toEqual("/health");

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(service("a", {}));
      expect(writes()).toEqual(before);

      // Update in place: ports, health check and sticky sessions
      const updated = yield* stack.deploy(
        service("a", {
          destinationPort: 9090,
          healthCheck: { protocol: "http", path: "/ready", intervalSeconds: 10 },
          stickySessions: true,
        }),
      );
      expect(updated.svc.id).toEqual(created.svc.id);
      const changed = yield* getService(created.a.id, created.svc.id);
      expect(changed?.destinationPort).toEqual(9090);
      expect(changed?.healthCheck?.path).toEqual("/ready");
      expect(changed?.healthCheck?.intervalSeconds).toEqual(10);
      expect(changed?.stickySessions).toEqual(true);
      if (mode === "offline") {
        const [patch] = mock.requests({ operationId: "update_load_balancer_service" }).slice(-1);
        expect(patch!.path).toEqual(
          `/v1/load-balancers/${created.a.id}/services/${created.svc.id}`,
        );
        expect((patch!.body as Record<string, unknown>).destination_port).toEqual(9090);
        expect((patch!.body as Record<string, unknown>).protocol).toBeUndefined();
      }

      // The load balancer lists it
      const lb = yield* sdk(Cloud.getLoadBalancer({ id: created.a.id }));
      expect(lb.services?.map((s) => String(s.id))).toContain(created.svc.id);

      // list (per load balancer) and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.LoadBalancerService);
      const listed = yield* provider.list();
      const mine = listed.find((s) => s.id === created.svc.id);
      expect(mine?.loadBalancerId).toEqual(created.a.id);
      const found = yield* provider.lookup!({ loadBalancerId: created.a.id, id: created.svc.id });
      expect(found?.destinationPort).toEqual(9090);

      // Replace: another load balancer means a new service; the old one is gone
      const moved = yield* stack.deploy(service("b", { destinationPort: 9090 }));
      expect(moved.svc.id).not.toEqual(created.svc.id);
      expect(moved.svc.loadBalancerId).toEqual(created.b.id);
      expect(yield* getService(created.a.id, created.svc.id)).toBeUndefined();
      expect((yield* getService(created.b.id, moved.svc.id))?.destinationPort).toEqual(9090);

      // Delete
      yield* stack.destroy();
      expect(yield* getService(created.b.id, moved.svc.id)).toBeUndefined();
      expect(
        yield* provider.lookup!({ loadBalancerId: created.b.id, id: moved.svc.id }),
      ).toBeUndefined();
    }),
  options,
);

run(
  "a service deleted out of band is created again; it is gone with its load balancer",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const program = (destinationPort: number) =>
        Effect.gen(function* () {
          const lb = yield* BetterStack.Cloud.LoadBalancer("Lb", {
            ...team,
            name: name("lbs-oob"),
            type: "LB1",
          });
          const svc = yield* BetterStack.Cloud.LoadBalancerService("Tcp", {
            loadBalancerId: lb.id,
            protocol: "tcp",
            listenPort: 5432,
            destinationPort,
          });
          return { lb, svc };
        });
      const first = yield* stack.deploy(program(5432));
      yield* sdk(
        Cloud.deleteLoadBalancerService({ loadBalancerId: first.lb.id, id: first.svc.id }),
      );
      expect(yield* getService(first.lb.id, first.svc.id)).toBeUndefined();
      const again = yield* stack.deploy(program(6432));
      expect(again.svc.id).not.toEqual(first.svc.id);
      expect((yield* getService(first.lb.id, again.svc.id))?.destinationPort).toEqual(6432);

      // Deleting the load balancer takes the service with it: read as gone
      yield* sdk(Cloud.deleteLoadBalancer({ id: again.lb.id }));
      const provider = yield* Provider.findProvider(BetterStack.Cloud.LoadBalancerService);
      expect(
        yield* provider.lookup!({ loadBalancerId: again.lb.id, id: again.svc.id }),
      ).toBeUndefined();
      yield* stack.destroy();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloudBillable)(
  "an existing service on the same port and protocol is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const lbOnly = BetterStack.Cloud.LoadBalancer("Lb", {
        ...team,
        name: name("lbs-adopt"),
        type: "LB1",
      });
      const lb = yield* stack.deploy(lbOnly);
      const outside = yield* sdk(
        Cloud.createLoadBalancerService({
          loadBalancerId: lb.id,
          protocol: "tcp",
          listenPort: 7000,
          destinationPort: 7000,
        }),
      );
      const adopted = yield* stack.deploy(
        Effect.gen(function* () {
          const parent = yield* lbOnly;
          return yield* BetterStack.Cloud.LoadBalancerService("Tcp", {
            loadBalancerId: parent.id,
            protocol: "tcp",
            listenPort: 7000,
            destinationPort: 7001,
          });
        }),
      );
      expect(adopted.id).toEqual(String(outside.id));
      expect((yield* getService(lb.id, adopted.id))?.destinationPort).toEqual(7001);
      yield* stack.destroy();
      expect(yield* getService(lb.id, adopted.id)).toBeUndefined();
    }),
  options,
);

run(
  "a rejected create fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Port 8402 is the load balancer's own; the manual spec has no such rule, so steer the mock.
      if (mode === "offline") {
        mock.failNext({ operationId: "create_load_balancer_service" }, { status: 422 });
      }
      const error = yield* Effect.flip(
        stack.deploy(
          Effect.gen(function* () {
            const lb = yield* BetterStack.Cloud.LoadBalancer("Lb", {
              ...team,
              name: name("lbs-bad"),
              type: "LB1",
            });
            return yield* BetterStack.Cloud.LoadBalancerService("Reserved", {
              loadBalancerId: lb.id,
              protocol: "tcp",
              listenPort: 8402,
              destinationPort: 8402,
            });
          }),
        ),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);
