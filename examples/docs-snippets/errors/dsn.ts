// file: src/api.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Redacted from "effect/Redacted";
import { Box, Errors } from "./shared.ts";

export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  { server: Box, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const dsn = yield* BetterStack.Errors.Dsn(Errors);
    return {
      fetch: Effect.gen(function* () {
        // Sentry.init({ dsn: Redacted.value(yield* dsn) }) once, at startup
        const value = yield* dsn;
        return HttpServerResponse.text(Redacted.value(value).length > 0 ? "ok" : "no dsn");
      }),
    };
  }).pipe(Effect.provide(BetterStack.Errors.DsnLive)),
) {}
