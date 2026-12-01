// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import { Box } from "./server.ts";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region container
    const worker = yield* BetterStack.Cloud.Service("Worker", {
      server: Box,
      context: "./worker",
      env: { QUEUE: "jobs" },
    });
    // #endregion container
    return { unit: worker.unitName };
  }),
);
