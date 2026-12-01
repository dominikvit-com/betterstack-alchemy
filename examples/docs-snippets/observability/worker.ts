// file: src/worker.ts
import { ServerHost } from "alchemy/Runtime/Process";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Schedule from "effect/Schedule";
import { Box, Otel, WorkerAlive } from "./shared.ts";

const syncRuns = Metric.counter("inventory_sync_runs", {
  description: "Runs of the inventory sync",
  incremental: true,
});

/** The job: a span of its own, what it did as an attribute, a metric and a structured log line. */
const syncInventory = Effect.fn("inventory.sync")(function* () {
  const items = 42; // your job's real work goes here
  yield* Effect.annotateCurrentSpan({ "inventory.items": items });
  yield* Metric.update(syncRuns, 1);
  yield* Effect.logInfo("inventory synced").pipe(Effect.annotateLogs({ items }));
});

export default class Worker extends BetterStack.Cloud.Service<Worker>()(
  "Worker",
  { server: Box, main: import.meta.url },
  Effect.gen(function* () {
    const watched = yield* BetterStack.Incidents.heartbeatJob(WorkerAlive);
    const inHost = yield* BetterStack.withHostRuntime;
    const host = yield* ServerHost;
    yield* host.run(
      inHost(
        watched(syncInventory()).pipe(
          Effect.ignore,
          Effect.repeat(Schedule.spaced("1 minute")),
          Effect.asVoid,
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        BetterStack.Telemetry.Export({ source: Otel, serviceName: "worker" }),
        BetterStack.Incidents.SendHeartbeatHttp,
        BetterStack.Incidents.ReportHeartbeatHttp,
      ),
    ),
  ),
) {}
