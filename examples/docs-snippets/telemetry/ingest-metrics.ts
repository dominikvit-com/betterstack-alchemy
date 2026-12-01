// file: src/api.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Box } from "./shared.ts";

export const AppMetrics = BetterStack.Telemetry.Source("AppMetrics", { platform: "prometheus" });

export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  { server: Box, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const metrics = yield* BetterStack.Telemetry.IngestMetrics(AppMetrics);
    return {
      fetch: Effect.gen(function* () {
        yield* metrics({ name: "orders_total", counter: { value: 1 }, tags: { region: "eu" } });
        return HttpServerResponse.text("ok");
      }).pipe(Effect.orDie),
    };
  }).pipe(Effect.provide(BetterStack.Telemetry.IngestMetricsHttp)),
) {}
