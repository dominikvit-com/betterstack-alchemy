// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region otlp
    const token = yield* Config.Redacted("OTLP_TOKEN").pipe(Effect.orDie);
    const metrics = yield* BetterStack.Cloud.Otlp("metrics", {
      endpoint: "https://otlp.example.com", // metrics go to <endpoint>/v1/metrics
      resourceTypes: ["server"],
      headers: { Authorization: Redacted.make(`Bearer ${Redacted.value(token)}`) },
    });
    // #endregion otlp

    // #region webhook
    const hook = yield* BetterStack.Cloud.Webhook("events", {
      url: "https://example.com/hooks/betterstack",
      webhookTypes: ["server", "volume", "firewall"],
    });
    // Give the receiver hook.secret (Redacted) to verify each delivery's signature.
    // #endregion webhook

    return { export: metrics.id, secret: hook.secret };
  }),
);
