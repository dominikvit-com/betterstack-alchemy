// file: src/monitoring.ts
import * as BetterStack from "betterstack-alchemy";

/** The worker reports to it every minute; silence past the grace period opens an incident. */
export const WorkerAlive = BetterStack.Incidents.Heartbeat("WorkerAlive", {
  period: 60,
  grace: 60,
});

/** Where the Services' traces, logs and metrics go. */
export const Otel = BetterStack.Telemetry.Source("Otel", { platform: "open_telemetry" });

/** Where the Api's exceptions go: a Sentry-compatible DSN. */
export const Errors = BetterStack.Errors.Application("Errors", { platform: "node_errors" });
