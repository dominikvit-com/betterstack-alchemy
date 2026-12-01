/**
 * Errors reference data (`src/Errors/Reference.ts`): data regions, GitHub
 * integrations, application fields, integration authorizations. Live runs
 * are READ-ONLY (GETs only, in the test team).
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import { enabled, mock, mode, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });

const options = {
  tags: ["provider:betterstack:errors", mode === "live" ? "live" : "unit"],
  timeout: 120_000,
};
const offline = test.provider.skipIf(mode !== "offline");
const live = test.provider.skipIf(mode !== "live" || !enabled.errors);

const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

offline(
  "data regions, GitHub integrations, application fields, authorizations",
  () =>
    Effect.gen(function* () {
      mock.seed("errors", "data_region", { name: "Europe", kind: "region" });
      expect((yield* sdk(BetterStack.Errors.dataRegion("europe"))).name).toEqual("Europe");
      expect(yield* sdk(tagOf(BetterStack.Errors.dataRegion("Mars")))).toEqual("ReferenceNotFound");

      const { id } = mock.seed("errors", "errors_github_integration", {
        account_login: "Acme",
        account_type: "organization",
      });
      mock.seed("errors", "errors_github_integration", { account_login: "someone" });
      expect((yield* sdk(BetterStack.Errors.gitHubIntegrations())).length).toEqual(2);
      expect(
        (yield* sdk(BetterStack.Errors.findGitHubIntegration({ accountLogin: "acme" }))).id,
      ).toEqual(id);
      expect((yield* sdk(BetterStack.Errors.gitHubIntegration(id))).accountLogin).toEqual("Acme");
      expect(
        yield* sdk(tagOf(BetterStack.Errors.findGitHubIntegration({ accountLogin: "nobody" }))),
      ).toEqual("ReferenceNotFound");
      expect(yield* sdk(tagOf(BetterStack.Errors.gitHubIntegration("999999")))).toEqual(
        "ReferenceNotFound",
      );

      mock.seed("errors", "application", { name: "app" }, { id: "77" });
      mock.seed(
        "errors",
        "application_field",
        { path: "error.message", type: "String" },
        { scope: { application_id: "77" } },
      );
      expect((yield* sdk(BetterStack.Errors.applicationFields("77"))).map((f) => f.path)).toEqual([
        "error.message",
      ]);

      const auth = mock.seed("errors", "errors_integration_authorization", {
        integration_type: "linear",
        status: "completed",
      });
      expect((yield* sdk(BetterStack.Errors.integrationAuthorization(auth.id))).status).toEqual(
        "completed",
      );
      expect(yield* sdk(tagOf(BetterStack.Errors.integrationAuthorization("999999")))).toEqual(
        "ReferenceNotFound",
      );
    }),
  options,
);

live(
  "live, read-only: data regions, GitHub integrations, an authorization miss",
  () =>
    Effect.gen(function* () {
      const regions = yield* sdk(BetterStack.Errors.dataRegions());
      expect(regions.length).toBeGreaterThan(0);
      expect((yield* sdk(BetterStack.Errors.dataRegion(regions[0]!.name!))).id).toEqual(
        regions[0]!.id,
      );
      const github = yield* sdk(BetterStack.Errors.gitHubIntegrations());
      expect(Array.isArray(github)).toEqual(true);
      expect(yield* sdk(tagOf(BetterStack.Errors.integrationAuthorization("0")))).toEqual(
        "ReferenceNotFound",
      );
      console.log(
        "REFERENCE-FACTS errors",
        JSON.stringify({
          regions: regions.map((r) => `${r.name}:${r.kind}`),
          github: github.length,
        }),
      );
    }),
  options,
);
