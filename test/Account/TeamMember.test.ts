import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Account from "../../src/sdk/services/account.ts";
import { mock, mode, name, providers, sdk } from "../support/index.ts";

/*
 * Offline only, no exceptions: inviting a team member e-mails them, and the
 * live account has real people in it. `TeamReads.test.ts` checks the live reads.
 */
const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });
const run = test.provider.skipIf(mode !== "offline");
const options = { tags: ["provider:betterstack:account", "unit"], timeout: 60_000 };

const email = (suffix: string) => `${name(`team-member-${suffix}`)}@example.com`;

/**
 * The member with this e-mail, or `undefined`. `?email=` answers the one member
 * (`{ data: {...} }`, read as a one-item list) or 404 when there is none (live).
 */
const getMember = (address: string) =>
  sdk(Account.listTeamMember({ email: address })).pipe(
    Effect.map((list) => list.data[0]),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

const writes = () => mock.requests().filter((r) => r.method !== "GET").length;

run(
  "invite, no-op, change role in place, list, lookup and remove",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const address = email("main");

      const created = yield* stack.deploy(
        BetterStack.Account.TeamMember("Member", { email: address, roleId: "11" }),
      );
      expect(created.email).toEqual(address);
      expect(created.roleId).toEqual("11");
      expect((yield* getMember(address))?.id).toEqual(created.id);
      // An invitation: one create, no role change needed.
      expect(
        mock
          .requests({ operationId: /team_member/ })
          .filter((r) => r.method !== "GET")
          .map((r) => r.operationId),
      ).toEqual(["create_team_member"]);

      // No-op redeploy
      const before = writes();
      yield* stack.deploy(
        BetterStack.Account.TeamMember("Member", { email: address, roleId: "11" }),
      );
      expect(writes()).toEqual(before);

      // Role change in place: POST /team-members/{email}/change-role/{role_id}
      const updated = yield* stack.deploy(
        BetterStack.Account.TeamMember("Member", { email: address, roleId: "42" }),
      );
      expect(updated.id).toEqual(created.id);
      expect((yield* getMember(address))?.roleId).toEqual("42");
      const change = mock.requests({ operationId: "update_team_member" }).at(-1);
      expect(change?.method).toEqual("POST");
      expect(change?.path).toContain(`/change-role/42`);

      // list and lookup (by e-mail, ignoring case)
      const provider = yield* Provider.findProvider(BetterStack.Account.TeamMember);
      expect((yield* provider.list()).map((m) => m.email)).toContain(address);
      expect((yield* provider.lookup!({ email: address.toUpperCase() }))?.id).toEqual(created.id);

      // Remove: DELETE /team-members?email=
      yield* stack.destroy();
      expect(yield* getMember(address)).toBeUndefined();
      expect(mock.requests({ operationId: "delete_team_member" }).at(-1)?.query).toMatchObject({
        email: address,
      });
    }),
  options,
);

run(
  "a built-in role is resolved to its id for the change-role call",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const lead = mock.seed("account", "role", { name: "Team lead", role: "team_lead" }).id;
      mock.seed("account", "role", { name: "Responder", role: "responder" });
      const address = email("role");
      yield* stack.deploy(
        BetterStack.Account.TeamMember("Member", { email: address, role: "responder" }),
      );
      const updated = yield* stack.deploy(
        BetterStack.Account.TeamMember("Member", { email: address, role: "team_lead" }),
      );
      expect(updated.roleId).toEqual(lead);
      const change = mock.requests({ operationId: "update_team_member" }).at(-1);
      expect(change?.path).toContain(`/change-role/${lead}`);
      yield* stack.destroy();
    }),
  options,
);

run(
  "changing the e-mail replaces the member",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = email("first");
      const second = email("second");
      const a = yield* stack.deploy(BetterStack.Account.TeamMember("Member", { email: first }));
      const b = yield* stack.deploy(BetterStack.Account.TeamMember("Member", { email: second }));
      expect(b.id).not.toEqual(a.id);
      expect(b.email).toEqual(second);
      expect(yield* getMember(first)).toBeUndefined();
      yield* stack.destroy();
      expect(yield* getMember(second)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "changing teamId replaces the member",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const address = email("team");
      const a = yield* stack.deploy(
        BetterStack.Account.TeamMember("Member", { email: address, teamId: "t1001" }),
      );
      expect(a.teamId).toEqual("t1001");
      yield* stack.deploy(
        BetterStack.Account.TeamMember("Member", { email: address, teamId: "t1002" }),
      );
      // The mock's create-returns-existing matches the e-mail across teams (the
      // API's is per team), so check the wire: an invite into t1002, then the
      // t1001 membership removed.
      const wire = mock
        .requests({ operationId: /^(create|delete)_team_member$/ })
        .filter(
          (r) =>
            (r.body as { email?: string } | undefined)?.email === address ||
            r.query.email === address,
        )
        .map((r) => `${r.operationId} ${r.query.team_id}`);
      expect(wire).toEqual([
        "create_team_member t1001",
        "create_team_member t1002",
        "delete_team_member t1001",
      ]);
      yield* stack.destroy();
    }),
  options,
);

run(
  "a member removed out of band is invited again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const address = email("oob");
      const first = yield* stack.deploy(
        BetterStack.Account.TeamMember("Member", { email: address, roleId: "11" }),
      );
      yield* sdk(Account.deleteTeamMember({ email: address }));
      const again = yield* stack.deploy(
        BetterStack.Account.TeamMember("Member", { email: address, roleId: "42" }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getMember(address))?.roleId).toEqual("42");
      yield* stack.destroy();
    }),
  options,
);

run(
  "an existing member is not silently taken over (create would answer it unchanged)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const address = email("owned");
      yield* sdk(Account.createTeamMember({ email: address, roleId: "11" }));
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Account.TeamMember("Member", { email: address, roleId: "42" })),
      );
      expect(error._tag).toEqual("OwnedBySomeoneElse");
      expect((yield* getMember(address))?.roleId).toEqual("11");
      yield* sdk(Account.deleteTeamMember({ email: address }));
    }),
  options,
);

adopting.test.provider.skipIf(mode !== "offline")(
  "an existing member is adopted with --adopt and its role converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const address = email("adopt");
      const outside = yield* sdk(Account.createTeamMember({ email: address, roleId: "11" }));
      const adopted = yield* stack.deploy(
        BetterStack.Account.TeamMember("Member", { email: address, roleId: "42" }),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getMember(address))?.roleId).toEqual("42");
      yield* stack.destroy();
      expect(yield* getMember(address)).toBeUndefined();
    }),
  options,
);

run(
  "a role the organization doesn't have fails with a typed RoleNotFound",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const address = email("norole");
      // Invited as responder first; then a role with no id to change to.
      yield* stack.deploy(BetterStack.Account.TeamMember("Member", { email: address }));
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Account.TeamMember("Member", { email: address, role: "billing_admin" }),
        ),
      );
      expect(error._tag).toEqual("RoleNotFound");
      yield* stack.destroy();
    }),
  options,
);

run(
  "an invalid e-mail fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      mock.failNext({ operationId: "create_team_member" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Account.TeamMember("Member", { email: "not-an-email" })),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

run(
  "a member is read with the API's ?email= filter, never by listing the whole team",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const address = email("filtered");
      const mark = mock.mark();
      yield* stack.deploy(
        BetterStack.Account.TeamMember("Member", { email: address, roleId: "11" }),
      );
      const reads = mock
        .requests({ since: mark })
        .filter((r) => r.operationId === "list_team_member");
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.every((r) => r.query.email === address)).toBe(true);
      yield* stack.destroy();
    }),
  options,
);

run(
  "`alchemy nuke` never sweeps team members",
  () =>
    Effect.gen(function* () {
      const provider = yield* Provider.findProvider(BetterStack.Account.TeamMember);
      expect(provider.nuke?.skip).toEqual(true);
    }),
  options,
);
