// file: src/infra.ts
import * as BetterStack from "betterstack-alchemy";

// #region team
export const Health = BetterStack.Incidents.Monitor("Health", {
  url: "https://api.example.com/health",
  monitorType: "status",
  teamId: "t123",
});
// #endregion team

// #region zone
export const Box = BetterStack.Cloud.Server("Box", {
  serverType: "AM1",
  image: "ubuntu-26-04",
  availabilityZone: "us-west-2a",
});
// #endregion zone

// #region monitor
export const ApiUp = BetterStack.Incidents.Monitor("ApiUp", {
  url: "https://api.example.com/health",
  monitorType: "status",
  checkFrequency: 60,
});
// #endregion monitor

// #region heartbeat
export const NightlyBackup = BetterStack.Incidents.Heartbeat("NightlyBackup", {
  period: 86400,
  grace: 3600,
});
// #endregion heartbeat

// #region source
export const Logs = BetterStack.Telemetry.Source("Logs", { platform: "http" });
// #endregion source

// #region errors
export const Errors = BetterStack.Errors.Application("Errors", { platform: "node_errors" });
// #endregion errors
