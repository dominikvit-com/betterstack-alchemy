/**
 * The deploy's OWN telemetry into Better Stack: when
 * `BETTERSTACK_SOURCE_TOKEN` and `BETTERSTACK_INGESTING_HOST` are set on the
 * deploying machine (an OpenTelemetry source you created once, e.g. in
 * another stack), every provider call of the deploy is a span in that
 * source. Without them the stack deploys exactly the same, untraced.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";

const deployTraces = BetterStack.Telemetry.otlpLayerFromEnv.pipe(
  Layer.catchCause(() => Layer.empty),
);

export const withDeployTraces = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  program.pipe(Effect.provide(deployTraces));
