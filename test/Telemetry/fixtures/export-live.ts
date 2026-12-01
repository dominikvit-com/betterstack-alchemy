/**
 * The host `Export.live.test.ts` runs with the local `node` against a REAL
 * throwaway source: Effect-instrumented work (a named span with
 * attributes, a structured log, a counter) exported with
 * `Telemetry.Export`, and one plain event through `IngestLogs`. The server
 * is declared only because a `Cloud.Service` needs one; it is never deployed
 * (the test binds the same layers onto `Test.FakeHost` to get the env).
 */
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as BetterStack from "../../../src/index.ts";
import { TelemetryBox } from "./shared.ts";

/** The throwaway source; its name is given by the live test at deploy. */
export const LiveOtel = BetterStack.Telemetry.Source(
  "LiveOtel",
  // Read when the stack deploys (after the test set it), not at import.
  Effect.sync(() => ({
    name: process.env.EXPORT_LIVE_SOURCE_NAME ?? "export-live",
    platform: "open_telemetry" as const,
  })),
);

/** The marker every exported item carries, so the query can find this run's data (read at runtime). */
const MARKER = process.env.EXPORT_LIVE_MARKER ?? "export-live";

const liveOrders = Metric.counter("export_live_orders", { incremental: true });

const placeOrder = Effect.fn("export_live.place_order")(function* (orderId: string) {
  yield* Effect.annotateCurrentSpan({ "order.id": orderId, "test.marker": MARKER });
  yield* Metric.update(liveOrders, 1);
  yield* Effect.logInfo("export live order").pipe(Effect.annotateLogs({ orderId, marker: MARKER }));
});

/** What the host binds: the export layer and `IngestLogs`, both on `LiveOtel`. */
export const liveBindings = Effect.gen(function* () {
  return yield* BetterStack.Telemetry.IngestLogs(LiveOtel);
}).pipe(
  Effect.provide(
    Layer.mergeAll(
      BetterStack.Telemetry.IngestLogsHttp,
      BetterStack.Telemetry.Export({ source: LiveOtel, serviceName: "export-live" }),
    ),
  ),
);

export default class LiveApi extends BetterStack.Cloud.Service<LiveApi>()(
  "LiveApi",
  { server: TelemetryBox, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const logs = yield* BetterStack.Telemetry.IngestLogs(LiveOtel);
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url, "http://x");
        if (url.pathname === "/health") return yield* HttpServerResponse.json({ ok: true });
        if (url.pathname === "/log") {
          yield* logs({ message: "export live ingest", marker: MARKER });
          return yield* HttpServerResponse.json({ sent: 1 });
        }
        yield* placeOrder(url.searchParams.get("id") ?? "o-1");
        return yield* HttpServerResponse.json({ ok: true });
      }).pipe(
        Effect.catch((error) =>
          HttpServerResponse.json(
            { error: (error as { _tag?: string })._tag ?? "unknown" },
            { status: 502 },
          ),
        ),
      ),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        BetterStack.Telemetry.IngestLogsHttp,
        BetterStack.Telemetry.Export({ source: LiveOtel, serviceName: "export-live" }),
      ),
    ),
  ),
) {}
