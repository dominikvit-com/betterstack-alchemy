/**
 * Graceful-stop fixture: `/slow` answers after 1.5 s; a background runner
 * registers a finalizer that writes `flushed` to `FINALIZER_FILE` (what a
 * log shipper or OTLP exporter does at shutdown).
 */
import { writeFileSync } from "node:fs";
import { ServerHost } from "alchemy/Runtime/Process";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as BetterStack from "../../../../src/index.ts";
import { API_PORT, Box } from "./shared.ts";

export default class Graceful extends BetterStack.Cloud.Service<Graceful>()(
  "Graceful",
  { server: Box, main: import.meta.url, port: API_PORT },
  Effect.gen(function* () {
    const host = yield* ServerHost;
    yield* host.run(
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            const file = process.env.FINALIZER_FILE;
            if (file !== undefined) writeFileSync(file, "flushed");
          }),
        );
        return yield* Effect.never;
      }),
    );
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url, "http://service");
        if (url.pathname === "/slow") {
          yield* Effect.sleep("1500 millis");
          return HttpServerResponse.text("done");
        }
        return yield* HttpServerResponse.json({ ok: true });
      }),
    };
  }),
) {}
