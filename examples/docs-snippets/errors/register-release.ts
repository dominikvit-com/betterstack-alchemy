// file: src/release.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Box, Errors } from "./shared.ts";

const ErrorsToken = BetterStack.apiTokenFromConfig("BETTERSTACK_ERRORS_TOKEN");

export default class Releaser extends BetterStack.Cloud.Service<Releaser>()(
  "Releaser",
  { server: Box, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const register = yield* BetterStack.Errors.RegisterRelease(Errors, ErrorsToken);
    return {
      fetch: Effect.gen(function* () {
        const release = yield* register({ version: "1.4.2", environment: ["production"] });
        return yield* HttpServerResponse.json({ version: release.version ?? null });
      }).pipe(Effect.orDie),
    };
  }).pipe(Effect.provide(BetterStack.Errors.RegisterReleaseHttp)),
) {}
