// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const server = yield* BetterStack.Cloud.Server("box", {
      serverType: "AM1",
      image: "ubuntu-26-04",
    });
    const other = yield* BetterStack.Cloud.Server("other", {
      serverType: "AM1",
      image: "ubuntu-26-04",
    });
    // #region automount
    const volume = yield* BetterStack.Cloud.Volume("data", {
      serverId: server.id,
      sizeGb: 10,
      format: "ext4",
      autoMount: true,
    });
    // #endregion automount
    // #region grow
    yield* BetterStack.Cloud.Volume("data", {
      serverId: other.id,
      sizeGb: 20,
      format: "ext4",
      autoMount: true,
    });
    // #endregion grow
    // #region detach
    yield* BetterStack.Cloud.Volume("data", {
      serverId: null,
      sizeGb: 20,
      format: "ext4",
      autoMount: true,
    });
    // #endregion detach
    return { device: volume.devicePath };
  }),
);
