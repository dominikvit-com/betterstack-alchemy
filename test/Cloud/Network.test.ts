import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, isolated, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 300_000 : 60_000,
};
const run = test.provider.skipIf(!enabled.cloud);

// Cloud creates need a team. Live runs take it from BETTERSTACK_TEAM_ID (the
// credentials); the offline mock's account is team `t1`.
const team = mode === "offline" ? { teamId: "t1" } : {};

/** The live network, or `undefined` once it is gone. */
const getNetwork = (id: string) =>
  sdk(Cloud.getNetwork({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const networkName = name("network");

      // Create
      const created = yield* stack.deploy(
        BetterStack.Cloud.Network("Net", {
          ...team,
          name: networkName,
          ipPrefix: "10.71.0.0",
          ipPrefixLength: 24,
        }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(networkName);
      expect(created.ipPrefix).toEqual("10.71.0.0");
      expect(created.ipPrefixLength).toEqual(24);
      expect((yield* getNetwork(created.id))?.name).toEqual(networkName);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(
        BetterStack.Cloud.Network("Net", {
          ...team,
          name: networkName,
          ipPrefix: "10.71.0.0",
          ipPrefixLength: 24,
        }),
      );
      expect(writes()).toEqual(before);

      // Update in place (name)
      const renamed = `${networkName}-renamed`;
      const updated = yield* stack.deploy(
        BetterStack.Cloud.Network("Net", {
          ...team,
          name: renamed,
          ipPrefix: "10.71.0.0",
          ipPrefixLength: 24,
        }),
      );
      expect(updated.id).toEqual(created.id);
      expect((yield* getNetwork(created.id))?.name).toEqual(renamed);

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.Network);
      expect((yield* provider.list()).map((network) => network.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.name).toEqual(renamed);

      // Replace via a create-only field: new id, the old network is gone
      const replaced = yield* stack.deploy(
        BetterStack.Cloud.Network("Net", {
          ...team,
          name: renamed,
          ipPrefix: "10.71.0.0",
          ipPrefixLength: 25,
        }),
      );
      expect(replaced.id).not.toEqual(created.id);
      expect(replaced.ipPrefixLength).toEqual(25);
      expect(yield* getNetwork(created.id)).toBeUndefined();

      // Delete
      yield* stack.destroy();
      expect(yield* getNetwork(replaced.id)).toBeUndefined();
    }),
  options,
);

run(
  "out-of-band changes: an unchanged deploy leaves them, drift repair converges them",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = {
        ...team,
        name: name("network-oob"),
        ipPrefix: "10.72.0.0",
        ipPrefixLength: 24,
      };
      const first = yield* stack.deploy(BetterStack.Cloud.Network("Net", props));
      const drift = { name: stack.name, stage: stack.stage };

      // Renamed by hand. An unchanged deploy plans a no-op without reading the network,
      // so the rename stays; `alchemy drift --repair` (Drift.repair) reads and converges it.
      yield* sdk(Cloud.updateNetwork({ id: first.id, name: `${props.name}-by-hand` }));
      yield* stack.deploy(BetterStack.Cloud.Network("Net", props));
      expect((yield* getNetwork(first.id))?.name).toEqual(`${props.name}-by-hand`);
      const detected = yield* Drift.detect(drift).pipe(Effect.provide(stack.state));
      expect(detected.resources.Net?.action).toEqual("drifted");
      const repaired = yield* Drift.repair(drift).pipe(Effect.provide(stack.state));
      expect(repaired.resources.Net?.action).toEqual("repaired");
      expect((yield* getNetwork(first.id))?.name).toEqual(props.name);

      // Deleted by hand: the same — an unchanged deploy doesn't notice, repair recreates it.
      yield* sdk(Cloud.deleteNetwork({ id: first.id }));
      yield* stack.deploy(BetterStack.Cloud.Network("Net", props));
      expect(yield* getNetwork(first.id)).toBeUndefined();
      const recreated = yield* Drift.repair(drift).pipe(Effect.provide(stack.state));
      expect(recreated.resources.Net?.action).toEqual("recreated");
      const again = recreated.resources.Net?.attr as { id: string };
      expect(again.id).not.toEqual(first.id);
      expect((yield* getNetwork(again.id))?.name).toEqual(props.name);

      // A changed prop also reaches the API: reconcile observes the network first.
      yield* sdk(Cloud.deleteNetwork({ id: again.id }));
      const third = yield* stack.deploy(
        BetterStack.Cloud.Network("Net", { ...props, name: name("network-oob-2") }),
      );
      expect(third.id).not.toEqual(again.id);
      expect((yield* getNetwork(third.id))?.name).toEqual(name("network-oob-2"));
      yield* stack.destroy();
      expect(yield* getNetwork(third.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloud)(
  "an existing network with the same name and range is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const networkName = name("network-adopt");
      const outside = yield* sdk(
        Cloud.createNetwork({
          ...team,
          name: networkName,
          ipPrefix: "10.73.0.0",
          ipPrefixLength: 24,
        } as Cloud.CreateNetworkRequest),
      );
      const id = String(outside.id);
      // Same name and range, so it is adopted; the stack then renames it.
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.Network("Net", {
          ...team,
          name: networkName,
          ipPrefix: "10.73.0.0",
          ipPrefixLength: 24,
        }),
      );
      expect(adopted.id).toEqual(id);
      const renamed = yield* stack.deploy(
        BetterStack.Cloud.Network("Net", {
          ...team,
          name: `${networkName}-owned`,
          ipPrefix: "10.73.0.0",
          ipPrefixLength: 24,
        }),
      );
      expect(renamed.id).toEqual(id);
      expect((yield* getNetwork(id))?.name).toEqual(`${networkName}-owned`);
      yield* stack.destroy();
      expect(yield* getNetwork(id)).toBeUndefined();
    }),
  options,
);

run(
  "a rejected create fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The spec carries no range for ipPrefixLength, so offline the mock is told to refuse it.
      if (mode === "offline") mock.failNext({ operationId: "create_network" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.Network("Bad", { ...team, ipPrefix: "10.74.0.0", ipPrefixLength: 200 }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

const held = isolated("held");
const heldTest = Test.make({
  providers: held
    .providers()
    .pipe(
      Layer.provide(
        Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } }),
      ),
    ),
}).test;

heldTest.provider.skipIf(mode !== "offline")(
  "a delete refused while a just-deleted database still holds it (409) is retried, bounded",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(
        BetterStack.Cloud.Network("Held", {
          teamId: "t1",
          name: name("network-held"),
          ipPrefix: "10.95.0.0",
          ipPrefixLength: 24,
        }),
      );
      held.mock.failNext({ operationId: "delete_network" }, { status: 409, times: 2 });
      yield* stack.destroy();
      const deletes = held.mock
        .requests({ operationId: "delete_network" })
        .filter((r) => r.path.endsWith(`/${created.id}`));
      expect(deletes.map((r) => r.status)).toEqual([409, 409, 204]);
    }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 30_000 },
);
