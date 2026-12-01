// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import Api from "./api.ts";
import Worker from "./worker.ts";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const api = yield* Api;
    const worker = yield* Worker;
    return { url: api.url, apiUnit: api.unitName, workerUnit: worker.unitName };
  }),
);
