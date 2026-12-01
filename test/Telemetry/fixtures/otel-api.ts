/**
 * The telemetry-export host: a `Cloud.Service` instrumented with Effect's
 * own OpenTelemetry — a named span per unit of work (`Effect.fn`),
 * attributes on the span, a structured log with annotations, a counter and
 * a histogram — and ONE `Telemetry.Export` layer sending traces, logs and
 * metrics to the `Otel` source.
 */
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Metric from "effect/Metric";
import * as BetterStack from "../../../src/index.ts";
import { TelemetryBox } from "./shared.ts";

/** An OpenTelemetry source: traces, logs and metrics in one. */
export const Otel = BetterStack.Telemetry.Source("Otel", { platform: "open_telemetry" });

const ordersPlaced = Metric.counter("orders_placed", { description: "Orders accepted" });
const orderValue = Metric.histogram("order_value_eur", {
  description: "Value of accepted orders",
  boundaries: [10, 50, 100, 500],
});

/** One unit of work: its own span, attributes on it, a log line, two metrics. */
export const placeOrder = Effect.fn("orders.place")(function* (orderId: string, value: number) {
  yield* Effect.annotateCurrentSpan({ "order.id": orderId, "order.value_eur": value });
  yield* Metric.update(ordersPlaced, 1);
  yield* Metric.update(orderValue, value);
  yield* Effect.logInfo("order placed").pipe(Effect.annotateLogs({ orderId }));
});

export default class OtelApi extends BetterStack.Cloud.Service<OtelApi>()(
  "OtelApi",
  { server: TelemetryBox, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url, "http://x");
        if (url.pathname === "/health") return yield* HttpServerResponse.json({ ok: true });
        const orderId = url.searchParams.get("id") ?? "o-1";
        yield* placeOrder(orderId, 42);
        return yield* HttpServerResponse.json({ orderId });
      }),
    };
  }).pipe(Effect.provide(BetterStack.Telemetry.Export({ source: Otel, serviceName: "otel-api" }))),
) {}
