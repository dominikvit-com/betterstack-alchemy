import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

const options = {
  tags: ["provider:betterstack:incidents", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 300_000 : 60_000,
};
const run = test.provider.skipIf(!enabled.incidents);

/** The live group, or `undefined` once it is gone. */
const getGroup = (id: string) =>
  sdk(Incidents.getMonitorGroup({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("monitor-group");

      // Create
      const created = yield* stack.deploy(
        BetterStack.Incidents.MonitorGroup("Group", { name: groupName, sortIndex: 5 }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(groupName);
      expect(created.sortIndex).toEqual(5);
      expect((yield* getGroup(created.id))?.name).toEqual(groupName);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(
        BetterStack.Incidents.MonitorGroup("Group", { name: groupName, sortIndex: 5 }),
      );
      expect(writes()).toEqual(before);

      // Update in place; removing sortIndex clears it with null
      const renamed = `${groupName}-renamed`;
      const updated = yield* stack.deploy(
        BetterStack.Incidents.MonitorGroup("Group", { name: renamed }),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getGroup(created.id);
      expect(live?.name).toEqual(renamed);
      expect(live?.sortIndex).toBeNull();

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.MonitorGroup);
      expect((yield* provider.list()).map((group) => group.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.name).toEqual(renamed);

      // Delete
      yield* stack.destroy();
      expect(yield* getGroup(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "a generated name is kept across updates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(BetterStack.Incidents.MonitorGroup("Generated", {}));
      expect(created.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      const updated = yield* stack.deploy(
        BetterStack.Incidents.MonitorGroup("Generated", { sortIndex: 2 }),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.name).toEqual(created.name);
      yield* stack.destroy();
      expect(yield* getGroup(created.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "paused is applied by an update right after create",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(
        BetterStack.Incidents.MonitorGroup("Paused", {
          name: name("monitor-group-paused"),
          paused: true,
        }),
      );
      const writesToIt = mock
        .requests()
        .filter((r) => r.method !== "GET" && r.path.includes(created.id));
      expect(writesToIt.map((r) => r.method)).toEqual(["PATCH"]);
      yield* stack.destroy();
    }),
  { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 },
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId replaces the group",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Incidents.MonitorGroup("Group", { teamId: "t1001" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.MonitorGroup("Group", { teamId: "t1002" }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.teamId).toEqual("t1002");
      // Ids are per team in the mock: check the first team has none left.
      const left = mock
        .all("incidents", "monitor_group")
        .filter((record) => !record.deleted && record.attributes.team_id === "t1001");
      expect(left).toEqual([]);
      yield* stack.destroy();
    }),
  { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 },
);

run(
  "a group deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("monitor-group-oob");
      const first = yield* stack.deploy(
        BetterStack.Incidents.MonitorGroup("Group", { name: groupName }),
      );
      yield* sdk(Incidents.deleteMonitorGroup({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.MonitorGroup("Group", { name: groupName, sortIndex: 1 }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getGroup(again.id))?.sortIndex).toEqual(1);
      yield* stack.destroy();
      expect(yield* getGroup(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.incidents)(
  "an existing group with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("monitor-group-adopt");
      const outside = yield* sdk(Incidents.createMonitorGroup({ name: groupName }));
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.MonitorGroup("Group", { name: groupName, sortIndex: 3 }),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getGroup(outside.id))?.sortIndex).toEqual(3);
      yield* stack.destroy();
      expect(yield* getGroup(outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "a blank name fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Live: 422 {"errors":{"name":["can't be blank"]}}. (A fractional sortIndex is
      // cast to an integer by the live API, so it can't be the failure case.)
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Incidents.MonitorGroup("Bad", { name: "" })),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      expect((error as { body?: unknown }).body).toEqual({ errors: { name: ["can't be blank"] } });
      yield* stack.destroy();
    }),
  options,
);

run(
  "a monitor joins the group through monitorGroupId and leaves it with null",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Paused, all alert channels off: the live run uses a real team (AGENTS.md, Tests).
      const monitorProps = {
        url: "https://example.com/grouped",
        monitorType: "status" as const,
        checkFrequency: 180,
        paused: true,
        call: false,
        sms: false,
        email: false,
        push: false,
        criticalAlert: false,
      };
      const { group, monitor } = yield* stack.deploy(
        Effect.gen(function* () {
          const group = yield* BetterStack.Incidents.MonitorGroup("Group", {
            name: name("monitor-group-ref"),
          });
          const monitor = yield* BetterStack.Incidents.Monitor("Grouped", {
            ...monitorProps,
            monitorGroupId: group.id,
          });
          return { group, monitor };
        }),
      );
      expect(monitor.monitorGroupId).toEqual(group.id);
      expect((yield* sdk(Incidents.getMonitor({ id: monitor.id }))).monitorGroupId).toEqual(
        group.id,
      );

      // Dropping the reference clears it on the monitor.
      const { monitor: alone } = yield* stack.deploy(
        Effect.gen(function* () {
          yield* BetterStack.Incidents.MonitorGroup("Group", { name: name("monitor-group-ref") });
          const monitor = yield* BetterStack.Incidents.Monitor("Grouped", monitorProps);
          return { monitor };
        }),
      );
      expect(alone.id).toEqual(monitor.id);
      expect((yield* sdk(Incidents.getMonitor({ id: monitor.id }))).monitorGroupId).toBeNull();
      yield* stack.destroy();
    }),
  options,
);
