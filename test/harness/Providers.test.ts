import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";
import { cloud, Echo, EchoProvider } from "./Echo.ts";

// `BetterStack.providers()` with nothing provided: credentials come from the
// AuthProvider, which resolves lazily on the first API call. Deploying a
// stack that holds no Better Stack resource must therefore build the whole
// layer (auth registry, profile and credential stores, HTTP client, retry)
// without a profile, an env token, or the network.
const { test } = Test.make({
  providers: Layer.mergeAll(EchoProvider(), BetterStack.providers()),
});

test.provider(
  "providers() builds without credentials until a Better Stack call needs them",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const deployed = yield* stack.deploy(Echo("Probe", { name: "probe" }));
      expect(cloud.get(deployed.id)?.name).toEqual("probe");
      yield* stack.destroy();
      expect(cloud.has(deployed.id)).toEqual(false);
    }),
  { tags: ["unit", "provider:betterstack:harness"], timeout: 60_000 },
);

test(
  "providers() is memoized",
  Effect.sync(() => {
    expect(BetterStack.providers()).toBe(BetterStack.providers());
  }),
  { tags: ["unit", "provider:betterstack:harness"], timeout: 10_000 },
);
