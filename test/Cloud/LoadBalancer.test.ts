import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import { withoutOwner } from "../../src/internal/ownership.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, forFile, mock, mode, name, providers, sdk } from "../support/index.ts";

// Offline, the mock settles a wait after a poll or two: poll it every few
// milliseconds, and give up after two seconds (the WaitTimeout case).
const waits =
  mode === "offline"
    ? Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } })
    : Layer.empty;
const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });
const adopting = Test.make({ providers: providers().pipe(Layer.provide(waits)), adopt: true });

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 1_800_000 : 60_000,
  // The tests steer shared mock knobs (polls, injected answers): one at a time.
  exclusive: "w3-load-balancer",
};
// Load balancers bill: live only behind BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(!enabled.cloudBillable);
const offline = test.provider.skipIf(mode !== "offline");

const team = mode === "offline" ? { teamId: "t1" } : {};

/**
 * Restore the mock's polls from a finalizer. The Effect runtime runs it with
 * no test-file frame on the stack, so it names this file's account explicitly.
 */
const restorePolls = (operationId: string) =>
  Effect.sync(() => forFile(import.meta.path).mock.setPolls({ [operationId]: 1 }));

/** The load balancer as the API answers it, or `undefined` once it is gone (404 or `destroyed`). */
const getLoadBalancer = (id: string) =>
  sdk(Cloud.getLoadBalancer({ id })).pipe(
    Effect.map((lb) => (lb.status === "destroyed" ? undefined : lb)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create (waited until running), no-op, update, rescale, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      if (mode === "offline") mock.setPolls({ create_load_balancer: 2, rescale_load_balancer: 2 });
      const lbName = name("lb");
      const start = mode === "offline" ? mock.mark() : 0;
      const props = { ...team, name: lbName, type: "LB1", algorithm: "round_robin" as const };

      // Create: the API answers `provisioning`; the deploy returns once it is `running`.
      const created = yield* stack.deploy(BetterStack.Cloud.LoadBalancer("Lb", props));
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(lbName);
      expect(created.type).toEqual("LB1");
      expect(created.status).toEqual("running");
      expect(created.availabilityZone).toEqual(expect.any(String));
      if (mode === "offline") {
        const [create] = mock.requests({ operationId: "create_load_balancer", since: start });
        expect((create!.body as Record<string, unknown>).team_id).toEqual("t1");
        // The wait polled through the in-progress state (two polls answer `provisioning`).
        expect(
          mock.requests({ operationId: "get_load_balancer", since: start }).length,
        ).toBeGreaterThanOrEqual(3);
      }
      expect((yield* getLoadBalancer(created.id))?.status).toEqual("running");

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(BetterStack.Cloud.LoadBalancer("Lb", props));
      expect(writes()).toEqual(before);

      // Update in place
      const updated = yield* stack.deploy(
        BetterStack.Cloud.LoadBalancer("Lb", {
          ...props,
          algorithm: "least_connections",
          metadata: { env: "test" },
        }),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.algorithm).toEqual("least_connections");
      const live = yield* getLoadBalancer(created.id);
      expect(live?.algorithm).toEqual("least_connections");
      expect(withoutOwner(live?.metadata)).toEqual({ env: "test" });

      // Rescale in place, waited on until running with the new type
      const rescaled = yield* stack.deploy(
        BetterStack.Cloud.LoadBalancer("Lb", {
          ...props,
          algorithm: "least_connections",
          metadata: { env: "test" },
          type: "LB2",
        }),
      );
      expect(rescaled.id).toEqual(created.id);
      expect(rescaled.type).toEqual("LB2");
      expect(rescaled.status).toEqual("running");
      expect((yield* getLoadBalancer(created.id))?.type).toEqual("LB2");
      if (mode === "offline") {
        expect(
          mock.requests({ operationId: "rescale_load_balancer", since: start }).map((r) => r.body),
        ).toEqual([{ type: "LB2" }]);
        // `type` never goes through update
        for (const r of mock.requests({ operationId: "update_load_balancer", since: start })) {
          expect((r.body as Record<string, unknown>).type).toBeUndefined();
        }
      }

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.LoadBalancer);
      expect((yield* provider.list()).map((lb) => lb.id)).toContain(created.id);
      const found = yield* provider.lookup!({ id: created.id });
      expect(found?.type).toEqual("LB2");
      expect(found?.name).toEqual(lbName);

      // Delete: the API keeps answering `destroyed`, which reads as gone
      if (mode === "offline") mock.setPolls({ create_load_balancer: 1, rescale_load_balancer: 1 });
      yield* stack.destroy();
      expect(yield* getLoadBalancer(created.id)).toBeUndefined();
      expect(yield* provider.lookup!({ id: created.id })).toBeUndefined();
    }),
  options,
);

run(
  "networks and firewalls are attached and detached in place; a firewall swap detaches first",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const network = (id: string, prefix: string) =>
        sdk(
          Cloud.createNetwork({
            ...team,
            name: name(`lb-${id}`),
            ipPrefix: prefix,
            ipPrefixLength: 24,
          } as Cloud.CreateNetworkRequest),
        ).pipe(Effect.map((n) => String(n.id)));
      const firewall = (id: string) =>
        sdk(
          Cloud.createFirewall({ ...team, name: name(`lb-${id}`) } as Cloud.CreateFirewallRequest),
        ).pipe(Effect.map((f) => String(f.id)));
      const netA = yield* network("net-a", "10.81.0.0");
      const netB = yield* network("net-b", "10.82.0.0");
      const fwA = yield* firewall("fw-a");
      const fwB = yield* firewall("fw-b");
      const props = { ...team, name: name("lb-attach"), type: "LB1" };

      // Sent with the create: no action call
      const created = yield* stack.deploy(
        BetterStack.Cloud.LoadBalancer("Lb", { ...props, networkIds: [netA], firewallIds: [fwA] }),
      );
      expect(created.networkIds).toEqual([netA]);
      expect(created.firewallIds).toEqual([fwA]);
      if (mode === "offline") {
        const [create] = mock.requests({ operationId: "create_load_balancer" }).slice(-1);
        expect((create!.body as Record<string, unknown>).network_ids).toEqual([netA]);
        expect((create!.body as Record<string, unknown>).firewall_ids).toEqual([fwA]);
      }

      /** The attach/detach actions sent since `mark`, as `METHOD path body` (offline). */
      const actionsSince = (mark: number) =>
        mock
          .requests({ since: mark })
          .filter((r) => /_load_balancer_(network|firewall)$/.test(r.operationId ?? ""))
          .map((r) => `${r.method} ${r.path}${r.body ? ` ${JSON.stringify(r.body)}` : ""}`);
      const at = `/v1/load-balancers/${created.id}`;

      // Swap both: detach first, then attach
      const swapMark = mode === "offline" ? mock.mark() : 0;
      const swapped = yield* stack.deploy(
        BetterStack.Cloud.LoadBalancer("Lb", { ...props, networkIds: [netB], firewallIds: [fwB] }),
      );
      expect(swapped.id).toEqual(created.id);
      expect(swapped.networkIds).toContain(netB);
      expect(swapped.firewallIds).toContain(fwB);
      if (mode === "offline") {
        expect(actionsSince(swapMark)).toEqual([
          `DELETE ${at}/networks/${netA}`,
          `POST ${at}/networks {"network_id":"${netB}"}`,
          `DELETE ${at}/firewalls/${fwA}`,
          `POST ${at}/firewalls {"firewall_id":"${fwB}"}`,
        ]);
      }
      {
        const after = yield* getLoadBalancer(created.id);
        expect(after?.networkIds).toEqual([netB]);
        expect(after?.firewallIds).toEqual([fwB]);
      }

      // Leaving the props out keeps what is attached: no action at all
      const keepMark = mode === "offline" ? mock.mark() : 0;
      const kept = yield* stack.deploy(BetterStack.Cloud.LoadBalancer("Lb", props));
      expect(kept.networkIds).toContain(netB);
      expect(kept.firewallIds).toContain(fwB);
      if (mode === "offline") expect(actionsSince(keepMark)).toEqual([]);

      // An empty list detaches
      const emptyMark = mode === "offline" ? mock.mark() : 0;
      yield* stack.deploy(
        BetterStack.Cloud.LoadBalancer("Lb", { ...props, networkIds: [], firewallIds: [] }),
      );
      if (mode === "offline") {
        const sent = actionsSince(emptyMark);
        expect(sent).toContain(`DELETE ${at}/networks/${netB}`);
        expect(sent).toContain(`DELETE ${at}/firewalls/${fwB}`);
        expect(sent.filter((r) => r.startsWith("POST"))).toEqual([]);
      } else {
        const detached = yield* getLoadBalancer(created.id);
        expect(detached?.networkIds ?? []).toEqual([]);
        expect(detached?.firewallIds ?? []).toEqual([]);
      }

      yield* stack.destroy();
      expect(yield* getLoadBalancer(created.id)).toBeUndefined();
      for (const id of [netA, netB]) yield* sdk(Cloud.deleteNetwork({ id }));
      for (const id of [fwA, fwB]) yield* sdk(Cloud.deleteFirewall({ id }));
    }),
  options,
);

offline(
  "a team change replaces the load balancer",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { name: name("lb-team"), type: "LB1" };
      const first = yield* stack.deploy(
        BetterStack.Cloud.LoadBalancer("Lb", { ...props, teamId: "t1" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Cloud.LoadBalancer("Lb", { ...props, teamId: "t2" }),
      );
      expect(second.id).not.toEqual(first.id);
      const records = mock.all("cloud", "load_balancer");
      expect(records.find((r) => r.id === second.id)?.attributes.team_id).toEqual("t2");
      expect(records.find((r) => r.id === first.id)?.deleted).toEqual(true);
      yield* stack.destroy();
    }),
  options,
);

run(
  "a load balancer deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { ...team, name: name("lb-oob"), type: "LB1" };
      const first = yield* stack.deploy(BetterStack.Cloud.LoadBalancer("Lb", props));
      yield* sdk(Cloud.deleteLoadBalancer({ id: first.id }));
      // The delete is asynchronous (202): reads until it answers `destroyed` (or 404).
      yield* sdk(Cloud.getLoadBalancer({ id: first.id })).pipe(
        Effect.repeat({ until: (o) => o.status === "destroyed", times: 5 }),
        Effect.catchTag("NotFound", () => Effect.void),
      );
      // Still answering `destroyed`: read as gone, so the next reconcile creates a new one.
      const again = yield* stack.deploy(
        BetterStack.Cloud.LoadBalancer("Lb", { ...props, algorithm: "source_ip" }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getLoadBalancer(again.id))?.algorithm).toEqual("source_ip");
      expect(yield* getLoadBalancer(first.id)).toBeUndefined();
      yield* stack.destroy();
      expect(yield* getLoadBalancer(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloudBillable)(
  "an existing load balancer with the same name and type is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const lbName = name("lb-adopt");
      const outside = yield* sdk(
        Cloud.createLoadBalancer({
          ...team,
          name: lbName,
          type: "LB1",
        } as Cloud.CreateLoadBalancerRequest),
      );
      const id = String(outside.id);
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.LoadBalancer("Lb", { ...team, name: lbName, type: "LB1" }),
      );
      expect(adopted.id).toEqual(id);
      const converged = yield* stack.deploy(
        BetterStack.Cloud.LoadBalancer("Lb", {
          ...team,
          name: lbName,
          type: "LB1",
          algorithm: "source_ip",
        }),
      );
      expect(converged.id).toEqual(id);
      expect((yield* getLoadBalancer(id))?.algorithm).toEqual("source_ip");
      yield* stack.destroy();
      expect(yield* getLoadBalancer(id)).toBeUndefined();
    }),
  options,
);

run(
  "a rejected create fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The manual spec has no enum of types, so offline the mock is told to refuse it.
      if (mode === "offline")
        mock.failNext({ operationId: "create_load_balancer" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.LoadBalancer("Bad", { ...team, name: name("lb-bad"), type: "NOPE" }),
        ),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "a create that fails while provisioning stops with WaitFailed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      mock.setPolls({ create_load_balancer: 5 });
      mock.failNext(
        { operationId: "get_load_balancer" },
        { status: 200, body: { id: 1, name: "lb", type: "LB1", status: "failed" } },
      );
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.LoadBalancer("Failed", {
            ...team,
            name: name("lb-failed"),
            type: "LB1",
          }),
        ),
      ).pipe(Effect.ensuring(restorePolls("create_load_balancer")));
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { phase?: string }).phase).toEqual("create");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "a create still provisioning after the budget fails with WaitTimeout",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      mock.setPolls({ create_load_balancer: 1_000_000 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.LoadBalancer("Slow", { ...team, name: name("lb-slow"), type: "LB1" }),
        ),
      ).pipe(Effect.ensuring(restorePolls("create_load_balancer")));
      expect(error._tag).toEqual("WaitTimeout");
      expect((error as { last?: { status?: string } }).last?.status).toEqual("provisioning");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "a rescale that settles on the old type fails with WaitFailed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { ...team, name: name("lb-rescale-fail"), type: "LB1" };
      const created = yield* stack.deploy(BetterStack.Cloud.LoadBalancer("Lb", props));
      // The read before the rescale and the poll after it both answer
      // `running`, still on LB1: the rescale settled without taking effect.
      mock.failNext(
        { operationId: "get_load_balancer" },
        { status: 200, body: { id: created.id, status: "running", type: "LB1" }, times: 2 },
      );
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Cloud.LoadBalancer("Lb", { ...props, type: "LB2" })),
      );
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { phase?: string }).phase).toEqual("rescale");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "targets[].selector arrives as JSON text and is parsed into an object",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const lb = yield* stack.deploy(
        BetterStack.Cloud.LoadBalancer("Lb", { ...team, name: name("lb-selector"), type: "LB1" }),
      );
      // The API documents the embedded selector as JSON text (Terraform's jsonencode).
      mock.failNext(
        { operationId: "get_load_balancer" },
        {
          status: 200,
          body: {
            id: lb.id,
            status: "running",
            type: "LB1",
            targets: [
              { id: "7", type: "label_selector", selector: '{"role":"web"}' },
              { id: "8", type: "server", server_id: "42", selector: null },
            ],
          },
        },
      );
      const provider = yield* Provider.findProvider(BetterStack.Cloud.LoadBalancer);
      const found = yield* provider.lookup!({ id: lb.id });
      expect(found?.targets?.[0]?.selector).toEqual({ role: "web" });
      expect(found?.targets?.[1]?.selector).toBeNull();
      expect(found?.targets?.[1]?.serverId).toEqual("42");
      yield* stack.destroy();
    }),
  options,
);

/**
 * The JSDoc examples of `LoadBalancer`, `LoadBalancerService` and
 * `LoadBalancerTarget`, verbatim, so they type-check. They omit `teamId`
 * (the live API takes the token's team), which the offline mock requires, so
 * they are compiled here and exercised by the cases above with `...team`.
 */
export const documented = (server: { id: string }, firewallId: string, certificateId: string) =>
  Effect.gen(function* () {
    {
      const lb = yield* BetterStack.Cloud.LoadBalancer("edge", {
        type: "LB1",
        algorithm: "least_connections",
      });
      yield* BetterStack.Cloud.LoadBalancerService("http", {
        loadBalancerId: lb.id,
        protocol: "http",
        listenPort: 80,
        destinationPort: 8080,
        healthCheck: { protocol: "http", path: "/health" },
      });
      yield* BetterStack.Cloud.LoadBalancerTarget("web", {
        loadBalancerId: lb.id,
        type: "server",
        serverId: server.id,
      });
    }
    {
      const network = yield* BetterStack.Cloud.Network("private", {
        ipPrefix: "10.0.0.0",
        ipPrefixLength: 24,
      });
      const lb = yield* BetterStack.Cloud.LoadBalancer("internal", {
        type: "LB1",
        networkIds: [network.id],
        firewallIds: [firewallId],
      });
      yield* BetterStack.Cloud.LoadBalancerTarget("workers", {
        loadBalancerId: lb.id,
        type: "label_selector",
        selector: { role: "worker" },
        usePrivateIp: true,
      });
    }
    {
      const lb = yield* BetterStack.Cloud.LoadBalancer("edge", { type: "LB2" });
      const existing = BetterStack.Cloud.LoadBalancer.lookup({ id: "42" });
      // LoadBalancerService examples
      yield* BetterStack.Cloud.LoadBalancerService("http", {
        loadBalancerId: lb.id,
        protocol: "tcp",
        listenPort: 80,
        destinationPort: 8080,
      });
      yield* BetterStack.Cloud.LoadBalancerService("api", {
        loadBalancerId: lb.id,
        protocol: "http",
        listenPort: 80,
        destinationPort: 3000,
        healthCheck: {
          protocol: "http",
          path: "/health",
          statusCodes: "2??",
          intervalSeconds: 10,
          timeoutSeconds: 5,
          retries: 3,
        },
        stickySessions: true,
      });
      yield* BetterStack.Cloud.LoadBalancerService("https", {
        loadBalancerId: lb.id,
        protocol: "https",
        listenPort: 443,
        destinationPort: 3000,
        certificateIds: [certificateId],
        redirectHttp: true,
      });
      const service = BetterStack.Cloud.LoadBalancerService.lookup({
        loadBalancerId: "42",
        id: "7",
      });
      // LoadBalancerTarget examples
      yield* BetterStack.Cloud.LoadBalancerTarget("web-1", {
        loadBalancerId: lb.id,
        type: "server",
        serverId: server.id,
        usePrivateIp: true,
      });
      yield* BetterStack.Cloud.LoadBalancerTarget("web", {
        loadBalancerId: lb.id,
        type: "label_selector",
        selector: { role: "web" },
      });
      const target = BetterStack.Cloud.LoadBalancerTarget.lookup({ loadBalancerId: "42", id: "7" });
      return { existing, service, target };
    }
  });
