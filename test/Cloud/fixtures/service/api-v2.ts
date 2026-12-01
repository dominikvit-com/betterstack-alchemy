/**
 * The next version of the `api.ts` fixture (only `VERSION` differs). HTTP Service fixture: `/health`; `/` greets with `Config.String("GREETING")`,
 * reports whether `Config.Redacted("API_SECRET")` arrived and the code
 * `VERSION` (`api-v2.ts` is the same Service with the next version);
 * `/file` returns the contents of the file `Config.String("READ_FILE")` names
 * (a file on a mounted volume, in the live suite).
 */
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../../../src/index.ts";
import { API_PORT, Box } from "./shared.ts";

export const VERSION = "v2";

export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  { server: Box, main: import.meta.url, port: API_PORT, env: { GREETING: "hello" } },
  Effect.gen(function* () {
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url, "http://service");
        if (url.pathname === "/health") {
          return yield* HttpServerResponse.json({ ok: true });
        }
        if (url.pathname === "/file") {
          const fs = yield* FileSystem.FileSystem;
          return HttpServerResponse.text(
            yield* fs.readFileString(yield* Config.String("READ_FILE")),
          );
        }
        const greeting = yield* Config.String("GREETING");
        const secret = yield* Config.option(Config.Redacted("API_SECRET"));
        return yield* HttpServerResponse.json({
          greeting,
          secretLength: Option.match(secret, {
            onNone: () => 0,
            onSome: (value) => Redacted.value(value).length,
          }),
          stack: yield* Config.String("ALCHEMY_STACK_NAME"),
          version: VERSION,
        });
      }).pipe(Effect.orDie),
    };
  }),
) {}
