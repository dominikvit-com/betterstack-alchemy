/**
 * The module-scope graph both Services share: one server behind a firewall,
 * a volume, and the Better Stack resources that watch the Services.
 */
import * as Effect from "effect/Effect";
import * as BetterStack from "../../../src/index.ts";

export const API_PORT = 3000;
export const PING_PORT = 3001;
export const VOLUME_PATH = "/data";
export const MARKER_FILE = `${VOLUME_PATH}/hello.txt`;

/** Inbound: SSH (the deploy needs it) and the two Services' ports. */
export const Wall = BetterStack.Cloud.Firewall("Wall", {});

export const WallRules = Effect.gen(function* () {
  const firewall = yield* Wall;
  const open = (id: string, port: number) =>
    BetterStack.Cloud.FirewallRule(id, {
      firewallId: firewall.id,
      direction: "inbound",
      protocol: "tcp",
      portFrom: port,
      ipAddresses: ["0.0.0.0/0", "::/0"],
    });
  return [yield* open("Ssh", 22), yield* open("Api", API_PORT), yield* open("Ping", PING_PORT)];
});

/**
 * The box both Services share. Alchemy gives it a deploy key and a
 * bootstrap that installs Node.js, so `Cloud.Service` can SSH in and run.
 */
export const Box = BetterStack.Cloud.Server(
  "Box",
  Effect.gen(function* () {
    const firewall = yield* Wall;
    return {
      serverType: "AM1",
      image: "ubuntu-26-04",
      firewallIds: [firewall.id],
    };
  }),
);

/** The volume both Services mount at {@link VOLUME_PATH}. */
export const Data = BetterStack.Cloud.Volume(
  "Data",
  Effect.gen(function* () {
    const server = yield* Box;
    return { serverId: server.id, sizeGb: 10, format: "ext4" as const };
  }),
);

// ---- Observability --------------------------------------------------------

/** Where the API's logs go. */
export const Logs = BetterStack.Telemetry.Source("Logs", { platform: "http" });

/** Where the API's exceptions go (a Sentry-compatible DSN). */
export const Errors = BetterStack.Errors.Application("Errors", { platform: "node_errors" });

/** The worker pings it every minute; silence for two raises an incident. */
export const WorkerAlive = BetterStack.Incidents.Heartbeat("WorkerAlive", {
  period: 60,
  grace: 60,
});
