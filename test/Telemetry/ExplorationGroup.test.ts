import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:telemetry", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const run = test.provider.skipIf(!enabled.telemetry);

/** The live group, or `undefined` once it is gone. */
const getGroup = (id: string) =>
  sdk(Telemetry.getExplorationGroup({ id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("exploration-group");

      // Create
      const created = yield* stack.deploy(
        BetterStack.Telemetry.ExplorationGroup("Group", { name: groupName }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(groupName);
      expect((yield* getGroup(created.id))?.name).toEqual(groupName);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(BetterStack.Telemetry.ExplorationGroup("Group", { name: groupName }));
      expect(writes()).toEqual(before);

      // Update in place
      const renamed = `${groupName}-renamed`;
      const updated = yield* stack.deploy(
        BetterStack.Telemetry.ExplorationGroup("Group", { name: renamed }),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.name).toEqual(renamed);
      expect((yield* getGroup(created.id))?.name).toEqual(renamed);

      // list (tolerates groups this test did not create) and lookup
      const provider = yield* Provider.findProvider(BetterStack.Telemetry.ExplorationGroup);
      expect((yield* provider.list()).map((group) => group.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.name).toEqual(renamed);

      // Delete
      yield* stack.destroy();
      expect(yield* getGroup(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "a generated name is kept across deploys",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(BetterStack.Telemetry.ExplorationGroup("Generated", {}));
      expect(created.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      const again = yield* stack.deploy(BetterStack.Telemetry.ExplorationGroup("Generated", {}));
      expect(again.id).toEqual(created.id);
      expect(again.name).toEqual(created.name);
      yield* stack.destroy();
      expect(yield* getGroup(created.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId replaces the group",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Telemetry.ExplorationGroup("Team", { teamId: "t1001" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Telemetry.ExplorationGroup("Team", { teamId: "t1002" }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.teamId).toEqual("t1002");
      const left = mock
        .all("telemetry", "exploration_group")
        .filter((record) => !record.deleted && record.attributes.team_id === "t1001");
      expect(left).toEqual([]);
      yield* stack.destroy();
    }),
  { tags: ["provider:betterstack:telemetry", "unit"], timeout: 60_000 },
);

run(
  "a group deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("exploration-group-oob");
      const first = yield* stack.deploy(
        BetterStack.Telemetry.ExplorationGroup("Group", { name: groupName }),
      );
      yield* sdk(Telemetry.deleteExplorationGroup({ id: first.id }));
      // A changed prop makes the engine reconcile, which observes the group is gone.
      const again = yield* stack.deploy(
        BetterStack.Telemetry.ExplorationGroup("Group", { name: `${groupName}-again` }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getGroup(again.id))?.name).toEqual(`${groupName}-again`);
      yield* stack.destroy();
      expect(yield* getGroup(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.telemetry)(
  "an existing group with the same name is adopted",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("exploration-group-adopt");
      const outside = yield* sdk(Telemetry.createExplorationGroup({ name: groupName }));
      const adopted = yield* stack.deploy(
        BetterStack.Telemetry.ExplorationGroup("Group", { name: groupName }),
      );
      expect(adopted.id).toEqual(outside.id);
      yield* stack.destroy();
      expect(yield* getGroup(outside.id)).toBeUndefined();
    }),
  options,
);

// The live API accepts every name (empty, 400 characters) and coerces a non-numeric
// sortIndex, so there is no input it refuses: the typed-error path is steered offline.
test.provider.skipIf(mode !== "offline")(
  "a refused create fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      mock.failNext({ operationId: "create_exploration_group" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Telemetry.ExplorationGroup("Bad", { name: "" })),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);
