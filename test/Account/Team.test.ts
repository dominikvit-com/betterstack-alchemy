import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Account from "../../src/sdk/services/account.ts";
import { mock, mode, name, providers, sdk } from "../support/index.ts";

/*
 * Offline only, no exceptions: creating teams in the owner's organization
 * cannot be undone from here. `TeamReads.test.ts` checks the live reads.
 */
const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });
const run = test.provider.skipIf(mode !== "offline");
const options = { tags: ["provider:betterstack:account", "unit"], timeout: 60_000 };

/** The team, or `undefined` once it is gone. */
const getTeam = (id: string) =>
  sdk(Account.getTeam({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

const writes = () => mock.requests().filter((r) => r.method !== "GET").length;

/** A team the stack deletes on destroy. */
const team = (props: BetterStack.Account.TeamProps) =>
  BetterStack.Account.Team("Team", props).pipe(RemovalPolicy.destroy());

run(
  "create, no-op, update, list, lookup and delete (with RemovalPolicy.destroy)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const teamName = name("team");

      const created = yield* stack.deploy(
        team({
          name: teamName,
          incidentGroupingPeriod: 600,
          incidentGroupingMetadataScope: ["environment"],
          logoRemoteUrl: "https://example.com/logo.png",
        }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(teamName);
      const live = yield* getTeam(created.id);
      expect(live?.incidentGroupingPeriod).toEqual(600);
      expect(live?.incidentGroupingMetadataScope).toEqual(["environment"]);

      // No-op redeploy
      const before = writes();
      yield* stack.deploy(
        team({
          name: teamName,
          incidentGroupingPeriod: 600,
          incidentGroupingMetadataScope: ["environment"],
          logoRemoteUrl: "https://example.com/logo.png",
        }),
      );
      expect(writes()).toEqual(before);

      // Update in place; removing logoRemoteUrl clears it with null.
      const updated = yield* stack.deploy(
        team({ name: teamName, incidentGroupingPeriod: 0, reportingEnabled: true }),
      );
      expect(updated.id).toEqual(created.id);
      const after = yield* getTeam(created.id);
      expect(after?.incidentGroupingPeriod).toEqual(0);
      expect(after?.reportingEnabled).toEqual(true);
      expect(after?.logoRemoteUrl).toBeNull();

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Account.Team);
      expect((yield* provider.list()).map((t) => t.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.name).toEqual(teamName);

      // Delete: RemovalPolicy.destroy() opts into DELETE /api/v3/teams/{id}.
      yield* stack.destroy();
      expect(yield* getTeam(created.id)).toBeUndefined();
      expect(mock.requests({ operationId: "delete_team" }).length).toBeGreaterThan(0);
    }),
  options,
);

run(
  "retained by default: destroy forgets the team and deletes nothing",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(
        BetterStack.Account.Team("Kept", { name: name("team-retained") }),
      );
      yield* stack.destroy();
      expect((yield* getTeam(created.id))?.name).toEqual(name("team-retained"));
      expect(
        mock.requests({ operationId: "delete_team" }).filter((r) => r.path.endsWith(created.id)),
      ).toEqual([]);
      // Clean up the mock account by hand.
      yield* sdk(Account.deleteTeam({ id: created.id }));
    }),
  options,
);

run(
  "a generated name is kept across updates",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(team({}));
      expect(created.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      const updated = yield* stack.deploy(team({ onCallReminderSms: true }));
      expect(updated.id).toEqual(created.id);
      expect(updated.name).toEqual(created.name);
      yield* stack.destroy();
      expect(yield* getTeam(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "a team deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const teamName = name("team-oob");
      const first = yield* stack.deploy(team({ name: teamName }));
      yield* sdk(Account.deleteTeam({ id: first.id }));
      const again = yield* stack.deploy(team({ name: teamName, reportingEnabled: true }));
      expect(again.id).not.toEqual(first.id);
      expect((yield* getTeam(again.id))?.reportingEnabled).toEqual(true);
      yield* stack.destroy();
      expect(yield* getTeam(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(mode !== "offline")(
  "an existing team with the same name (ignoring case) is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const teamName = name("team-adopt");
      const outside = yield* sdk(Account.createTeam({ name: teamName.toUpperCase() }));
      const adopted = yield* stack.deploy(
        BetterStack.Account.Team("Team", { name: teamName, reportingEnabled: true }).pipe(
          RemovalPolicy.destroy(),
        ),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getTeam(outside.id))?.reportingEnabled).toEqual(true);
      yield* stack.destroy();
      expect(yield* getTeam(outside.id)).toBeUndefined();
    }),
  options,
);

run(
  "a negative incidentGroupingPeriod fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The manual Account spec has no ranges: steer the mock as the API answers.
      mock.failNext({ operationId: "create_team" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(team({ name: name("team-bad"), incidentGroupingPeriod: -1 })),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

run(
  "`alchemy nuke` never sweeps teams",
  () =>
    Effect.gen(function* () {
      const provider = yield* Provider.findProvider(BetterStack.Account.Team);
      expect(provider.nuke?.skip).toEqual(true);
    }),
  options,
);
