// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import { Box } from "./src/server.ts";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const server = yield* Box;

    return {
      ipv4: server.ipv4,
      ipv6: server.ipv6,
    };
  }),
);
