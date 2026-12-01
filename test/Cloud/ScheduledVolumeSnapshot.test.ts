/**
 * `Cloud.ScheduledVolumeSnapshot` offline: it needs a volume, which needs a
 * server (both seeded into the mock).
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const options = { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(mode !== "offline");

const seedVolume = (label: string) =>
  mock.seed("cloud", "volume", {
    name: name(label),
    status: "available",
    size_gb: 10,
    team_id: "t1",
  }).id;
const get = (id: string) =>
  sdk(Cloud.getScheduledVolumeSnapshot({ id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );
const writes = () => mock.requests().filter((r) => r.method !== "GET").length;

run(
  "create, no-op, update, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const volume = { id: seedVolume("vsnap-a") };
      const other = seedVolume("vsnap-b");
      const created = yield* stack.deploy(
        BetterStack.Cloud.ScheduledVolumeSnapshot("weekly", {
          volumeId: volume.id,
          frequency: "weekly",
        }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect((yield* get(created.id))?.volumeId).toEqual(volume.id);

      const before = writes();
      yield* stack.deploy(
        BetterStack.Cloud.ScheduledVolumeSnapshot("weekly", {
          volumeId: volume.id,
          frequency: "weekly",
        }),
      );
      expect(writes()).toEqual(before);

      const updated = yield* stack.deploy(
        BetterStack.Cloud.ScheduledVolumeSnapshot("weekly", {
          volumeId: volume.id,
          frequency: "daily",
        }),
      );
      expect(updated.id).toEqual(created.id);
      expect((yield* get(created.id))?.frequency).toEqual("daily");

      const provider = yield* Provider.findProvider(BetterStack.Cloud.ScheduledVolumeSnapshot);
      expect((yield* provider.list()).map((s) => s.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.frequency).toEqual("daily");

      const replaced = yield* stack.deploy(
        BetterStack.Cloud.ScheduledVolumeSnapshot("weekly", {
          volumeId: other,
          frequency: "daily",
        }),
      );
      expect(replaced.id).not.toEqual(created.id);
      expect(yield* get(created.id)).toBeUndefined();

      yield* stack.destroy();
      expect(yield* get(replaced.id)).toBeUndefined();
    }),
  options,
);

run(
  "a schedule deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const volume = seedVolume("vsnap-oob");
      const first = yield* stack.deploy(
        BetterStack.Cloud.ScheduledVolumeSnapshot("s", { volumeId: volume, frequency: "daily" }),
      );
      yield* sdk(Cloud.deleteScheduledVolumeSnapshot({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Cloud.ScheduledVolumeSnapshot("s", { volumeId: volume, frequency: "monthly" }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* get(again.id))?.frequency).toEqual("monthly");
      yield* stack.destroy();
    }),
  options,
);

run(
  "a frequency the API rejects fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const volume = seedVolume("vsnap-bad");
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.ScheduledVolumeSnapshot("bad", {
            volumeId: volume,
            frequency: "yearly",
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);
