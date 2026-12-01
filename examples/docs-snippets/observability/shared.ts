// file: src/shared.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

// #region box
/** One server; Alchemy gives it a deploy key so Services can reach it. */
export const Wall = BetterStack.Cloud.Firewall("Wall", {});

export const Box = BetterStack.Cloud.Server(
  "Box",
  Effect.gen(function* () {
    const firewall = yield* Wall;
    return { serverType: "AM1", image: "ubuntu-26-04", firewallIds: [firewall.id] };
  }),
);
// #endregion box

// #region watchers
/** Where the Services' traces, logs and metrics go: one OpenTelemetry source takes all three. */
export const Otel = BetterStack.Telemetry.Source("Otel", { platform: "open_telemetry" });

/** Where their exceptions go (a Sentry-compatible DSN). */
export const Errors = BetterStack.Errors.Application("Errors", { platform: "node_errors" });

/** The worker's job reports here every minute; a missed or failed run opens an incident. */
export const WorkerAlive = BetterStack.Incidents.Heartbeat("WorkerAlive", {
  period: 60,
  grace: 60,
});
// #endregion watchers
