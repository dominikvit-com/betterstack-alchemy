import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { withCredentials } from "../BetterStackBindings.ts";
import * as Ingest from "../sdk/services/ingest.ts";
import { bindSource } from "./BindingHttp.ts";
import { IngestLogs, type IngestLogsClient } from "./IngestLogs.ts";
import type { Source } from "./Source.ts";

/**
 * The HTTP implementation of {@link IngestLogs} (`Ingest.ingestLogs` with
 * the source's own token). Provide it on the host's implementation.
 *
 * @layer
 * @product Telemetry
 * @provides BetterStack.Telemetry.IngestLogs
 */
export const IngestLogsHttp = Layer.succeed(
  IngestLogs,
  Effect.fn("BetterStack.Telemetry.IngestLogs")(function* (source: Source) {
    const credentials = yield* bindSource("BetterStack.Telemetry.IngestLogs", source);
    const ingest = withCredentials(Ingest.ingestLogs, credentials);
    const client: IngestLogsClient = (events) =>
      ingest({ events: Array.isArray(events) ? [...events] : [events as Ingest.LogEvent] }).pipe(
        Effect.asVoid,
      );
    return client;
  }),
);
