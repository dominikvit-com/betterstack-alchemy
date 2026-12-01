// file: src/monitoring.ts
import * as BetterStack from "betterstack-alchemy";

/** The worker reports to it every minute; silence past the grace period opens an incident. */
export const WorkerAlive = BetterStack.Incidents.Heartbeat("WorkerAlive", {
  period: 60,
  grace: 60,
});
