// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region team
    const team = yield* BetterStack.Account.Team("platform", {
      name: "Platform team",
      incidentGroupingPeriod: 600,
      incidentGroupingMetadataScope: ["environment"],
    });
    yield* BetterStack.Errors.Application("api-errors", {
      platform: "bun_errors",
      teamId: team.id,
    });
    // #endregion team

    // #region destroy
    yield* BetterStack.Account.Team("preview", { name: "Preview team" }).pipe(
      RemovalPolicy.destroy(),
    );
    // #endregion destroy

    // #region member
    yield* BetterStack.Account.TeamMember("ada", {
      email: "ada@example.com",
      role: "team_lead",
    });
    // #endregion member

    // #region reference
    const staging = yield* BetterStack.Account.findTeam("Staging").pipe(Effect.orDie);
    const lead = yield* BetterStack.Account.findRole("team_lead").pipe(Effect.orDie);
    // #endregion reference

    return { teamId: team.id, stagingId: staging.id, leadRoleId: lead.id };
  }),
);
