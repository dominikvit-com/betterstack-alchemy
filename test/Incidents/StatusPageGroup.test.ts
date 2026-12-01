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
  sdk(Incidents.getStatusPageGroup({ id })).pipe(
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
      const groupName = name("status-page-group");

      // Create
      const created = yield* stack.deploy(
        BetterStack.Incidents.StatusPageGroup("Group", { name: groupName, sortIndex: 5 }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(groupName);
      expect(created.sortIndex).toEqual(5);
      expect((yield* getGroup(created.id))?.name).toEqual(groupName);

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(
        BetterStack.Incidents.StatusPageGroup("Group", { name: groupName, sortIndex: 5 }),
      );
      expect(writes()).toEqual(before);

      // Update in place; removing sortIndex clears it with null
      const renamed = `${groupName}-renamed`;
      const updated = yield* stack.deploy(
        BetterStack.Incidents.StatusPageGroup("Group", { name: renamed }),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getGroup(created.id);
      expect(live?.name).toEqual(renamed);
      expect(live?.sortIndex).toBeNull();

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Incidents.StatusPageGroup);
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
      const created = yield* stack.deploy(BetterStack.Incidents.StatusPageGroup("Generated", {}));
      expect(created.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      const updated = yield* stack.deploy(
        BetterStack.Incidents.StatusPageGroup("Generated", { sortIndex: 2 }),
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
        BetterStack.Incidents.StatusPageGroup("Team", { teamId: "t1001" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Incidents.StatusPageGroup("Team", { teamId: "t1002" }),
      );
      // The API returns no team on a status page group: check the requests and the mock instead.
      expect(second.id).not.toEqual(first.id);
      const creates = mock
        .requests({ operationId: "create_status_page_group" })
        .filter((r) => r.query.team_id === "t1001" || r.query.team_id === "t1002")
        .map((r) => r.query.team_id);
      expect(creates).toEqual(["t1001", "t1002"]);
      const gone = yield* Effect.flip(
        sdk(Incidents.getStatusPageGroup({ id: first.id, teamId: "t1001" })),
      );
      expect(gone._tag).toEqual("NotFound");
      expect(
        (yield* sdk(Incidents.getStatusPageGroup({ id: second.id, teamId: "t1002" }))).id,
      ).toEqual(second.id);
      yield* stack.destroy();
    }),
  offline,
);

run(
  "a group deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const groupName = name("status-page-group-oob");
      const first = yield* stack.deploy(
        BetterStack.Incidents.StatusPageGroup("Oob", { name: groupName }),
      );
      yield* sdk(Incidents.deleteStatusPageGroup({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Incidents.StatusPageGroup("Oob", { name: groupName, sortIndex: 1 }),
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
      const groupName = name("status-page-group-adopt");
      const outside = yield* sdk(Incidents.createStatusPageGroup({ name: groupName }));
      const adopted = yield* stack.deploy(
        BetterStack.Incidents.StatusPageGroup("Adopt", { name: groupName, sortIndex: 3 }),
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
      // The spec has no minLength, so the mock is steered offline; the live API answers
      // 422 {"errors":{"name":["can't be blank"]}}. (A fractional or non-numeric sortIndex is
      // silently coerced by the live API, so it can't be the failure case.)
      if (mode === "offline")
        rejected.mock.failNext({ operationId: "create_status_page_group" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Incidents.StatusPageGroup("Bad", { name: "" })),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

run(
  "a status page joins the group through statusPageGroupId and leaves it with null",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Live-safe: an unpublished page without subscribers.
      const page = {
        companyName: "Alchemy test",
        subdomain: name("status-page-group-member"),
        timezone: "UTC",
        published: false,
        subscribable: false,
      };
      const { group, statusPage } = yield* stack.deploy(
        Effect.gen(function* () {
          const group = yield* BetterStack.Incidents.StatusPageGroup("Acme", {
            name: name("status-page-group-ref"),
          });
          const statusPage = yield* BetterStack.Incidents.StatusPage("Member", {
            ...page,
            statusPageGroupId: group.id,
          });
          return { group, statusPage };
        }),
      );
      expect(statusPage.statusPageGroupId).toEqual(group.id);
      expect(
        (yield* sdk(Incidents.getStatusPage({ id: statusPage.id }))).statusPageGroupId,
      ).toEqual(group.id);
      const { alone } = yield* stack.deploy(
        Effect.gen(function* () {
          yield* BetterStack.Incidents.StatusPageGroup("Acme", {
            name: name("status-page-group-ref"),
          });
          const alone = yield* BetterStack.Incidents.StatusPage("Member", page);
          return { alone };
        }),
      );
      expect(alone.id).toEqual(statusPage.id);
      expect(
        (yield* sdk(Incidents.getStatusPage({ id: statusPage.id }))).statusPageGroupId,
      ).toBeNull();
      yield* stack.destroy();
      expect(yield* getGroup(group.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "the documented example deploys",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { pages, status } = yield* stack.deploy(
        Effect.gen(function* () {
          const pages = yield* BetterStack.Incidents.StatusPageGroup("acme", {
            name: "Acme Cloud",
          });
          const status = yield* BetterStack.Incidents.StatusPage("acme-status", {
            companyName: "Acme Cloud",
            // The JSDoc example's subdomain, made distinct: subdomains are unique across Better
            // Stack (the mock enforces it across files), and StatusPage.test.ts uses the original.
            subdomain: "acme-cloud-status-group",
            timezone: "UTC",
            statusPageGroupId: pages.id,
          });
          return { pages, status };
        }),
      );
      expect(status.statusPageGroupId).toEqual(pages.id);
      yield* stack.destroy();
    }),
  offline,
);
