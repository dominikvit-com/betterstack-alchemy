/**
 * `Worker`: a background Service whose job runs every five minutes. The job
 * is a named span with a duration metric, exported with the same one
 * `Telemetry.Export` layer as the Api, and it runs under
 * `Incidents.heartbeatJob`: a run that succeeds pings `JobDone`, one that
 * fails reports exit code 1 with the error, which opens an incident at once.
 * The host receives the Otel source's token and the heartbeat's URL.
 */
import { ServerHost } from "alchemy/Runtime/Process";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Schedule from "effect/Schedule";
import * as BetterStack from "../../../src/index.ts";
import { Box, JobDone, Otel } from "./shared.ts";

const jobRuns = Metric.counter("export_job_runs", {
  description: "Runs of the export job",
  incremental: true,
});

/** The job itself: replace the body with your export, backup, sync… */
const runJob = Effect.fn("worker.export")(function* () {
  yield* Effect.annotateCurrentSpan({ "job.kind": "export" });
  yield* Metric.update(jobRuns, 1);
  yield* Effect.logInfo("export finished").pipe(Effect.annotateLogs({ rows: 0 }));
});

export default class Worker extends BetterStack.Cloud.Service<Worker>()(
  "Worker",
  { server: Box, main: import.meta.url },
  Effect.gen(function* () {
    const watched = yield* BetterStack.Incidents.heartbeatJob(JobDone);
    const inHost = yield* BetterStack.withHostRuntime;
    const host = yield* ServerHost;
    yield* host.run(
      inHost(
        watched(runJob()).pipe(
          Effect.ignore,
          Effect.repeat(Schedule.spaced("5 minutes")),
          Effect.asVoid,
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        BetterStack.Incidents.SendHeartbeatHttp,
        BetterStack.Incidents.ReportHeartbeatHttp,
        BetterStack.Telemetry.Export({ source: Otel, serviceName: "worker" }),
      ),
    ),
  ),
) {}
