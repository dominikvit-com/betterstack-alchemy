// file: src/inspect.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

/** Runs on the deploying machine, against a server the stack created. */
export const inspect = (server: BetterStack.Cloud.Server) =>
  Effect.gen(function* () {
    // #region ssh
    const ssh = yield* BetterStack.Cloud.Ssh(server);
    const { stdout } = yield* ssh.exec("uname -a");
    yield* ssh.scp("./assets.tar.gz", "/opt/app/assets.tar.gz");
    // #endregion ssh
    return stdout;
  }).pipe(Effect.scoped, Effect.provide(BetterStack.Cloud.SshLive));
