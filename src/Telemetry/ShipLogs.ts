import { layer as telemetryLayer } from "alchemy/Telemetry";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as LogLevel from "effect/LogLevel";
import * as References from "effect/References";
import * as Schedule from "effect/Schedule";
import type { LogEvent } from "../sdk/services/ingest.ts";
import { IngestLogs, type IngestLogsClient } from "./IngestLogs.ts";
import { IngestLogsHttp } from "./IngestLogsHttp.ts";
import type { Source } from "./Source.ts";

/** Options of {@link ShipLogs}. */
export interface ShipLogsOptions {
  /**
   * The least severe level shipped.
   * @default "Info"
   */
  readonly minimumLevel?: LogLevel.LogLevel | undefined;
  /** Events per request. @default 100 */
  readonly batchSize?: number | undefined;
  /**
   * Events held while sending is slow or failing; beyond it the oldest are
   * dropped (and counted in the next batch's `dropped` field).
   * @default 1000
   */
  readonly maxBuffer?: number | undefined;
  /** How often the buffer is sent. @default "2 seconds" */
  readonly window?: `${number} seconds` | `${number} millis` | undefined;
  /** How long one request may take before it is abandoned. @default "10 seconds" */
  readonly timeout?: `${number} seconds` | `${number} millis` | undefined;
}

const text = (message: unknown): string =>
  (Array.isArray(message) ? message : [message])
    .map((part) => (typeof part === "string" ? part : JSON.stringify(part)))
    .join(" ");

/**
 * A scoped logger that buffers events (bounded) and sends them in batches
 * of `batchSize` every `window`, and once more when its scope closes.
 * A failed send is dropped, never retried forever and never logged (that
 * would feed the logger itself).
 */
export const makeSourceLogger = (ingest: IngestLogsClient, options: ShipLogsOptions = {}) =>
  Effect.gen(function* () {
    const minimum = options.minimumLevel ?? "Info";
    const batchSize = Math.max(1, options.batchSize ?? 100);
    const maxBuffer = Math.max(batchSize, options.maxBuffer ?? 1000);
    const timeout = options.timeout ?? "10 seconds";
    const buffer: Array<LogEvent> = [];
    let dropped = 0;

    const sendOne = Effect.suspend(() => {
      const batch = buffer.splice(0, batchSize);
      if (batch.length === 0) return Effect.succeed(false);
      if (dropped > 0) {
        batch[0] = { ...batch[0], dropped };
        dropped = 0;
      }
      return (ingest(batch) as Effect.Effect<void, unknown>).pipe(
        Effect.timeout(timeout),
        Effect.ignoreCause,
        Effect.as(true),
      );
    });
    const flush = Effect.gen(function* () {
      // Bounded: at most the buffer's worth of batches.
      for (let i = 0; i < Math.ceil(maxBuffer / batchSize) + 1; i++) {
        if (!(yield* sendOne)) return;
      }
    });
    yield* Effect.forkScoped(
      Effect.sleep(options.window ?? "2 seconds").pipe(
        Effect.andThen(flush),
        Effect.repeat(Schedule.forever),
      ),
    );
    yield* Effect.addFinalizer(() => flush);

    return Logger.make(({ message, logLevel, date, fiber }) => {
      if (!LogLevel.isGreaterThanOrEqualTo(logLevel, minimum)) return;
      const annotations = fiber.getRef(References.CurrentLogAnnotations);
      buffer.push({
        ...annotations,
        dt: date.toISOString(),
        level: logLevel,
        message: text(message),
      });
      if (buffer.length > maxBuffer) {
        dropped += buffer.length - maxBuffer;
        buffer.splice(0, buffer.length - maxBuffer);
      }
    });
  });

/**
 * Ship the host's own Effect logs (`Effect.log`, `Effect.logError`, …) into
 * a {@link Source}, in bounded batches, next to the console output.
 *
 * Built on {@link IngestLogs} (provided internally): the host receives only
 * the source's own token and ingesting host. Registered through
 * `alchemy/Telemetry`'s `layer`, so the runtime installs the logger the way
 * it installs exporters: once for a long-running process (a
 * `Cloud.Service`, flushed at shutdown), per event on Workers and Lambda
 * (flushed when the event ends).
 *
 * Events are `{ dt, level, message, ...annotations }`; at most `maxBuffer`
 * are held, sent `batchSize` at a time every `window`.
 *
 * For application telemetry, prefer Effect's OpenTelemetry exported with
 * `Telemetry.Export`: logs then travel with their trace. `ShipLogs` is the
 * plain-JSON alternative for a host without the export layer, or when you
 * want log lines as plain source events.
 *
 * Pick one per host: with `alchemy@2.0.0-beta.87`, `ShipLogs` and `Export`'s
 * OTLP logs on the same host do not combine. Both reach the runtime as
 * telemetry layers that each provide the host's logger set, and the runtime
 * merges them with `Layer.mergeAll` (`buildEventTelemetry` /
 * `provideProcessTelemetry` in `alchemy/TelemetryRuntime`), where the later
 * `Logger.layer` replaces the earlier one's set instead of adding to it.
 *
 * **Cost.** Every shipped line counts against log ingestion: raise
 * `minimumLevel` for chatty services.
 *
 * @see https://betterstack.com/docs/logs/ingesting-data/http/logs/
 *
 * ### Shipping a Cloud.Service's logs
 * **Example:** Effect's logs go to the source
 * ```typescript
 * export default class Api extends BetterStack.Cloud.Service<Api>()(
 *   "Api",
 *   { server: Box, main: import.meta.url, port: 3000 },
 *   Effect.gen(function* () {
 *     return {
 *       fetch: Effect.gen(function* () {
 *         yield* Effect.logInfo("order placed").pipe(Effect.annotateLogs({ orderId: "o-1" }));
 *         return HttpServerResponse.text("ok");
 *       }),
 *     };
 *   }).pipe(Effect.provide(BetterStack.Telemetry.ShipLogs(AppLogs))),
 * ) {}
 * ```
 *
 * Works on any Alchemy host: provide it on a Worker's or Lambda Function's
 * init Effect.
 *
 * @layer
 * @product Telemetry
 */
export const ShipLogs = (
  source: Source | Effect.Effect<Source, never, any>,
  options: ShipLogsOptions = {},
): Layer.Layer<never> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const ingest = yield* IngestLogs(source as Source);
      return telemetryLayer(
        Logger.layer([makeSourceLogger(ingest, options)], { mergeWithExisting: true }),
      );
    }).pipe(Effect.provide(IngestLogsHttp)),
  ) as Layer.Layer<never>;
