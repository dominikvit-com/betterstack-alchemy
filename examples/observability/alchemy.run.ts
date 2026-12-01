/**
 * Better Stack observability with Effect's own OpenTelemetry: the Services
 * are instrumented with named spans, span attributes, structured logs and
 * `Metric`s (`src/orders.ts`, `src/worker.ts`), and each sends all of it to
 * the `Otel` source with ONE `Telemetry.Export` layer. Every credential
 * reaches the Services through a binding, the least each one needs.
 *
 * - `Api` (`src/api.ts`) — orders API; exports to `Otel`, gets the `Errors`
 *   DSN (`Errors.Dsn`)
 * - `Worker` (`src/worker.ts`) — a job under `heartbeatJob(JobDone)`, exported to `Otel`
 * - `ApiUp` — an uptime monitor on the Api's `/health`
 * - optionally, the deploy's own traces into a source (`deploy-traces.ts`)
 *
 *   BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
 *     bunx alchemy deploy examples/observability/alchemy.run.ts
 */
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import { withDeployTraces } from "./deploy-traces.ts";
import Api from "./src/api.ts";
import { Errors, JobDone, Otel, WallRules } from "./src/shared.ts";
import Worker from "./src/worker.ts";

export default Alchemy.Stack(
  "BetterStackObservability",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    yield* WallRules;
    const api = yield* Api;
    const worker = yield* Worker;

    // Page someone when the Api's /health stops answering.
    const uptime = yield* BetterStack.Incidents.Monitor("ApiUp", {
      url: Output.interpolate`${api.url}/health`,
      monitorType: "status",
      checkFrequency: 60,
    });

    return {
      apiUrl: api.url,
      workerUnit: worker.unitName,
      otelSourceId: (yield* Otel).id,
      errorsApplicationId: (yield* Errors).id,
      heartbeatId: (yield* JobDone).id,
      monitorId: uptime.id,
    };
  }).pipe(withDeployTraces),
);
