/**
 * Reference data and lookups in one stack: the server type, image and
 * PostgreSQL version come from the Cloud catalog at plan time, an existing
 * network and escalation policy are referenced by lookup (never created,
 * changed or deleted by this stack), and the addresses Better Stack's uptime
 * monitors probe from are allowlisted in a `Cloud.Firewall`.
 *
 *   BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
 *   NETWORK_ID=… ESCALATION_POLICY_ID=… bunx alchemy deploy examples/lookups/alchemy.run.ts
 *
 * Deploying it creates a server and a managed PostgreSQL instance, which bill.
 *
 * The reference functions keep their typed errors (`ReferenceNotFound` and
 * the SDK's) for plain Effect code. A stack program may only fail with
 * `ConfigError`, so the plan-time reads below end with `Effect.orDie`: a
 * miss stops the plan, the way a `lookup` that finds nothing does.
 */
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";

export default Alchemy.Stack(
  "BetterStackLookups",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // Reference data, read at plan time with the stack's credentials and zone.
    const { serverType, image, postgresVersion, smallestPlan, monitors } = yield* Effect.all({
      serverType: BetterStack.Cloud.findServerType({ minVcpu: 2, family: "AM" }),
      image: BetterStack.Cloud.findImage({ distribution: "ubuntu", lts: true }),
      postgresVersion: BetterStack.Cloud.latestPostgresVersion(),
      smallestPlan: Effect.map(
        BetterStack.Cloud.postgresTypes(),
        (plans) =>
          plans
            .filter((plan) => plan.availability !== "unavailable")
            .sort((a, b) => (a.vcpu ?? 0) - (b.vcpu ?? 0))[0],
      ),
      monitors: BetterStack.Incidents.monitorIps({ clusters: ["eu", "us"] }),
    }).pipe(Effect.orDie);

    // Objects this stack doesn't manage, referenced by lookup.
    const network = BetterStack.Cloud.Network.lookup({ id: process.env.NETWORK_ID ?? "1" });
    const policy = BetterStack.Incidents.EscalationPolicy.lookup({
      id: process.env.ESCALATION_POLICY_ID ?? "1",
    });
    const deployKey = BetterStack.Cloud.SshKey.lookup({ slug: "deploy" });

    // Only Better Stack's monitors (and SSH from anywhere) reach the server.
    const firewall = yield* BetterStack.Cloud.Firewall("monitors-only", {
      rules: [
        { direction: "inbound", protocol: "tcp", portFrom: 22, ipAddresses: ["0.0.0.0/0", "::/0"] },
        { direction: "inbound", protocol: "tcp", portFrom: 443, ipAddresses: [...monitors.cidrs] },
        { direction: "outbound", protocol: "any", portFrom: 0, ipAddresses: ["0.0.0.0/0", "::/0"] },
      ],
    });

    const server = yield* BetterStack.Cloud.Server("web", {
      serverType: serverType.name!,
      image: image.slug!,
      sshKeys: [deployKey.slug],
      networkIds: [network.id],
      firewallIds: [firewall.id],
    });

    const database = yield* BetterStack.Cloud.Postgres("db", {
      type: smallestPlan?.name ?? "PG1",
      engineVersion: postgresVersion,
      networkIds: [network.id],
    });

    const monitor = yield* BetterStack.Incidents.Monitor("web", {
      url: Output.interpolate`https://${server.ipv4}/health`,
      monitorType: "status",
      escalationPolicyId: policy.id,
    });

    return {
      serverType: serverType.name,
      image: image.slug,
      postgresVersion,
      server: server.id,
      database: database.id,
      monitor: monitor.id,
      allowlisted: monitors.ips.length,
    };
  }),
);
