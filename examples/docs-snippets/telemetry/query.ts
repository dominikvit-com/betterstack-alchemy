// file: src/api.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { AppLogs, Box } from "./shared.ts";

const QueryToken = BetterStack.apiTokenFromConfig("BETTERSTACK_TELEMETRY_QUERY_TOKEN");

export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  { server: Box, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const query = yield* BetterStack.Telemetry.Query(AppLogs, QueryToken);
    return {
      fetch: Effect.gen(function* () {
        const result = yield* query({
          query: "SELECT dt, raw FROM {{source}} WHERE level = 'error' ORDER BY dt DESC LIMIT 10",
          startTime: "now-1h",
        });
        return yield* HttpServerResponse.json(result.data?.attributes?.rows ?? []);
      }).pipe(Effect.orDie),
    };
  }).pipe(Effect.provide(BetterStack.Telemetry.QueryHttp)),
) {}
