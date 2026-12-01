/**
 * `Cloud.ScheduledSnapshot` offline: it needs a server (seeded into the
 * mock); the live budget has one server and no snapshot billing.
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

const seedServer = (label: string) =>
  mock.seed("cloud", "server", { name: name(label), status: "running", team_id: "t1" }).id;
const get = (id: string) =>
  sdk(Cloud.getScheduledSnapshot({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));
const writes = () => mock.requests().filter((r) => r.method !== "GET").length;

run(
  "create, no-op, update, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = { id: seedServer("snap-host-a") };
      const other = seedServer("snap-host-b");
      const created = yield* stack.deploy(
        BetterStack.Cloud.ScheduledSnapshot("nightly", {
          serverId: server.id,
          frequency: "daily",
        }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.frequency).toEqual("daily");
      expect((yield* get(created.id))?.serverId).toEqual(server.id);

      const before = writes();
      yield* stack.deploy(
        BetterStack.Cloud.ScheduledSnapshot("nightly", { serverId: server.id, frequency: "daily" }),
      );
      expect(writes()).toEqual(before);

      const updated = yield* stack.deploy(
        BetterStack.Cloud.ScheduledSnapshot("nightly", {
          serverId: server.id,
          frequency: "weekly",
        }),
      );
      expect(updated.id).toEqual(created.id);
      expect((yield* get(created.id))?.frequency).toEqual("weekly");

      const provider = yield* Provider.findProvider(BetterStack.Cloud.ScheduledSnapshot);
      expect((yield* provider.list()).map((s) => s.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.frequency).toEqual("weekly");

      // serverId can't change: replace.
      const replaced = yield* stack.deploy(
        BetterStack.Cloud.ScheduledSnapshot("nightly", { serverId: other, frequency: "weekly" }),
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
      const server = seedServer("snap-oob");
      const first = yield* stack.deploy(
        BetterStack.Cloud.ScheduledSnapshot("s", { serverId: server, frequency: "daily" }),
      );
      yield* sdk(Cloud.deleteScheduledSnapshot({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Cloud.ScheduledSnapshot("s", { serverId: server, frequency: "hourly" }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* get(again.id))?.frequency).toEqual("hourly");
      yield* stack.destroy();
    }),
  options,
);

run(
  "a frequency the API rejects fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = seedServer("snap-bad");
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.ScheduledSnapshot("bad", { serverId: server, frequency: "yearly" }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);
