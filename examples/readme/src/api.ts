// src/api.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

// One AM1 server. Alchemy gives it a deploy key and installs Node.js on it.
export const Box = BetterStack.Cloud.Server("Box", {
  serverType: "AM1",
  image: "ubuntu-26-04",
});

// An Effect program, bundled and run as a systemd unit on Box.
export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  { server: Box, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    return {
      // Answers every path, `/health` included: the deploy waits for `/health` to answer 2xx.
      fetch: Effect.succeed(HttpServerResponse.text("hello from Better Stack Cloud")),
    };
  }),
) {}
