/**
 * The same `TelemetryApi` Service as `telemetry-api.ts` with its metrics and
 * query bindings removed: a redeploy must drop their env.
 */
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as BetterStack from "../../../src/index.ts";
import { AppLogs, TelemetryBox } from "./shared.ts";

export default class TelemetryApi extends BetterStack.Cloud.Service<TelemetryApi>()(
  "TelemetryApi",
  { server: TelemetryBox, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const logs = yield* BetterStack.Telemetry.IngestLogs(AppLogs);
    return {
      fetch: Effect.gen(function* () {
        yield* logs({ message: "v2" });
        return yield* HttpServerResponse.json({ ok: true });
      }).pipe(Effect.orDie),
    };
  }).pipe(Effect.provide(BetterStack.Telemetry.IngestLogsHttp)),
) {}
