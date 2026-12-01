// file: src/api.ts
import * as BetterStack from "betterstack-alchemy";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import { Box, Errors, Otel } from "./shared.ts";

// #region work
const ordersPlaced = Metric.counter("orders_placed", {
  description: "Orders accepted",
  incremental: true,
});
const orderValue = Metric.histogram("order_value_eur", {
  description: "Value of accepted orders, in EUR",
  boundaries: [10, 50, 100, 500, 1000],
});

class InvalidOrder extends Data.TaggedError("InvalidOrder")<{ readonly reason: string }> {}

/** Check an order: a span of its own, the reason on the span when it fails. */
const validateOrder = Effect.fn("orders.validate")(function* (valueEur: number) {
  if (!Number.isFinite(valueEur) || valueEur <= 0) {
    yield* Effect.annotateCurrentSpan({ "order.rejected_reason": "non-positive value" });
    return yield* new InvalidOrder({ reason: "non-positive value" });
  }
});

/** Place an order: a span with the order's id and value, two metrics, a log line. */
const placeOrder = Effect.fn("orders.place")(function* (orderId: string, valueEur: number) {
  yield* Effect.annotateCurrentSpan({ "order.id": orderId, "order.value_eur": valueEur });
  yield* validateOrder(valueEur);
  yield* Metric.update(ordersPlaced, 1);
  yield* Metric.update(orderValue, valueEur);
  yield* Effect.logInfo("order placed").pipe(Effect.annotateLogs({ orderId, valueEur }));
  return { orderId, valueEur };
});
// #endregion work

export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  { server: Box, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    // #region bind
    // Binds SENTRY_DSN into the Api's environment; a Sentry SDK's init() reads it.
    yield* BetterStack.Errors.Dsn(Errors);
    // #endregion bind
    return {
      // #region handler
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url, "http://api");
        if (url.pathname === "/health") {
          return yield* HttpServerResponse.json({ ok: true });
        }
        if (url.pathname === "/orders" && request.method === "POST") {
          const order = yield* placeOrder(
            url.searchParams.get("id") ?? crypto.randomUUID(),
            Number(url.searchParams.get("value") ?? "0"),
          );
          return yield* HttpServerResponse.json(order, { status: 201 });
        }
        return HttpServerResponse.text("Not found", { status: 404 });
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
      // #endregion handler
    };
  }).pipe(
    // #region provide
    Effect.provide(
      Layer.mergeAll(
        BetterStack.Telemetry.Export({ source: Otel, serviceName: "api" }),
        BetterStack.Errors.DsnLive,
      ),
    ),
    // #endregion provide
  ),
) {}
