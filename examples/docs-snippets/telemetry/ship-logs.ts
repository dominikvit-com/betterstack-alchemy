// file: src/api.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { AppLogs, Box } from "./shared.ts";

export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  { server: Box, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    return {
      fetch: Effect.gen(function* () {
        yield* Effect.logInfo("order placed").pipe(Effect.annotateLogs({ orderId: "o-1" }));
        return HttpServerResponse.text("ok");
      }),
    };
  }).pipe(Effect.provide(BetterStack.Telemetry.ShipLogs(AppLogs))),
) {}
