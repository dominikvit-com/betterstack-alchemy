// file: src/api.ts
import * as BetterStack from "betterstack-alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Box } from "./server.ts";

export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  {
    server: Box,
    main: import.meta.url,
    port: 3000,
    env: { GREETING: "hello" },
  },
  Effect.gen(function* () {
    return {
      fetch: Effect.gen(function* () {
        const greeting = yield* Config.String("GREETING");
        return HttpServerResponse.text(greeting);
      }).pipe(Effect.orDie),
    };
  }),
) {}
