import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Account from "../../src/sdk/services/account.ts";
import { enabled, mock, mode, providers, sdk } from "../support/index.ts";

/*
 * READ-ONLY: the only Account test allowed live (`BETTERSTACK_TEST_LIVE_APIS=account`).
 * It lists teams, the members of the credentials' team and the roles, through
 * the SDK and the providers' `list`/`lookup`, and asserts they decode. It
 * never writes.
 */
const { test } = Test.make({ providers: providers() });
const options = {
  tags: ["provider:betterstack:account", mode === "live" ? "live" : "unit"],
  timeout: 60_000,
};

test.provider.skipIf(!enabled.account)(
  "teams, team members and roles decode (read-only)",
  (_stack) =>
    Effect.gen(function* () {
      if (mode === "offline") {
        mock.seed("account", "team", { name: "Test team" });
        mock.seed("account", "team_member", { email: "reader@example.com", role: "member" });
        mock.seed("account", "role", { name: "Responder", role: "responder" });
      }
      const teamId = process.env.BETTERSTACK_TEAM_ID;

      // Teams: every one decodes with an id (`t123` on the API; the mock
      // numbers its teams without the prefix) and a name.
      const teams = yield* sdk(Account.listTeam({}));
      expect(teams.data.length).toBeGreaterThan(0);
      for (const team of teams.data) {
        expect(team.id).toMatch(mode === "live" ? /^t\d+$/ : /^t?\d+$/);
        expect(team.name).toEqual(expect.any(String));
      }
      if (mode === "live" && teamId) {
        expect(teams.data.map((t) => t.id)).toContain(teamId);
        const team = yield* sdk(Account.getTeam({ id: teamId }));
        expect(team.id).toEqual(teamId);
        const provider = yield* Provider.findProvider(BetterStack.Account.Team);
        expect((yield* provider.lookup!({ id: teamId }))?.id).toEqual(teamId);
      }

      // Team members of the credentials' team: each has an id and an e-mail.
      const members = yield* sdk(Account.listTeamMember({}));
      expect(members.data.length).toBeGreaterThan(0);
      for (const member of members.data) {
        expect(member.id).toEqual(expect.any(String));
        expect(member.email).toMatch(/@/);
      }
      // lookup by e-mail finds the same member through `?email=`.
      const first = members.data[0]!;
      const provider = yield* Provider.findProvider(BetterStack.Account.TeamMember);
      expect((yield* provider.lookup!({ email: first.email! }))?.id).toEqual(first.id);

      // Roles: built-in ones carry their `role`.
      const roles = yield* sdk(Account.listRole({}));
      expect((roles.data ?? []).length).toBeGreaterThan(0);
      for (const role of roles.data ?? []) {
        expect(role.id).toEqual(expect.any(String));
      }
    }),
  options,
);
