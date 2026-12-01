// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region create
    const errors = yield* BetterStack.Errors.Application("api-errors", {
      name: "API",
      platform: "bun_errors",
    });
    // #endregion create

    // #region env
    const env = {
      SENTRY_DSN: errors.dsn,
      SENTRY_ENVIRONMENT: "production",
    };
    // #endregion env

    // #region group
    const group = yield* BetterStack.Errors.ApplicationGroup("production", {
      name: "Production apps",
      sortIndex: 1,
    });
    yield* BetterStack.Errors.Application("web-errors", {
      platform: "next_js_errors",
      applicationGroupId: group.id,
    });
    // #endregion group

    // #region retain
    yield* BetterStack.Errors.Application("billing-errors", {
      platform: "node_errors",
    }).pipe(RemovalPolicy.retain());
    // #endregion retain

    // #region lookup
    const existing = BetterStack.Errors.Application.lookup({ id: "123456" });
    // #endregion lookup

    return { applicationId: errors.id, env, existingName: existing.name };
  }),
);
