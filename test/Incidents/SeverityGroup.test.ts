import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import { enabled, forFile, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });
const rejected = (() => {
  // `failNext` is per mock account, and tests in one file run concurrently: its own account.
  const bound = forFile(`${import.meta.path}.rejected`);
  return { ...bound, test: Test.make({ providers: bound.providers() }).test };
})();

const options = {
  tags: ["provider:betterstack:incidents", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const offline = { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.incidents);

/** The live group, or `undefined` once it is gone. */
const getGroup = (id: string) =>
  sdk(Incidents.getSeverityGroup({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** Live-safe severity channels: nothing that could reach a person. */
const quiet = { call: false, sms: false, email: false, push: false, criticalAlert: false } as const;

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("severity-group");

      // Create
      const created = yield* stack.deploy(
        BetterStack.Incidents.SeverityGroup("Group", { name: groupName, sortIndex: 5 }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(groupName);
      expect(created.sortIndex).toEqual(5);
      expect((yield* getGroup(created.id))?.name).toEqual(groupName);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(
        BetterStack.Incidents.SeverityGroup("Group", { name: groupName, sortIndex: 5 }),
      );
      expect(writes()).toEqual(before);

      // Update in place; removing sortIndex clears it with null
      const renamed = `${groupName}-renamed`;
      const updated = yield* stack.deploy(
        BetterStack.Incidents.SeverityGroup("Group", { name: renamed }),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getGroup(created.id);
      expect(live?.name).toEqual(renamed);
      expect(live?.sortIndex).toBeNull();

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.SeverityGroup);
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
      const created = yield* stack.deploy(BetterStack.Incidents.SeverityGroup("Generated", {}));
      expect(created.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      const updated = yield* stack.deploy(
        BetterStack.Incidents.SeverityGroup("Generated", { sortIndex: 2 }),
      );
      expect(updated.id).toEqual(created.id);
      expect(updated.name).toEqual(created.name);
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
        BetterStack.Incidents.SeverityGroup("Team", { teamId: "t1001" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.SeverityGroup("Team", { teamId: "t1002" }),
      );
      expect(second.teamId).toEqual("t1002");
      expect(first.teamId).toEqual("t1001");
      const left = (team: string) =>
        mock
          .all("incidents", "severity_group")
          .filter((record) => !record.deleted && record.attributes.team_id === team);
      expect(left("t1001")).toEqual([]);
      expect(left("t1002").map((record) => record.id)).toEqual([second.id]);
      yield* stack.destroy();
    }),
  offline,
);

run(
  "a group deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("severity-group-oob");
      const first = yield* stack.deploy(
        BetterStack.Incidents.SeverityGroup("Oob", { name: groupName }),
      );
      yield* sdk(Incidents.deleteSeverityGroup({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.SeverityGroup("Oob", { name: groupName, sortIndex: 1 }),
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
      const groupName = name("severity-group-adopt");
      const outside = yield* sdk(Incidents.createSeverityGroup({ name: groupName }));
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.SeverityGroup("Adopt", { name: groupName, sortIndex: 3 }),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getGroup(outside.id))?.sortIndex).toEqual(3);
      yield* stack.destroy();
      expect(yield* getGroup(outside.id)).toBeUndefined();
    }),
  options,
);

rejected.test.provider.skipIf(!enabled.incidents)(
  "a blank name fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Live (and the mock): 422 {"errors":{"name":["can't be blank"]}}. (A fractional or
      // non-numeric sortIndex is silently cast by the live API, so it can't be the failure case.)
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Incidents.SeverityGroup("Bad", { name: "" })),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

run(
  "a severity joins the group through severityGroupId and leaves it with null",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const severityName = name("severity-group-member");
      const { group, severity } = yield* stack.deploy(
        Effect.gen(function* () {
          const group = yield* BetterStack.Incidents.SeverityGroup("Paging", {
            name: name("severity-group-ref"),
            sortIndex: 1,
          });
          const severity = yield* BetterStack.Incidents.Severity("Member", {
            name: severityName,
            ...quiet,
            severityGroupId: group.id,
          });
          return { group, severity };
        }),
      );
      expect(severity.severityGroupId).toEqual(group.id);
      expect((yield* sdk(Incidents.getSeverity({ id: severity.id }))).severityGroupId).toEqual(
        group.id,
      );
      const { alone } = yield* stack.deploy(
        Effect.gen(function* () {
          yield* BetterStack.Incidents.SeverityGroup("Paging", {
            name: name("severity-group-ref"),
            sortIndex: 1,
          });
          const alone = yield* BetterStack.Incidents.Severity("Member", {
            name: severityName,
            ...quiet,
          });
          return { alone };
        }),
      );
      expect(alone.id).toEqual(severity.id);
      expect((yield* sdk(Incidents.getSeverity({ id: severity.id }))).severityGroupId).toBeNull();
      yield* stack.destroy();
      expect(yield* getGroup(group.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "the documented example deploys (offline: it pages people)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { paging, critical } = yield* stack.deploy(
        Effect.gen(function* () {
          const paging = yield* BetterStack.Incidents.SeverityGroup("paging", {
            name: "Paging",
            sortIndex: 1,
          });
          const critical = yield* BetterStack.Incidents.Severity("critical", {
            name: "Critical",
            call: true,
            push: true,
            criticalAlert: true,
            severityGroupId: paging.id,
          });
          return { paging, critical };
        }),
      );
      expect(critical.severityGroupId).toEqual(paging.id);
      expect(critical.criticalAlert).toEqual(true);
      yield* stack.destroy();
    }),
  offline,
);
