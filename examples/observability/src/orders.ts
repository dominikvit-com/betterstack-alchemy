/**
 * The Api's domain code, instrumented with Effect's own OpenTelemetry: every
 * unit of work is a named span (`Effect.fn`), facts go on the span as
 * attributes, logs are structured (`Effect.annotateLogs`), and the business
 * numbers are `Metric`s. None of it knows about Better Stack: the one
 * `Telemetry.Export` layer on the Service sends it all to the `Otel` source.
 */
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";

/** Orders accepted, by currency. */
export const ordersPlaced = Metric.counter("orders_placed", {
  description: "Orders accepted",
  incremental: true,
});

/** Value of accepted orders. */
export const orderValue = Metric.histogram("order_value_eur", {
  description: "Value of accepted orders, in EUR",
  boundaries: [10, 50, 100, 500, 1000],
});

/** An order the Api refuses. */
export class InvalidOrder extends Data.TaggedError("InvalidOrder")<{ readonly reason: string }> {}

/** Check an order: its own span, the reason on the span when it fails. */
export const validateOrder = Effect.fn("orders.validate")(function* (valueEur: number) {
  if (!Number.isFinite(valueEur) || valueEur <= 0) {
    yield* Effect.annotateCurrentSpan({ "order.rejected_reason": "non-positive value" });
    return yield* new InvalidOrder({ reason: "non-positive value" });
  }
});

/** Place an order: a span with the order's id and value, a log line, two metrics. */
export const placeOrder = Effect.fn("orders.place")(function* (orderId: string, valueEur: number) {
  yield* Effect.annotateCurrentSpan({ "order.id": orderId, "order.value_eur": valueEur });
  yield* validateOrder(valueEur);
  yield* Metric.update(ordersPlaced, 1);
  yield* Metric.update(orderValue, valueEur);
  yield* Effect.logInfo("order placed").pipe(Effect.annotateLogs({ orderId, valueEur }));
  return { orderId, valueEur };
});
