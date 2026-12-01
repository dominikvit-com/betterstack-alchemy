// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region network
    const network = yield* BetterStack.Cloud.Network("private", {
      ipPrefix: "10.0.0.0",
      ipPrefixLength: 24,
    });
    const server = yield* BetterStack.Cloud.Server("web", {
      serverType: "AM1",
      image: "ubuntu-26-04",
      networkIds: [network.id],
    });
    // #endregion network

    // #region private-ip
    yield* BetterStack.Cloud.ServerPrivateIp("web-ip", {
      serverId: server.id,
      networkId: network.id,
      ipAddress: "10.0.0.5",
    });
    // #endregion private-ip

    // #region firewall
    const firewall = yield* BetterStack.Cloud.Firewall("web-fw", {
      rules: [
        { direction: "inbound", protocol: "tcp", portFrom: 22, ipAddresses: ["0.0.0.0/0", "::/0"] },
        {
          direction: "inbound",
          protocol: "tcp",
          portFrom: 443,
          ipAddresses: ["0.0.0.0/0", "::/0"],
        },
        { direction: "outbound", protocol: "any", portFrom: 0, ipAddresses: ["0.0.0.0/0", "::/0"] },
      ],
      serverIds: [server.id],
    });
    // #endregion firewall

    // #region rule
    const app = yield* BetterStack.Cloud.Firewall("app-fw", { name: "app" });
    yield* BetterStack.Cloud.FirewallRule("app-ports", {
      firewallId: app.id,
      direction: "inbound",
      protocol: "tcp",
      portFrom: 8000,
      portTo: 8099,
      ipAddresses: ["10.0.0.0/8"],
    });
    // #endregion rule

    // #region reserved-ip
    const ip = yield* BetterStack.Cloud.ReservedIp("ingress", {
      type: "ipv4",
      serverId: server.id,
    });
    // #endregion reserved-ip

    // #region load-balancer
    const lb = yield* BetterStack.Cloud.LoadBalancer("edge", {
      type: "LB1",
      networkIds: [network.id],
    });
    yield* BetterStack.Cloud.LoadBalancerService("http", {
      loadBalancerId: lb.id,
      protocol: "http",
      listenPort: 80,
      destinationPort: 3000,
      healthCheck: { protocol: "http", path: "/health" },
    });
    yield* BetterStack.Cloud.LoadBalancerTarget("web-target", {
      loadBalancerId: lb.id,
      type: "server",
      serverId: server.id,
      usePrivateIp: true,
    });
    // #endregion load-balancer

    // #region selector
    yield* BetterStack.Cloud.LoadBalancerTarget("workers", {
      loadBalancerId: lb.id,
      type: "label_selector",
      selector: { role: "web" },
    });
    // #endregion selector

    // #region https
    const certificate = yield* BetterStack.Cloud.Certificate("site", {
      certificateType: "managed",
      domainNames: ["example.com", "www.example.com"],
    });
    yield* BetterStack.Cloud.LoadBalancerService("https", {
      loadBalancerId: lb.id,
      protocol: "https",
      listenPort: 443,
      destinationPort: 3000,
      certificateIds: [certificate.id],
      redirectHttp: true,
    });
    // #endregion https

    return { firewall: firewall.id, ip: ip.ip, lb: lb.id };
  }),
);
