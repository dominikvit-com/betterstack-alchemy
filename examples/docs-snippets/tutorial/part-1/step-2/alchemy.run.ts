// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const server = yield* BetterStack.Cloud.Server("Box", {
      serverType: "AM1",
      image: "ubuntu-26-04",
    });
    void server; // docs:hide
  }),
);
