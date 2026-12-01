// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region rotate
    const db = yield* BetterStack.Cloud.Postgres("db", {
      type: "PG1",
      database: "app",
      // Change the value to rotate the admin password once; the next deploy
      // reads the new password and URIs into the attributes.
      rotateCredentials: "2026-12",
    });
    // #endregion rotate
    return { url: db.connectionUri };
  }),
);
