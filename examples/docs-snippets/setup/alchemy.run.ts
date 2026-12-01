// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const site = yield* BetterStack.Incidents.Monitor("Site", {
      url: "https://example.com",
      monitorType: "status",
    });
    return { monitorId: site.id };
  }),
);
