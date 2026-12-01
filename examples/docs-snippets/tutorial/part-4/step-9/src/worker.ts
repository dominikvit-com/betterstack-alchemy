// file: src/worker.ts
import { ServerHost } from "alchemy/Runtime/Process";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { Otel, WorkerAlive } from "./monitoring.ts";
import { Box } from "./server.ts";

/** The worker's job, run every minute: replace it with your own. */
const runJob = Effect.fn("runJob")(function* () {
  yield* Effect.logInfo("job done");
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
        watched(runJob()).pipe(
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
