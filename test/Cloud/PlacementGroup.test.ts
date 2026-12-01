import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import { withoutOwner } from "../../src/internal/ownership.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: 120_000,
};
const run = test.provider.skipIf(!enabled.cloud);

// Cloud creates need a team. Live runs take it from the token; the offline mock's account is team `t1`.
const team = mode === "offline" ? { teamId: "t1" } : {};

/** The live group, or `undefined` once it is gone. */
const getGroup = (id: string) =>
  sdk(Cloud.getPlacementGroup({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("placement-group");

      // Create
      const created = yield* stack.deploy(
        BetterStack.Cloud.PlacementGroup("Group", {
          ...team,
          name: groupName,
          placementType: "spread",
          metadata: { role: "test" },
        }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(groupName);
      expect(created.placementType).toEqual("spread");
      expect(created.serverIds).toEqual([]);
      const live = yield* getGroup(created.id);
      expect(live?.name).toEqual(groupName);
      expect(withoutOwner(live?.metadata)).toEqual({ role: "test" });

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(
        BetterStack.Cloud.PlacementGroup("Group", {
          ...team,
          name: groupName,
          placementType: "spread",
          metadata: { role: "test" },
        }),
      );
      expect(writes()).toEqual(before);

      // Update in place (name and metadata)
      const renamed = `${groupName}-renamed`;
      const updated = yield* stack.deploy(
        BetterStack.Cloud.PlacementGroup("Group", {
          ...team,
          name: renamed,
          placementType: "spread",
          metadata: { role: "ops" },
        }),
      );
      expect(updated.id).toEqual(created.id);
      expect((yield* getGroup(created.id))?.name).toEqual(renamed);
      expect(withoutOwner((yield* getGroup(created.id))?.metadata)).toEqual({ role: "ops" });

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.PlacementGroup);
      expect((yield* provider.list()).map((group) => group.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.name).toEqual(renamed);
      expect((yield* provider.lookup!({ name: renamed }))?.id).toEqual(created.id);

      // Replace via the create-only placement type
      const replaced = yield* stack.deploy(
        BetterStack.Cloud.PlacementGroup("Group", {
          ...team,
          name: renamed,
          placementType: "compact",
          metadata: { role: "ops" },
        }),
      );
      expect(replaced.id).not.toEqual(created.id);
      expect((yield* getGroup(replaced.id))?.placementType).toEqual("compact");
      expect(yield* getGroup(created.id)).toBeUndefined();

      // Delete
      yield* stack.destroy();
      expect(yield* getGroup(replaced.id)).toBeUndefined();
    }),
  options,
);

run(
  "a group deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Cloud.PlacementGroup("Oob", {
          ...team,
          name: name("placement-group-oob"),
          placementType: "spread",
        }),
      );
      yield* sdk(Cloud.deletePlacementGroup({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Cloud.PlacementGroup("Oob", {
          ...team,
          name: name("placement-group-oob-2"),
          placementType: "spread",
        }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getGroup(again.id))?.name).toEqual(name("placement-group-oob-2"));
      yield* stack.destroy();
      expect(yield* getGroup(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloud)(
  "an existing group with the same name and type is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("placement-group-adopt");
      const outside = yield* sdk(
        Cloud.createPlacementGroup({
          ...team,
          name: groupName,
          placementType: "spread",
          metadata: { from: "outside" },
        } as Cloud.CreatePlacementGroupRequest),
      );
      const id = String(outside.id);
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.PlacementGroup("Adopt", {
          ...team,
          name: groupName,
          placementType: "spread",
          metadata: { from: "stack" },
        }),
      );
      expect(adopted.id).toEqual(id);
      expect(withoutOwner((yield* getGroup(id))?.metadata)).toEqual({ from: "stack" });
      yield* stack.destroy();
      expect(yield* getGroup(id)).toBeUndefined();
    }),
  options,
);

run(
  "an unknown placement type fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.PlacementGroup("Bad", { ...team, placementType: "scattered" }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "metadata removed from the config is kept; {} clears it; serverIds lists members",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(
        BetterStack.Cloud.PlacementGroup("Tags", {
          ...team,
          placementType: "compact",
          metadata: { keep: "me" },
        }),
      );
      // A server created into the group shows up in `serverIds`.
      const server = mock.seed("cloud", "server", {
        name: "pg-member",
        status: "running",
        placement_group_id: created.id,
      }).id;
      const kept = yield* stack.deploy(
        BetterStack.Cloud.PlacementGroup("Tags", { ...team, placementType: "compact" }),
      );
      expect(withoutOwner((yield* getGroup(created.id))?.metadata)).toEqual({ keep: "me" });
      expect(kept.serverIds).toEqual([server]);
      yield* stack.deploy(
        BetterStack.Cloud.PlacementGroup("Tags", {
          ...team,
          placementType: "compact",
          metadata: {},
        }),
      );
      expect(withoutOwner((yield* getGroup(created.id))?.metadata)).toEqual({});
      mock.remove("cloud", "server", server);
      yield* stack.destroy();
      expect(yield* getGroup(created.id)).toBeUndefined();
    }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 },
);

test.provider.skipIf(mode !== "offline")(
  "the documented examples plan as creates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const plan = yield* stack.plan(
        Effect.gen(function* () {
          const group = yield* BetterStack.Cloud.PlacementGroup("replicas", {
            placementType: "spread",
          });
          yield* BetterStack.Cloud.PlacementGroup("workers", {
            name: "workers",
            placementType: "compact",
            metadata: { role: "worker" },
          });
          return group;
        }),
      );
      expect(Object.keys(plan.resources).sort()).toEqual(["replicas", "workers"]);
      expect(new Set(Object.values(plan.resources).map((r) => r.action))).toEqual(
        new Set(["create"]),
      );
      // The JSDoc lookup example, type-checked only: a lookup resolves during a deploy
      // (see the list and lookup cases above), and this id doesn't exist.
      void BetterStack.Cloud.PlacementGroup.lookup({ name: "workers" });
    }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 },
);
