// file: src/api.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Box } from "./server.ts";

export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  { server: Box, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        // #region health
        if (new URL(request.url, "http://service").pathname === "/health") {
          return yield* HttpServerResponse.json({ ok: true });
        }
        // #endregion health
        return HttpServerResponse.text("hello from Better Stack Cloud");
      }),
    };
  }),
) {}
