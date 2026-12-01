// file: src/worker.ts
import { ServerHost } from "alchemy/Runtime/Process";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { Box } from "./server.ts";

export default class Worker extends BetterStack.Cloud.Service<Worker>()(
  "Worker",
  { server: Box, main: import.meta.url },
  Effect.gen(function* () {
    const host = yield* ServerHost;
    yield* host.run(
      Effect.gen(function* () {
        yield* Effect.log("tick");
      }).pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.asVoid),
    );
  }),
) {}
