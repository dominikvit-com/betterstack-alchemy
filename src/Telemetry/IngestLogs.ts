import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Effect from "effect/Effect";
import type { IngestLogsError, LogEvent } from "../sdk/services/ingest.ts";
import type { Source } from "./Source.ts";

export type { IngestLogsError, LogEvent } from "../sdk/services/ingest.ts";

/**
 * Send log events to a `Telemetry.Source`: one event or a list per call,
 * one HTTP request each (`POST https://<ingestingHost>/`). Each event is any
 * JSON object; `message` and `dt` have meaning, every other key is stored
 * as a field.
 */
export type IngestLogsClient = (
  events: LogEvent | ReadonlyArray<LogEvent>,
) => Effect.Effect<void, IngestLogsError, RuntimeContext>;

/**
 * Ship log events from running code into a {@link Source}.
 *
 * When to use it: for application telemetry prefer Effect's own logs and
 * spans exported with `Telemetry.Export` (logs travel with their trace).
 * `IngestLogs` is for events that are not OpenTelemetry — an audit record
 * with your own fields, a batch forwarded from elsewhere — or a host where
 * the export layer is not available.
 *
 * **Right after the source is created.** A new source's ingesting host
 * refuses its token for a few seconds (401); `Telemetry.Source` only
 * reports a create done once the token is accepted, and every host that
 * binds the source is deployed after it, so a host in the same stack never
 * sees that window.
 *
 * **Credential.** The host receives the source's own ingest `token`
 * (`Redacted`, a secret on every host) and its `ingestingHost`, as
 * `BETTERSTACK_SOURCE_<SOURCE>_TOKEN` / `…_INGESTING_HOST`. That is the
 * least Better Stack offers: a source token can only write into that one
 * source. It cannot read logs, touch another source or manage anything. No
 * API token reaches the host.
 *
 * **Cost.** Every event counts against the team's log ingestion volume and
 * retention; a 402 means the quota is used up. Batch events (pass a list)
 * rather than one request per line, or use {@link ShipLogs} to batch
 * Effect's own logs.
 *
 * Errors: `Forbidden` when the token is wrong (the source was replaced, or
 * deleted); the SDK's typed errors for 402/406/413.
 *
 * Provide {@link IngestLogsHttp} on the host's implementation.
 *
 * @see https://betterstack.com/docs/logs/ingesting-data/http/logs/
 *
 * ### Logging from a Cloud.Service
 * **Example:** Bind a source and send structured events
 * ```typescript
 * export const AppLogs = BetterStack.Telemetry.Source("AppLogs", { platform: "http" });
 *
 * export default class Api extends BetterStack.Cloud.Service<Api>()(
 *   "Api",
 *   { server: Box, main: import.meta.url, port: 3000 },
 *   Effect.gen(function* () {
 *     const logs = yield* BetterStack.Telemetry.IngestLogs(AppLogs);
 *     return {
 *       fetch: Effect.gen(function* () {
 *         yield* logs([{ message: "order placed", orderId: "o-1" }]);
 *         return HttpServerResponse.text("ok");
 *       }).pipe(Effect.orDie),
 *     };
 *   }).pipe(Effect.provide(BetterStack.Telemetry.IngestLogsHttp)),
 * ) {}
 * ```
 *
 * ### On any Alchemy host
 * The binding writes its two values through Alchemy's `RuntimeContext`, so
 * the same lines work in a Cloudflare Worker, a Lambda Function or a
 * container: the token becomes that host's secret (`secret_text` on a
 * Worker, an encrypted variable on Lambda).
 *
 * **Example:** In a Cloudflare Worker
 * ```typescript
 * const logs = yield* BetterStack.Telemetry.IngestLogs(AppLogs);
 * // ...in the fetch handler:
 * yield* logs({ message: "request", path: url.pathname });
 * ```
 *
 * @binding
 * @product Telemetry
 */
export interface IngestLogs extends Binding.Service<
  IngestLogs,
  "BetterStack.Telemetry.IngestLogs",
  (source: Source) => Effect.Effect<IngestLogsClient>
> {}

export const IngestLogs = Binding.Service<IngestLogs>("BetterStack.Telemetry.IngestLogs");
