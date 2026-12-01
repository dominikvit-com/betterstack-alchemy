/**
 * Live, billable, resumable (one phase per invocation, see `phased.ts`): a
 * `LB1` load balancer with an HTTP service and a server target in front of
 * one `AM1` server running a trivial HTTP responder, plus one reserved IPv6
 * address assigned to that server and unassigned again.
 *
 * ```sh
 * export BETTERSTACK_AVAILABILITY_ZONE=us-west-2a BETTERSTACK_TEST_CLOUD=1 \
 *   BETTERSTACK_TEST_CLOUD_SERVER=1 BETTERSTACK_TEST_CLOUD_BILLABLE=1 ALCHEMY_TEST_STAGE=…
 * for phase in base changed noop destroy; do
 *   BETTERSTACK_TEST_NETWORKING_PHASE=$phase BETTERSTACK_API_TOKEN=… bun run test:live \
 *     test/Cloud/live/Networking.live.test.ts || break
 * done
 * ```
 *
 * Phases:
 * - `base`: network, firewall (+ rules), server, load balancer (round
 *   robin), HTTP service 80 → 8080, server target, reserved IPv6 assigned to
 *   the server; a responder started over SSH; a request through the load
 *   balancer's public address reaches it.
 * - `changed`: algorithm `least_connections`, the service's health check and
 *   HTTP timeout changed, the network and the firewall attached to the load
 *   balancer, the reserved IP unassigned (all in place); traffic still flows.
 * - `noop`: the same configuration again: a no-op plan and deploy; lookups.
 * - `destroy`: everything, then a census.
 */
import { currentFile, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Core from "@alchemy.run/test/Core";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as BetterStack from "../../../src/index.ts";
import { WaitBudgets } from "../../../src/internal/budget.ts";
import * as Cloud from "../../../src/sdk/services/cloud.ts";
import { enabled, mode, name, providers, sdk } from "../../support/index.ts";
import { guardedDeploy, phaseFromEnv, readJson, writeJson } from "./phased.ts";
import { LIVE_BUDGETS, liveProbe } from "./shared.ts";

const PHASES = ["base", "changed", "noop", "destroy"] as const;
type Phase = (typeof PHASES)[number];
const phase = phaseFromEnv("BETTERSTACK_TEST_NETWORKING_PHASE", PHASES);
const active = mode === "live" && enabled.cloudBillable && phase !== undefined;

const options: Core.MakeOptions = {
  providers: providers().pipe(Layer.provide(Layer.succeed(WaitBudgets, LIVE_BUDGETS))),
};
const scratch = Core.scratchStack(options, "networking", currentFile());
const { test } = Test.make({ ...options, state: scratch.state });

const PORT = 8080;

const stackFor = (changed: boolean) =>
  Effect.gen(function* () {
    const network = yield* BetterStack.Cloud.Network("Net", {
      name: name("net-net"),
      ipPrefix: "10.93.0.0",
      ipPrefixLength: 24,
    });
    const firewall = yield* BetterStack.Cloud.Firewall("Fw", { name: name("net-fw") });
    const httpRule = yield* BetterStack.Cloud.FirewallRule("FwHttp", {
      firewallId: firewall.id,
      direction: "inbound",
      protocol: "tcp",
      portFrom: 80,
      ipAddresses: ["0.0.0.0/0", "::/0"],
    });
    const server = yield* BetterStack.Cloud.Server("Server", {
      serverType: "AM1",
      image: "ubuntu-26-04",
      term: "monthly",
      metadata: { suite: "networking" },
    });
    const lb = yield* BetterStack.Cloud.LoadBalancer("Lb", {
      type: "LB1",
      term: "monthly",
      algorithm: changed ? "least_connections" : "round_robin",
      metadata: { suite: "networking" },
      networkIds: changed ? [network.id] : [],
      firewallIds: changed ? [firewall.id] : [],
    });
    const service = yield* BetterStack.Cloud.LoadBalancerService("Http", {
      loadBalancerId: lb.id,
      protocol: "http",
      listenPort: 80,
      destinationPort: PORT,
      healthCheck: changed
        ? { protocol: "http", path: "/", intervalSeconds: 20 }
        : { protocol: "http", path: "/" },
      ...(changed ? { httpTimeoutSeconds: 30 } : {}),
    });
    const target = yield* BetterStack.Cloud.LoadBalancerTarget("Target", {
      loadBalancerId: lb.id,
      type: "server",
      serverId: server.id,
    });
    const reservedIp = yield* BetterStack.Cloud.ReservedIp("Ipv6", {
      type: "ipv6",
      name: name("net-ipv6"),
      term: "monthly",
      serverId: changed ? null : server.id,
    });
    return { network, firewall, httpRule, server, lb, service, target, reservedIp };
  });

interface Facts {
  serverId?: string;
  lbId?: string;
  serviceId?: string;
  targetId?: string;
  reservedIpId?: string;
  networkId?: string;
  firewallId?: string;
  lbAddress?: string;
  observations: Record<string, unknown>;
}
const factsFile = `${process.cwd()}/.alchemy/live/networking-${scratch.stage}.json`;
const facts = () => readJson<Facts>(factsFile);
const record = (patch: Partial<Facts>) =>
  writeJson(factsFile, { observations: {}, ...facts(), ...patch });
const observe = (key: string, value: unknown) =>
  record({ observations: { ...facts()?.observations, [key]: value } });

const ownerMarker = (metadata: unknown) =>
  (metadata as Record<string, string> | undefined)?.alchemy;

/** GET through the load balancer until the responder answers (health checks take a while). */
const throughLb = (address: string) =>
  Effect.tryPromise(async () => {
    const response = await fetch(`http://${address}/`, { signal: AbortSignal.timeout(5_000) });
    const body = await response.text();
    if (response.status !== 200)
      throw new Error(`answered ${response.status}: ${body.slice(0, 200)}`);
    return body;
  }).pipe(Effect.retry({ schedule: Schedule.spaced("5 seconds"), times: 60 }));

const run = (current: Phase) =>
  Effect.gen(function* () {
    if (current === "destroy") {
      const f = facts();
      yield* scratch.destroy();
      const lbs = Array.from(yield* sdk(Stream.runCollect(Cloud.listLoadBalancer.items({}))));
      observe(
        "destroy.lbs",
        lbs.map((lb) => ({ id: lb.id, name: lb.name, status: lb.status })),
      );
      for (const lb of lbs.filter((lb) => String(lb.id) === f?.lbId)) {
        expect(lb.status).toEqual("destroyed");
      }
      const ips = Array.from(yield* sdk(Stream.runCollect(Cloud.listReservedIp.items({}))));
      observe(
        "destroy.reservedIps",
        ips.map((ip) => ({ id: ip.id, name: ip.name })),
      );
      expect(ips.filter((ip) => ip.name === name("net-ipv6"))).toEqual([]);
      const server = yield* sdk(Cloud.getServer({ id: f!.serverId! })).pipe(
        Effect.map((s): Cloud.Server | undefined => s),
        Effect.catchTag("NotFound", () => Effect.succeed(undefined)),
      );
      expect(server === undefined || server.status === "destroyed").toBe(true);
      return;
    }
    const changed = current !== "base";
    const { deployed, actions } = yield* guardedDeploy(scratch, current, stackFor(changed));
    const { server, lb, service, target, reservedIp, network, firewall } = deployed;
    observe(
      `${current}.actions`,
      actions.filter((a) => a.action !== "noop"),
    );
    const liveLb = yield* sdk(Cloud.getLoadBalancer({ id: lb.id }));
    observe(`${current}.lb`, liveLb);
    observe(
      `${current}.services`,
      yield* sdk(Cloud.listLoadBalancerService({ loadBalancerId: lb.id })),
    );
    observe(
      `${current}.targets`,
      yield* sdk(Cloud.listLoadBalancerTarget({ loadBalancerId: lb.id })),
    );
    observe(`${current}.reservedIp`, yield* sdk(Cloud.getReservedIp({ id: reservedIp.id })));
    const address =
      liveLb.publicIps?.find((ip) => ip.type === "ipv4")?.ip ?? liveLb.publicIps?.[0]?.ip;

    switch (current) {
      case "base": {
        record({
          serverId: server.id,
          lbId: lb.id,
          serviceId: service.id,
          targetId: target.id,
          reservedIpId: reservedIp.id,
          networkId: network.id,
          firewallId: firewall.id,
          lbAddress: address,
        });
        expect(liveLb.status).toEqual("running");
        expect(liveLb.type).toEqual("LB1");
        expect(liveLb.algorithm).toEqual("round_robin");
        expect(ownerMarker(liveLb.metadata)).toEqual(expect.any(String));
        expect(address).toEqual(expect.any(String));
        expect(reservedIp.type).toEqual("ipv6");
        expect((yield* sdk(Cloud.getReservedIp({ id: reservedIp.id }))).serverId).toEqual(
          server.id,
        );
        // The responder: a static page naming the server, as a transient systemd unit.
        yield* liveProbe.ssh(
          server,
          `mkdir -p /srv/l2net && echo -n l2net-${server.id} > /srv/l2net/index.html && ` +
            `(systemctl is-active --quiet l2net-http || systemd-run --unit=l2net-http -p Restart=always ` +
            `python3 -m http.server ${PORT} --directory /srv/l2net) && sleep 1 && curl -s http://127.0.0.1:${PORT}/`,
        );
        const body = yield* throughLb(address!);
        expect(body).toEqual(`l2net-${server.id}`);
        observe(
          "base.serviceAfterTraffic",
          yield* sdk(Cloud.listLoadBalancerService({ loadBalancerId: lb.id })),
        );
        break;
      }
      case "changed": {
        const f = facts()!;
        expect(lb.id).toEqual(f.lbId);
        expect(service.id).toEqual(f.serviceId);
        expect(target.id).toEqual(f.targetId);
        expect(reservedIp.id).toEqual(f.reservedIpId);
        expect(liveLb.algorithm).toEqual("least_connections");
        expect(liveLb.networkIds).toEqual([f.networkId]);
        expect(liveLb.firewallIds).toEqual([f.firewallId]);
        const services = yield* sdk(Cloud.listLoadBalancerService({ loadBalancerId: lb.id }));
        // The list answers `{ data: [...] }`, unpaginated.
        const liveService = (
          services as unknown as { data: Array<Cloud.LoadBalancerService> }
        ).data.find((s) => String(s.id) === f.serviceId);
        expect(liveService?.httpTimeoutSeconds).toEqual(30);
        expect(liveService?.healthCheck?.intervalSeconds).toEqual(20);
        expect((yield* sdk(Cloud.getReservedIp({ id: f.reservedIpId! }))).serverId ?? null).toEqual(
          null,
        );
        const body = yield* throughLb(address!);
        expect(body).toEqual(`l2net-${server.id}`);
        break;
      }
      case "noop": {
        const f = facts()!;
        expect(actions.filter((a) => a.action !== "noop")).toEqual([]);
        expect(lb.id).toEqual(f.lbId);
        const lbProvider = yield* Provider.findProvider(BetterStack.Cloud.LoadBalancer);
        expect((yield* lbProvider.lookup!({ id: f.lbId! }))?.name).toEqual(lb.name);
        expect((yield* lbProvider.lookup!({ name: lb.name! }))?.id).toEqual(f.lbId);
        expect((yield* lbProvider.list()).map((x) => x.id)).toContain(f.lbId);
        const svcProvider = yield* Provider.findProvider(BetterStack.Cloud.LoadBalancerService);
        expect(
          (yield* svcProvider.lookup!({ loadBalancerId: f.lbId!, id: f.serviceId! }))?.listenPort,
        ).toEqual(80);
        const tgtProvider = yield* Provider.findProvider(BetterStack.Cloud.LoadBalancerTarget);
        expect(
          (yield* tgtProvider.lookup!({ loadBalancerId: f.lbId!, id: f.targetId! }))?.serverId,
        ).toEqual(f.serverId);
        const ipProvider = yield* Provider.findProvider(BetterStack.Cloud.ReservedIp);
        expect((yield* ipProvider.lookup!({ name: name("net-ipv6") }))?.id).toEqual(f.reservedIpId);
        break;
      }
    }
  });

test.skipIf(!active)(
  `networking phase: ${phase ?? "(BETTERSTACK_TEST_NETWORKING_PHASE unset)"}`,
  Core.withProviders(run(phase ?? "destroy"), options, scratch.name),
  { tags: ["provider:betterstack:cloud", "live"], timeout: 45 * 60_000 },
);
