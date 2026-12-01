// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const errors = yield* BetterStack.Errors.Application("api-errors", {
      platform: "bun_errors",
    });

    // #region release
    yield* BetterStack.Errors.Release("v1", {
      applicationId: errors.id,
      version: "v1.2.3",
      environment: ["production"],
    });
    // #endregion release

    // #region slack
    yield* BetterStack.Errors.SlackIntegration("slack", {
      integrationId: "12345",
      applications: [{ applicationId: errors.id, environments: ["production"] }],
      postUpdates: "thread_based",
      occurrenceThresholdCount: 50,
      occurrenceThresholdInterval: "hour",
    });
    // #endregion slack

    return { applicationId: errors.id };
  }),
);
