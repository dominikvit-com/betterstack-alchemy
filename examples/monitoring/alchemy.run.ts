/**
 * The JSDoc examples of the exemplar resources (`Incidents.Monitor`,
 * `Incidents.MonitorGroup`, `Incidents.HeartbeatGroup`, `Cloud.SshKey`,
 * `Cloud.Network`) in one stack, so `bun run typecheck` checks them.
 *
 *   BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a bunx alchemy deploy examples/monitoring/alchemy.run.ts
 */
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";

export default Alchemy.Stack(
  "BetterStackMonitoring",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // Incidents.Monitor
    const api = yield* BetterStack.Incidents.Monitor("api", {
      url: "https://api.example.com/health",
      monitorType: "status",
      checkFrequency: 60,
    });
    yield* BetterStack.Incidents.Monitor("admin", {
      url: "https://admin.example.com",
      monitorType: "keyword",
      requiredKeyword: "Dashboard",
      authUsername: "monitor",
      authPassword: Redacted.make(process.env.ADMIN_PASSWORD ?? ""),
      regions: ["us", "eu"],
    });
    const existing = BetterStack.Incidents.Monitor.lookup({ id: "123456" });

    // Incidents.MonitorGroup
    const group = yield* BetterStack.Incidents.MonitorGroup("public", {
      name: "Public endpoints",
      sortIndex: 1,
    });
    yield* BetterStack.Incidents.Monitor("site", {
      url: "https://example.com",
      monitorType: "status",
      monitorGroupId: group.id,
    });

    // Incidents.HeartbeatGroup
    const jobs = yield* BetterStack.Incidents.HeartbeatGroup("jobs", { name: "Nightly jobs" });

    // Cloud.SshKey
    const key = yield* BetterStack.Cloud.SshKey("deploy", {
      publicKey:
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEF0uIiLF54lpavoiG7O95cChLJ80vbi0Nh08Kf3+G/a me@example.com",
    });
    yield* BetterStack.Cloud.SshKey("laptop", {
      slug: "my-laptop",
      publicKey:
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEF0uIiLF54lpavoiG7O95cChLJ80vbi0Nh08Kf3+G/a me@example.com",
      metadata: { owner: "platform" },
    });
    const laptop = BetterStack.Cloud.SshKey.lookup({ slug: "my-laptop" });

    // Cloud.Network
    const network = yield* BetterStack.Cloud.Network("private", {
      ipPrefix: "10.0.0.0",
      ipPrefixLength: 24,
    });
    yield* BetterStack.Cloud.Network("backend", {
      name: "backend",
      ipPrefix: "10.1.0.0",
      ipPrefixLength: 16,
      availabilityZone: "us-west-2a",
    });
    const otherNetwork = BetterStack.Cloud.Network.lookup({ id: "42" });

    return {
      apiMonitorId: api.id,
      existingMonitorUrl: existing.url,
      heartbeatGroupId: jobs.id,
      sshKey: key.slug,
      laptopKey: laptop.publicKey,
      networkId: network.id,
      otherNetworkName: otherNetwork.name,
    };
  }),
);
