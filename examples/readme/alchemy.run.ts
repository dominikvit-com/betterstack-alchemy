// alchemy.run.ts
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import Api from "./src/api.ts";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const api = yield* Api;

    // Better Stack checks the Service from outside and opens an incident when it stops answering.
    const uptime = yield* BetterStack.Incidents.Monitor("ApiUp", {
      url: Output.interpolate`${api.url}/health`,
      monitorType: "status",
    });

    return { url: api.url, monitorId: uptime.id };
  }),
);
