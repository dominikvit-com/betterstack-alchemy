/**
 * The Telemetry bindings' host: a `Cloud.Service` that binds a log source
 * (`IngestLogs`), a metrics source (`IngestMetrics`) and the Query API
 * (`Query`), ships its own Effect logs (`ShipLogs`), and exercises each
 * over HTTP. Deployed offline by
 * `Bindings.test.ts`, then bundled and run with the local `node`.
 */
import { ServerHost } from "alchemy/Runtime/Process";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../../src/index.ts";
import { AppLogs, AppMetrics, QueryToken, TelemetryBox } from "./shared.ts";

export default class TelemetryApi extends BetterStack.Cloud.Service<TelemetryApi>()(
  "TelemetryApi",
  { server: TelemetryBox, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const logs = yield* BetterStack.Telemetry.IngestLogs(AppLogs);
    const metrics = yield* BetterStack.Telemetry.IngestMetrics(AppMetrics);
    const query = yield* BetterStack.Telemetry.Query(AppLogs, QueryToken);
    // A background loop (ServerHost.run) using a runtime-only client.
    const inHost = yield* BetterStack.withHostRuntime;
    const host = yield* ServerHost;
    yield* host.run(inHost(logs({ message: "background started" }).pipe(Effect.ignore)));
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const path = new URL(request.url, "http://x").pathname;
        if (path === "/health") return yield* HttpServerResponse.json({ ok: true });
        if (path === "/log") {
          yield* logs([{ message: "order placed", orderId: "o-1" }]);
          return yield* HttpServerResponse.json({ sent: 1 });
        }
        if (path === "/metric") {
          yield* metrics({ name: "orders_total", counter: { value: 1 }, tags: { region: "eu" } });
          return yield* HttpServerResponse.json({ sent: 1 });
        }
        if (path === "/ship") {
          yield* Effect.logInfo("shipped line").pipe(Effect.annotateLogs({ orderId: "o-1" }));
          return yield* HttpServerResponse.json({ logged: 1 });
        }
        if (path === "/query") {
          const result = yield* query({
            query: "SELECT dt, raw FROM {{source}}",
            startTime: "now-1h",
          });
          return yield* HttpServerResponse.json({ rows: result.data?.attributes?.rows ?? [] });
        }
        return HttpServerResponse.text("not found", { status: 404 });
      }).pipe(
        Effect.catch((error) =>
          HttpServerResponse.json(
            { error: (error as { _tag?: string })._tag ?? "unknown" },
            { status: 502 },
          ),
        ),
        Effect.orDie,
      ),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        BetterStack.Telemetry.IngestLogsHttp,
        BetterStack.Telemetry.IngestMetricsHttp,
        BetterStack.Telemetry.QueryHttp,
        BetterStack.Telemetry.ShipLogs(AppLogs, { window: "200 millis" }),
      ),
    ),
  ),
) {}
