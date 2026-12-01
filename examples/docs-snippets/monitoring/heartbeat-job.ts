// file: src/jobs.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import { Box } from "./shared.ts";

export const ExportDone = BetterStack.Incidents.Heartbeat("ExportDone", {
  period: 86400,
  grace: 3600,
});

const runExport = Effect.log("exporting");

export default class Jobs extends BetterStack.Cloud.Service<Jobs>()(
  "Jobs",
  { server: Box, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    // #region bind
    const alive = yield* BetterStack.Incidents.SendHeartbeat(ExportDone);
    const watched = yield* BetterStack.Incidents.heartbeatJob(ExportDone);
    // #endregion bind
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const path = new URL(request.url, "http://jobs").pathname;
        if (path === "/health") return yield* HttpServerResponse.json({ ok: true });
        // #region ping
        if (path === "/ping") {
          yield* alive();
          return yield* HttpServerResponse.json({ done: "ping" });
        }
        // #endregion ping
        // #region job
        yield* watched(runExport);
        return yield* HttpServerResponse.json({ done: "export" });
        // #endregion job
      }).pipe(Effect.orDie),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        BetterStack.Incidents.SendHeartbeatHttp,
        BetterStack.Incidents.ReportHeartbeatHttp,
      ),
    ),
  ),
) {}
