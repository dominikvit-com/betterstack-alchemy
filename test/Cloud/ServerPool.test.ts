/**
 * `Cloud.ServerPool`. Warm servers are billed, so the live lifecycle runs
 * only with `BETTERSTACK_TEST_CLOUD_BILLABLE=1` (the owner's go-ahead), and
 * then with the pool disabled and no warm servers.
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });
const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 300_000 : 60_000,
};
const run = test.provider.skipIf(!enabled.cloudBillable);
const team = mode === "offline" ? { teamId: "t1" } : {};
/** Never keeps warm (billed) servers. */
const idle = { enabled: false, minSize: 0, maxSize: 1 };

const get = (id: string) =>
  sdk(Cloud.getServerPool({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const poolName = name("pool");
      const created = yield* stack.deploy(
        BetterStack.Cloud.ServerPool("workers", {
          ...team,
          ...idle,
          name: poolName,
          image: "ubuntu-26-04",
          serverType: "AM1",
        }),
      );
      expect(created.name).toEqual(poolName);
      expect((yield* get(created.id))?.serverType).toEqual("AM1");

      const before = writes();
      yield* stack.deploy(
        BetterStack.Cloud.ServerPool("workers", {
          ...team,
          ...idle,
          name: poolName,
          image: "ubuntu-26-04",
          serverType: "AM1",
        }),
      );
      expect(writes()).toEqual(before);

      const updated = yield* stack.deploy(
        BetterStack.Cloud.ServerPool("workers", {
          ...team,
          ...idle,
          maxSize: 2,
          idleMinutes: 30,
          name: poolName,
          image: "ubuntu-26-04",
          serverType: "AM1",
        }),
      );
      expect(updated.id).toEqual(created.id);
      expect((yield* get(created.id))?.maxSize).toEqual(2);

      const provider = yield* Provider.findProvider(BetterStack.Cloud.ServerPool);
      expect((yield* provider.list()).map((p) => p.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.name).toEqual(poolName);

      // image can't change: replace (with a generated name, so create-before-delete works).
      const replaced = yield* stack.deploy(
        BetterStack.Cloud.ServerPool("workers", {
          ...team,
          ...idle,
          image: "ubuntu-24-04",
          serverType: "AM1",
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
  "the documented example, and a pool deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const pool = yield* stack.deploy(
        Effect.gen(function* () {
          const key = yield* BetterStack.Cloud.SshKey("pool-key", {
            ...team,
            publicKey:
              "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKTuL0S2HntAcPP0bkwM17XWpQq5Wmj1zdOoArNW49KI alchemy-test-1",
          });
          return yield* BetterStack.Cloud.ServerPool("workers", {
            ...team,
            image: "ubuntu-26-04",
            serverType: "AM1",
            minSize: 1,
            maxSize: 2,
            enabled: mode === "offline",
            defaults: { sshKeys: [key.slug] },
          });
        }),
      );
      expect(pool.defaults?.sshKeys?.length).toEqual(1);
      yield* sdk(Cloud.deleteServerPool({ id: pool.id }));
      const again = yield* stack.deploy(
        BetterStack.Cloud.ServerPool("workers", {
          ...team,
          ...idle,
          image: "ubuntu-26-04",
          serverType: "AM1",
        }),
      );
      expect(again.id).not.toEqual(pool.id);
      yield* stack.destroy();
      expect(yield* get(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloudBillable)(
  "an existing pool with the same name is adopted",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const poolName = name("pool-adopt");
      const existing = yield* sdk(
        Cloud.createServerPool({
          ...team,
          ...idle,
          name: poolName,
          image: "ubuntu-26-04",
          serverType: "AM1",
        } as Cloud.CreateServerPoolRequest),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.ServerPool("workers", {
          ...team,
          ...idle,
          idleMinutes: 15,
          name: poolName,
          image: "ubuntu-26-04",
          serverType: "AM1",
        }),
      );
      expect(adopted.id).toEqual(String(existing.id));
      expect((yield* get(adopted.id))?.idleMinutes).toEqual(15);
      yield* stack.destroy();
      expect(yield* get(adopted.id)).toBeUndefined();
    }),
  options,
);

run(
  "an invalid pool fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The spec has no range for growthMultiplier ("from 1 to 10"): offline the mock is told to refuse.
      if (mode === "offline") mock.failNext({ operationId: "create_server_pool" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.ServerPool("bad", {
            ...team,
            ...idle,
            image: "ubuntu-26-04",
            serverType: "AM1",
            growthMultiplier: 50,
          }),
        ),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);
