import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { withCredentials } from "../BetterStackBindings.ts";
import * as Ingest from "../sdk/services/ingest.ts";
import { bindSource } from "./BindingHttp.ts";
import { IngestMetrics, type IngestMetricsClient } from "./IngestMetrics.ts";
import type { Source } from "./Source.ts";

/**
 * The HTTP implementation of {@link IngestMetrics} (`Ingest.ingestMetrics`
 * with the source's own token). Provide it on the host's implementation.
 *
 * @layer
 * @product Telemetry
 * @provides BetterStack.Telemetry.IngestMetrics
 */
export const IngestMetricsHttp = Layer.succeed(
  IngestMetrics,
  Effect.fn("BetterStack.Telemetry.IngestMetrics")(function* (source: Source) {
    const credentials = yield* bindSource("BetterStack.Telemetry.IngestMetrics", source);
    const ingest = withCredentials(Ingest.ingestMetrics, credentials);
    const client: IngestMetricsClient = (metrics) =>
      ingest({ metrics: Array.isArray(metrics) ? [...metrics] : [metrics as Ingest.Metric] }).pipe(
        Effect.asVoid,
      );
    return client;
  }),
);
