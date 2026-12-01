import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });

// Each test holds an `aws` source (plan quota): live, one at a time.
const options = {
  tags: ["provider:betterstack:telemetry", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
  exclusive: mode === "live" ? "betterstack-telemetry-source" : false,
};
const run = test.provider.skipIf(!enabled.telemetry);

/** The live override, or `undefined` once it (or its source) is gone. */
const getOverride = (sourceId: string, id: string) =>
  sdk(Telemetry.getAwsLogGroupSubscription({ sourceId, id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** An `aws` source and the overrides of the JSDoc example on it. */
const withOverrides = (
  tag: string,
  api: Partial<BetterStack.Telemetry.AwsLogGroupSubscriptionProps>,
) =>
  Effect.gen(function* () {
    const aws = yield* BetterStack.Telemetry.Source("aws", {
      name: name(`source-for-log-groups-${tag}`),
      platform: "aws",
    });
    const apiLogs = yield* BetterStack.Telemetry.AwsLogGroupSubscription("api-logs", {
      sourceId: aws.id,
      region: "us-east-1",
      name: "/aws/lambda/api",
      subscribed: true,
      ...api,
    });
    const noisy = yield* BetterStack.Telemetry.AwsLogGroupSubscription("noisy-logs", {
      sourceId: aws.id,
      region: "us-east-1",
      name: "/aws/lambda/noisy",
      subscribed: false,
    });
    return { apiLogs, noisy };
  });

run(
  "create, no-op, update, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create
      const { apiLogs: created, noisy } = yield* stack.deploy(withOverrides("main", {}));
      expect(created.id).toEqual(expect.any(String));
      expect(created.sourceId).toEqual(expect.any(String));
      expect(created.subscribed).toEqual(true);
      expect((yield* getOverride(created.sourceId, created.id))?.name).toEqual("/aws/lambda/api");
      expect((yield* getOverride(noisy.sourceId, noisy.id))?.subscribed).toEqual(false);

      // No-op redeploy
      const before = writes();
      yield* stack.deploy(withOverrides("main", {}));
      expect(writes()).toEqual(before);

      // Update in place
      const { apiLogs: updated } = yield* stack.deploy(
        withOverrides("main", { subscribed: false }),
      );
      expect(updated.id).toEqual(created.id);
      expect((yield* getOverride(created.sourceId, created.id))?.subscribed).toEqual(false);

      // list (every aws source's overrides) and lookup
      const provider = yield* Provider.findProvider(BetterStack.Telemetry.AwsLogGroupSubscription);
      const listed = yield* provider.list();
      expect(listed.find((o) => o.id === created.id)?.sourceId).toEqual(created.sourceId);
      const found = yield* provider.lookup!({ sourceId: created.sourceId, id: created.id });
      expect(found?.subscribed).toEqual(false);

      // Replace: another log group
      const { apiLogs: replaced } = yield* stack.deploy(
        withOverrides("main", { subscribed: false, region: "eu-west-1" }),
      );
      expect(replaced.id).not.toEqual(created.id);
      expect(replaced.region).toEqual("eu-west-1");
      expect(yield* getOverride(created.sourceId, created.id)).toBeUndefined();

      // Delete
      yield* stack.destroy();
      expect(yield* getOverride(replaced.sourceId, replaced.id)).toBeUndefined();
    }),
  options,
);

run(
  "an override deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { apiLogs: first } = yield* stack.deploy(withOverrides("oob", {}));
      yield* sdk(
        Telemetry.deleteAwsLogGroupSubscription({ sourceId: first.sourceId, id: first.id }),
      );
      const { apiLogs: again } = yield* stack.deploy(withOverrides("oob", { subscribed: false }));
      expect(again.id).not.toEqual(first.id);
      expect((yield* getOverride(again.sourceId, again.id))?.subscribed).toEqual(false);
      yield* stack.destroy();
    }),
  options,
);

run(
  "an override on a missing source fails with a typed NotFound",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // A child under a source that doesn't exist is a 404 (live, and the mock).
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Telemetry.AwsLogGroupSubscription("Orphan", {
            sourceId: "1",
            region: "us-east-1",
            name: "/aws/lambda/orphan",
            subscribed: true,
          }),
        ),
      );
      expect(error._tag).toEqual("NotFound");
      yield* stack.destroy();
    }),
  options,
);
