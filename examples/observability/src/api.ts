/**
 * `Api`: an HTTP Service instrumented with Effect's OpenTelemetry
 * (`src/orders.ts`) and exported with ONE layer,
 * `Telemetry.Export({ source: Otel })`: its spans, logs and metrics reach
 * the `Otel` source. A Sentry SDK gets the `Errors` DSN (`Errors.Dsn`). The
 * host receives the source's own token and the DSN, and no API token.
 */
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../../src/index.ts";
import { placeOrder } from "./orders.ts";
import { API_PORT, Box, Errors, Otel } from "./shared.ts";

export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  { server: Box, main: import.meta.url, port: API_PORT },
  Effect.gen(function* () {
    // Binds SENTRY_DSN; a Sentry SDK in this process reads it by itself.
    yield* BetterStack.Errors.Dsn(Errors);
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url, "http://api");
        if (url.pathname === "/health") return yield* HttpServerResponse.json({ ok: true });
        if (url.pathname === "/orders" && request.method === "POST") {
          const order = yield* placeOrder(
            url.searchParams.get("id") ?? "unknown",
            Number(url.searchParams.get("value") ?? "0"),
          );
          return yield* HttpServerResponse.json(order, { status: 201 });
        }
        return HttpServerResponse.text("not found", { status: 404 });
      }).pipe(
        Effect.catchTag("InvalidOrder", (error) =>
          Effect.logWarning("order refused").pipe(
            Effect.annotateLogs({ reason: error.reason }),
            Effect.andThen(HttpServerResponse.json({ error: error.reason }, { status: 422 })),
          ),
        ),
        Effect.withSpan("api.request"),
        Effect.orDie,
      ),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        BetterStack.Errors.DsnLive,
        BetterStack.Telemetry.Export({ source: Otel, serviceName: "api" }),
      ),
    ),
  ),
) {}
