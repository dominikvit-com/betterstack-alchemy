// Adapted from @alchemy.run/axiom@2.0.0-beta.87 (Apache-2.0), src/Telemetry.ts; modified.
/**
 * OpenTelemetry export to Better Stack — the port of `@alchemy.run/axiom`'s
 * `Telemetry` (published 2.0.0-beta.87). Here it is {@link Export}
 * (`BetterStack.Telemetry.Export`), because `Telemetry.Telemetry` reads
 * badly; `Telemetry` stays as a deprecated alias.
 *
 * Two halves:
 *
 * - {@link Export}: a binding layer for a deployed host (a
 *   `Cloud.Service`, a Worker, a Lambda). Built during the host's init, it
 *   binds the source's OTLP endpoints and its token's `Authorization` header
 *   (as a secret) through `alchemy/Telemetry`'s `layerOtlp`; at runtime
 *   Alchemy's built-in exporter ships the host's spans, logs and metrics.
 * - {@link otlpLayer} / {@link otlpLayerFromEnv}: a plain Effect layer from explicit
 *   `{ token, ingestingHost }` (or the environment), for the stack's OWN
 *   telemetry — provide it to the stack program (or any script) and the
 *   deploy's spans and logs go to the source.
 *
 * What Better Stack's endpoint facts change against Axiom's:
 *
 * - one credential: the source's own token routes the data, so there is no
 *   dataset header (`X-Axiom-Dataset` / `X-Axiom-Metrics-Dataset`) and no
 *   separate ingest `ApiToken` resource — the token is the source's;
 * - one source takes all three signals (`open_telemetry` platform), so a
 *   single `source` is enough; per-signal sources are optional;
 * - the endpoint is per source: `https://<ingestingHost>/v1/{traces,logs,metrics}`,
 *   read from the source's `ingestingHost` attribute.
 *
 * Wire format (installed `effect@4.1.7` + `alchemy@2.0.0-beta.87`): on a host,
 * Alchemy's runtime exporter (`alchemy/TelemetryRuntime`) sends traces and logs
 * as OTLP/HTTP JSON (`Content-Type: application/json`) and metrics as
 * OTLP/HTTP protobuf (`application/x-protobuf`), uncompressed; `layerOtlp`
 * does not let a caller change that. {@link otlpLayer} sends the same split.
 * A real Better Stack source accepted exactly that (traces and logs 200 `{}`,
 * metrics 200) and the data was queryable seconds later
 * (`test/Telemetry/Export.live.test.ts`, run 2026-12-01).
 *
 * @see https://betterstack.com/docs/logs/open-telemetry/
 *
 * @module
 */
import type { Input } from "alchemy/Input";
import * as Output from "alchemy/Output";
import { layerOtlp, type OtlpSignalOptions } from "alchemy/Telemetry";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as OtlpLogger from "effect/observability/OtlpLogger";
import * as OtlpMetrics from "effect/observability/OtlpMetrics";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import * as OtlpTracer from "effect/observability/OtlpTracer";
import * as Redacted from "effect/Redacted";
import { ingestEndpoint } from "../sdk/credentials.ts";
import { otlpHeaders, otlpUrl, type OtlpSignal } from "./OtelHeaders.ts";
import type { Source } from "./Source.ts";

/** A source passed to the layer: the declaration (an Effect) or the yielded resource. */
export type ResourceInput<T> = T | Effect.Effect<T, never, any>;

/** Options of {@link Export}. */
export interface ExportProps {
  /**
   * The source every signal goes to, unless a per-signal source is given.
   * An OpenTelemetry source (`platform: "open_telemetry"`) takes all three.
   */
  source?: ResourceInput<Source> | undefined;
  /** Source for traces (overrides {@link source}). */
  traces?: ResourceInput<Source> | undefined;
  /** Source for logs (overrides {@link source}). */
  logs?: ResourceInput<Source> | undefined;
  /** Source for metrics (overrides {@link source}). */
  metrics?: ResourceInput<Source> | undefined;
  /**
   * The exported `service.name`.
   * @default the host's physical name
   */
  serviceName?: Input<string> | undefined;
}

const instance = <T>(resource: ResourceInput<T>): Effect.Effect<T> =>
  Effect.isEffect(resource) ? (resource as Effect.Effect<T>) : Effect.succeed(resource);

const signal = (source: Source | undefined, path: OtlpSignal): OtlpSignalOptions | undefined =>
  source === undefined
    ? undefined
    : {
        // Casts: in the deploy program the attributes are Outputs, but the resource type
        // declares the resolved values.
        url: Output.map(source.ingestingHost as unknown as Output.Output<string>, (host) =>
          otlpUrl(host, path),
        ),
        headers: {
          Authorization: Output.map(
            source.token as unknown as Output.Output<string | Redacted.Redacted<string>>,
            (token) => otlpHeaders(token).Authorization,
          ),
        },
      };

/**
 * Export a host's OpenTelemetry (spans, logs, metrics) to a Better Stack
 * source.
 *
 * A binding layer over `alchemy/Telemetry`'s `layerOtlp`: building it in the
 * host's init binds each signal's endpoint (`https://<ingestingHost>/v1/…`)
 * and `Authorization: Bearer <source token>` (a secret) onto the host; at
 * runtime Alchemy's built-in exporter ships each signal — flushed per event
 * on Workers/Lambda, batched for the process's life on a `Cloud.Service`.
 * Composes with other `layerOtlp` destinations.
 *
 * **Right after the source is created.** A new source's ingesting host
 * refuses its token for a few seconds (401); `Telemetry.Source` only
 * reports a create done once the token is accepted, and every host that
 * binds the source is deployed after it, so a host in the same stack never
 * sees that window.
 *
 * **Credential.** The host receives the source's own token: it can only
 * write into that source.
 *
 * **Cost.** Spans, logs and metrics count against the team's telemetry
 * ingestion; sample high-volume traces.
 *
 * @see https://betterstack.com/docs/logs/open-telemetry/
 *
 * ### Exporting a Cloud.Service's telemetry
 * Instrument with Effect itself — named spans (`Effect.fn`), attributes on
 * the span, structured logs with annotations, `Metric`s — and provide ONE
 * `Export` layer: traces, logs and metrics all reach the source.
 *
 * **Example:** A handler instrumented with Effect, exported to one source
 * ```typescript
 * export const Otel = BetterStack.Telemetry.Source("Otel", { platform: "open_telemetry" });
 *
 * const ordersPlaced = Metric.counter("orders_placed", { description: "Orders accepted" });
 *
 * const placeOrder = Effect.fn("orders.place")(function* (orderId: string) {
 *   yield* Effect.annotateCurrentSpan({ "order.id": orderId });
 *   yield* Metric.update(ordersPlaced, 1);
 *   yield* Effect.logInfo("order placed").pipe(Effect.annotateLogs({ orderId }));
 * });
 *
 * export default class Api extends BetterStack.Cloud.Service<Api>()(
 *   "Api",
 *   { server: Box, main: import.meta.url, port: 3000 },
 *   Effect.gen(function* () {
 *     return {
 *       fetch: Effect.gen(function* () {
 *         yield* placeOrder("o-1");
 *         return HttpServerResponse.text("ok");
 *       }),
 *     };
 *   }).pipe(Effect.provide(BetterStack.Telemetry.Export({ source: Otel, serviceName: "api" }))),
 * ) {}
 * ```
 *
 * The same layer works on any Alchemy host: provide it on a Cloudflare
 * Worker's or Lambda Function's init Effect, merged with its other bindings.
 *
 * @layer
 * @product Telemetry
 */
export const Export = (props: ExportProps): Layer.Layer<never> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fallback = props.source && (yield* instance(props.source));
      const traces = props.traces ? yield* instance(props.traces) : fallback;
      const logs = props.logs ? yield* instance(props.logs) : fallback;
      const metrics = props.metrics ? yield* instance(props.metrics) : fallback;
      return layerOtlp({
        serviceName: props.serviceName,
        traces: signal(traces, "traces"),
        logs: signal(logs, "logs"),
        metrics: signal(metrics, "metrics"),
      });
    }),
  ) as Layer.Layer<never>;

/**
 * The former name of {@link Export}, kept so existing code compiles.
 *
 * @deprecated Use {@link Export}: `BetterStack.Telemetry.Export({ source })`.
 */
export const Telemetry: (props: ExportProps) => Layer.Layer<never> = Export;

/** @deprecated Use {@link ExportProps}. */
export type TelemetryProps = ExportProps;

/** Options of {@link otlpLayer}. */
export interface ExportOptions {
  /** The source's token (its `token` attribute). */
  readonly token: Redacted.Redacted<string>;
  /** The source's `ingestingHost` (or a URL). */
  readonly ingestingHost: string;
  /** The exported `service.name`. @default "alchemy" */
  readonly serviceName?: string | undefined;
  /** Extra resource attributes (`deployment.environment`, …). */
  readonly attributes?: Record<string, unknown> | undefined;
  /** How often batches are sent. @default "5 seconds" */
  readonly exportInterval?: `${number} seconds` | `${number} millis` | undefined;
}

/**
 * A plain Effect OTLP layer that sends the spans, logs and metrics of the
 * Effect it is provided to into a source: the stack's OWN telemetry (provide
 * it to the stack program and the deploy's spans — every provider call — and
 * logs go to Better Stack), or any script's. Batches are bounded (Effect's
 * OTLP exporters drop beyond their queue) and flushed when the layer's scope
 * closes. The token only ever travels in the `Authorization` header.
 *
 * ```ts
 * program.pipe(Effect.provide(BetterStack.Telemetry.otlpLayer({
 *   token: Redacted.make(process.env.DEPLOY_TRACES_TOKEN!),
 *   ingestingHost: "s123.eu-nbg-2.betterstackdata.com",
 *   serviceName: "deploys",
 * })));
 * ```
 *
 * @layer
 * @product Telemetry
 */
export const otlpLayer = (options: ExportOptions): Layer.Layer<never> => {
  const base = ingestEndpoint(options.ingestingHost);
  const common = {
    headers: { Authorization: `Bearer ${Redacted.value(options.token)}` },
    resource: { serviceName: options.serviceName ?? "alchemy", attributes: options.attributes },
    exportInterval: options.exportInterval ?? "5 seconds",
    shutdownTimeout: "10 seconds",
  } as const;
  // The wire format verified against a real source (Export.live.test.ts):
  // traces and logs as OTLP/JSON, metrics as OTLP/protobuf — the same split
  // Alchemy's runtime exporter uses on a host.
  return Layer.mergeAll(
    Layer.mergeAll(
      OtlpTracer.layer({ ...common, url: `${base}/v1/traces` }),
      OtlpLogger.layer({ ...common, url: `${base}/v1/logs` }),
    ).pipe(Layer.provide(OtlpSerialization.layerJson)),
    OtlpMetrics.layer({ ...common, url: `${base}/v1/metrics` }).pipe(
      Layer.provide(OtlpSerialization.layerProtobuf),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer));
};

/**
 * {@link otlpLayer} from the environment: `BETTERSTACK_SOURCE_TOKEN` and
 * `BETTERSTACK_INGESTING_HOST` (the variables `sdk`'s
 * `IngestCredentialsFromEnv` reads), optionally `OTEL_SERVICE_NAME`. Missing
 * variables fail the layer with a `ConfigError`.
 *
 * @layer
 * @product Telemetry
 */
export const otlpLayerFromEnv: Layer.Layer<never, Config.ConfigError> = Layer.unwrap(
  Effect.gen(function* () {
    const token = yield* Config.Redacted("BETTERSTACK_SOURCE_TOKEN");
    const ingestingHost = yield* Config.String("BETTERSTACK_INGESTING_HOST");
    const serviceName = yield* Config.String("OTEL_SERVICE_NAME").pipe(
      Config.withDefault("alchemy"),
    );
    return otlpLayer({ token, ingestingHost, serviceName });
  }),
);
