// file: src/shared.ts
// The server and Better Stack resources the snippets in this directory share.
import * as BetterStack from "betterstack-alchemy";

export { Box } from "../observability/shared.ts";

/** A plain HTTP log source, for the snippets that send JSON events without OpenTelemetry. */
export const AppLogs = BetterStack.Telemetry.Source("AppLogs", { platform: "http" });
