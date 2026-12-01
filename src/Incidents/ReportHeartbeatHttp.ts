import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { noCredentials, withCredentials } from "../BetterStackBindings.ts";
import * as HeartbeatApi from "../sdk/services/heartbeat.ts";
import { bindHeartbeat } from "./BindingHttp.ts";
import type { Heartbeat } from "./Heartbeat.ts";
import { ReportHeartbeat, type ReportHeartbeatClient } from "./ReportHeartbeat.ts";

const TAG = "BetterStack.Incidents.ReportHeartbeat";

/**
 * The HTTP implementation of {@link ReportHeartbeat}
 * (`POST <heartbeat url>/<exit code>`). Provide it on the host's implementation.
 *
 * @layer
 * @product Incidents
 * @provides BetterStack.Incidents.ReportHeartbeat
 */
export const ReportHeartbeatHttp = Layer.succeed(
  ReportHeartbeat,
  Effect.fn(TAG)(function* (heartbeat: Heartbeat) {
    const url = yield* bindHeartbeat(TAG, heartbeat);
    const report = withCredentials(HeartbeatApi.reportHeartbeat, noCredentials);
    const client: ReportHeartbeatClient = (exitCode, output) =>
      Effect.flatMap(url, (u) =>
        report({ url: u, exitCode, ...(output !== undefined ? { output } : {}) }),
      ).pipe(Effect.asVoid);
    return client;
  }),
);
