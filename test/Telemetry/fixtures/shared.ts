/**
 * Module-scope declarations the Telemetry binding fixtures share, as a user
 * writes them: the server the fixture Service runs on, the sources it binds,
 * and the explicit API token the `Query` binding takes.
 */
import * as BetterStack from "../../../src/index.ts";

/** The box the fixture Service deploys onto (offline: the mock's team). */
export const TelemetryBox = BetterStack.Cloud.Server("TelemetryBox", {
  serverType: "AM1",
  image: "ubuntu-26-04",
  ...(process.env.BETTERSTACK_TEST_MODE === "live" ? {} : { teamId: "t1" }),
});

/** A log source: `IngestLogs` and `ShipLogs` write into it, `Query` reads it. */
export const AppLogs = BetterStack.Telemetry.Source("AppLogs", { platform: "http" });

/** A metrics source (`prometheus` takes pushed metrics). */
export const AppMetrics = BetterStack.Telemetry.Source("AppMetrics", { platform: "prometheus" });

/**
 * The explicit API token `Query` binds: read from this variable of the
 * deploying process (the test sets it), never from the deployer's own
 * Better Stack credentials.
 */
export const QueryToken = BetterStack.apiTokenFromConfig("BINDINGS_TEST_QUERY_TOKEN");
