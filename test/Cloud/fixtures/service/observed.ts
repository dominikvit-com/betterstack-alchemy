/**
 * Observability fixture: the class's props are an Effect that yields
 * Better Stack resources and passes their secrets into `env` (the
 * `examples/cloud-service` pattern). Proves the props Effect is skipped at
 * runtime and the values arrive through the env file.
 */
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../../../src/index.ts";
import { API_PORT, Box } from "./shared.ts";

export const Logs = BetterStack.Telemetry.Source("Logs", { platform: "http" });

export default class Observed extends BetterStack.Cloud.Service<Observed>()(
  "Observed",
  Effect.gen(function* () {
    const logs = yield* Logs;
    return {
      server: Box,
      main: import.meta.url,
      port: API_PORT,
      env: { BETTERSTACK_SOURCE_TOKEN: logs.token, BETTERSTACK_INGESTING_HOST: logs.ingestingHost },
    };
  }),
  Effect.gen(function* () {
    return {
      fetch: Effect.gen(function* () {
        const token = yield* Config.Redacted("BETTERSTACK_SOURCE_TOKEN");
        const host = yield* Config.String("BETTERSTACK_INGESTING_HOST");
        return yield* HttpServerResponse.json({ host, tokenLength: Redacted.value(token).length });
      }).pipe(Effect.orDie),
    };
  }),
) {}
