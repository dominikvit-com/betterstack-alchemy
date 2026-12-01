// file: src/api.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { AppLogs, Box } from "./shared.ts";

export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  { server: Box, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const logs = yield* BetterStack.Telemetry.IngestLogs(AppLogs);
    return {
      fetch: Effect.gen(function* () {
        yield* logs([{ message: "order placed", orderId: "o-1" }]);
        return HttpServerResponse.text("ok");
      }).pipe(Effect.orDie),
    };
  }).pipe(Effect.provide(BetterStack.Telemetry.IngestLogsHttp)),
) {}
