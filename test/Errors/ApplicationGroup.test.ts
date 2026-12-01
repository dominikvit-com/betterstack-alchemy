import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Errors from "../../src/sdk/services/errors.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:errors", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const run = test.provider.skipIf(!enabled.errors);

/** The live group, or `undefined` once it is gone. */
const getGroup = (id: string) =>
  sdk(Errors.getApplicationGroup({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("application-group");

      // Create
      const created = yield* stack.deploy(
        BetterStack.Errors.ApplicationGroup("Group", { name: groupName, sortIndex: 5 }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(groupName);
      expect(created.sortIndex).toEqual(5);
      expect((yield* getGroup(created.id))?.name).toEqual(groupName);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(
        BetterStack.Errors.ApplicationGroup("Group", { name: groupName, sortIndex: 5 }),
      );
      expect(writes()).toEqual(before);

      // Update in place; removing sortIndex clears it with null
      const renamed = `${groupName}-renamed`;
      const updated = yield* stack.deploy(
        BetterStack.Errors.ApplicationGroup("Group", { name: renamed }),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getGroup(created.id);
      expect(live?.name).toEqual(renamed);
      expect(live?.sortIndex).toBeNull();

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Errors.ApplicationGroup);
      expect((yield* provider.list()).map((group) => group.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.name).toEqual(renamed);

      // Delete
      yield* stack.destroy();
      expect(yield* getGroup(created.id)).toBeUndefined();
    }),
  options,
);

// Offline only: a generated name doesn't carry the live test prefix (`name(...)`).
test.provider.skipIf(mode !== "offline")(
  "a generated name is kept across updates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(BetterStack.Errors.ApplicationGroup("Generated", {}));
      expect(created.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      const updated = yield* stack.deploy(
        BetterStack.Errors.ApplicationGroup("Generated", { sortIndex: 2 }),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.name).toEqual(created.name);
      yield* stack.destroy();
      expect(yield* getGroup(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "a sortIndex-only change keeps the name (update requires it)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("application-group-sort");
      const created = yield* stack.deploy(
        BetterStack.Errors.ApplicationGroup("Sorted", { name: groupName, sortIndex: 1 }),
      );
      const updated = yield* stack.deploy(
        BetterStack.Errors.ApplicationGroup("Sorted", { name: groupName, sortIndex: 7 }),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getGroup(created.id);
      expect(live?.sortIndex).toEqual(7);
      expect(live?.name).toEqual(groupName);
      if (mode === "offline") {
        const patch = mock.requests({ operationId: "update_application_group" }).at(-1);
        expect(patch?.body).toEqual({ name: groupName, sort_index: 7 });
      }
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId replaces the group",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Errors.ApplicationGroup("Group", { teamId: "t1001" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Errors.ApplicationGroup("Group", { teamId: "t1002" }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.teamId).toEqual("t1002");
      // Ids are per team in the mock: check the first team has none left.
      const left = mock
        .all("errors", "application_group")
        .filter((record) => !record.deleted && record.attributes.team_id === "t1001");
      expect(left).toEqual([]);
      yield* stack.destroy();
    }),
  { tags: ["provider:betterstack:errors", "unit"], timeout: 60_000 },
);

run(
  "a group deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("application-group-oob");
      const first = yield* stack.deploy(
        BetterStack.Errors.ApplicationGroup("Group", { name: groupName }),
      );
      yield* sdk(Errors.deleteApplicationGroup({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Errors.ApplicationGroup("Group", { name: groupName, sortIndex: 1 }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getGroup(again.id))?.sortIndex).toEqual(1);
      yield* stack.destroy();
      expect(yield* getGroup(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.errors)(
  "an existing group with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("application-group-adopt");
      const outside = yield* sdk(Errors.createApplicationGroup({ name: groupName }));
      const adopted = yield* stack.deploy(
        BetterStack.Errors.ApplicationGroup("Group", { name: groupName, sortIndex: 3 }),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getGroup(outside.id))?.sortIndex).toEqual(3);
      yield* stack.destroy();
      expect(yield* getGroup(outside.id)).toBeUndefined();
    }),
  options,
);

// Offline only: the live API accepts every value the props can express (it
// rounds a fractional sortIndex and accepts a blank name, both seen
// 2026-12-01), so the typed failure path is the mock answering 422.
test.provider.skipIf(mode !== "offline")(
  "a refused create fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      mock.failNext({ operationId: "create_application_group" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Errors.ApplicationGroup("Bad", { name: name("application-group-bad") }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);
