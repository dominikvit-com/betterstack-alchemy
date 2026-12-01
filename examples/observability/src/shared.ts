/**
 * The module-scope graph of the observability example: one server, and the
 * Better Stack resources that watch the two Services on it.
 */
import * as Effect from "effect/Effect";
import * as BetterStack from "../../../src/index.ts";

export const API_PORT = 3000;

/** Inbound: SSH (the deploy needs it) and the Api's port. */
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
  return [yield* open("Ssh", 22), yield* open("Api", API_PORT)];
});

export const Box = BetterStack.Cloud.Server(
  "Box",
  Effect.gen(function* () {
    const firewall = yield* Wall;
    return { serverType: "AM1", image: "ubuntu-26-04", firewallIds: [firewall.id] };
  }),
);

// ---- Observability --------------------------------------------------------

/**
 * Where both Services' OpenTelemetry goes: an OpenTelemetry source takes
 * traces, logs and metrics. Each Service exports to it with ONE layer,
 * `BetterStack.Telemetry.Export({ source: Otel })`.
 */
export const Otel = BetterStack.Telemetry.Source("Otel", { platform: "open_telemetry" });

/** Where the Api's exceptions go: the DSN reaches the Api through `Errors.Dsn`. */
export const Errors = BetterStack.Errors.Application("Errors", { platform: "node_errors" });

/** The worker's job reports here every run; a missed or failed run opens an incident. */
export const JobDone = BetterStack.Incidents.Heartbeat("JobDone", { period: 300, grace: 120 });
