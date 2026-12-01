/**
 * Account reference data (`src/Account/Reference.ts`): roles and teams.
 * Live runs are READ-ONLY (GETs only).
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import { enabled, mock, mode, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });

const options = {
  tags: ["provider:betterstack:account", mode === "live" ? "live" : "unit"],
  timeout: 120_000,
};
const offline = test.provider.skipIf(mode !== "offline");
const live = test.provider.skipIf(mode !== "live" || !enabled.account);

const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

offline(
  "roles by name or built-in kind, teams by name, misses",
  () =>
    Effect.gen(function* () {
      const responder = mock.seed("account", "role", { name: "Responder", role: "responder" });
      const lead = mock.seed("account", "role", { name: "Team lead", role: "team_lead" });
      mock.seed("account", "role", { name: "On-call only", role: "custom" });
      expect((yield* sdk(BetterStack.Account.roles())).length).toEqual(3);
      expect((yield* sdk(BetterStack.Account.findRole("responder"))).id).toEqual(responder.id);
      expect((yield* sdk(BetterStack.Account.findRole("team_lead"))).id).toEqual(lead.id);
      expect((yield* sdk(BetterStack.Account.findRole("on-call only"))).role).toEqual("custom");
      expect(yield* sdk(tagOf(BetterStack.Account.findRole("emperor")))).toEqual(
        "ReferenceNotFound",
      );

      const staging = mock.seed("account", "team", { name: "Staging" });
      mock.seed("account", "team", { name: "Production" });
      expect((yield* sdk(BetterStack.Account.teams())).length).toBeGreaterThanOrEqual(2);
      expect((yield* sdk(BetterStack.Account.findTeam("staging"))).id).toEqual(staging.id);
      expect(yield* sdk(tagOf(BetterStack.Account.findTeam("Nope")))).toEqual("ReferenceNotFound");
      const sent = mock.requests().filter((r) => r.operationId === "list_team");
      expect(sent.at(-1)?.query).toMatchObject({ search: "Nope" });
    }),
  options,
);

live(
  "live, read-only: roles and teams",
  () =>
    Effect.gen(function* () {
      const roles = yield* sdk(BetterStack.Account.roles());
      expect(roles.length).toBeGreaterThan(0);
      expect((yield* sdk(BetterStack.Account.findRole("responder"))).role).toEqual("responder");
      const teams = yield* sdk(BetterStack.Account.teams());
      expect(teams.map((team) => team.id)).toContain(process.env.BETTERSTACK_TEAM_ID);
      console.log(
        "REFERENCE-FACTS account",
        JSON.stringify({ roles: roles.map((r) => `${r.name}:${r.role}`), teams: teams.length }),
      );
    }),
  options,
);
