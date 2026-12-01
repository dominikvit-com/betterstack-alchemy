import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { cloud, Echo, EchoProvider } from "./Echo.ts";

// The Echo provider next to the full BetterStack provider layer, so this
// suite also proves `BetterStack.providers()` builds offline. A `Credentials`
// provided from outside wins over the profile (never resolved here: no
// Better Stack resource is deployed).
const { test } = Test.make({
  providers: Layer.mergeAll(
    EchoProvider(),
    BetterStack.providers().pipe(
      Layer.provide(BetterStack.fromApiToken({ apiToken: Redacted.make("offline-test-token") })),
    ),
  ),
});

const options = { tags: ["unit", "provider:betterstack:harness"], timeout: 60_000 };

test.provider(
  "create, update, replace and delete an Echo",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create
      const created = yield* stack.deploy(Echo("Thing", { name: "first", value: "a" }));
      expect(created.name).toEqual("first");
      expect(created.value).toEqual("a");
      expect(created.region).toEqual("eu");
      expect(created.generation).toEqual(1);
      expect(cloud.get(created.id)?.name).toEqual("first");

      // Redeploy with the same props: noop, no write
      const same = yield* stack.deploy(Echo("Thing", { name: "first", value: "a" }));
      expect(same.id).toEqual(created.id);
      expect(same.generation).toEqual(1);

      // Update in place: same id, next generation
      const updated = yield* stack.deploy(Echo("Thing", { name: "second", value: "b" }));
      expect(updated.id).toEqual(created.id);
      expect(updated.name).toEqual("second");
      expect(updated.generation).toEqual(2);
      expect(cloud.get(created.id)?.value).toEqual("b");

      // Replace via the create-only prop: new id, old one deleted
      const replaced = yield* stack.deploy(
        Echo("Thing", { name: "second", value: "b", region: "us" }),
      );
      expect(replaced.id).not.toEqual(created.id);
      expect(replaced.region).toEqual("us");
      expect(cloud.has(created.id)).toEqual(false);
      expect(cloud.get(replaced.id)?.region).toEqual("us");

      // list enumerates it through the registered provider
      const provider = yield* Provider.findProvider(Echo);
      const listed = yield* provider.list();
      expect(listed.map((attrs) => attrs.id)).toContain(replaced.id);

      // Delete
      yield* stack.destroy();
      expect(cloud.has(replaced.id)).toEqual(false);
    }),
  options,
);

test.provider(
  "lookup resolves an unmanaged Echo at plan time",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Created out of band: this stack never manages it.
      const foreign = {
        id: "echo-foreign",
        name: "foreign",
        value: "v",
        region: "eu",
        generation: 1,
      };
      cloud.set(foreign.id, foreign);

      const mirror = yield* stack.deploy(
        Effect.gen(function* () {
          const found = Echo.lookup({ id: foreign.id });
          return yield* Echo("Mirror", { name: "mirror", value: found.value });
        }),
      );
      expect(mirror.value).toEqual("v");

      yield* stack.destroy();
      // destroy removed the managed Mirror but never touched the looked-up one
      expect(cloud.has(mirror.id)).toEqual(false);
      expect(cloud.get(foreign.id)?.name).toEqual("foreign");
      cloud.delete(foreign.id);
    }),
  options,
);
