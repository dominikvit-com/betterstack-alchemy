// file: src/volume.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import { Box } from "./server.ts";

// #region volume
export const Data = BetterStack.Cloud.Volume(
  "Data",
  Effect.gen(function* () {
    const server = yield* Box;
    return { serverId: server.id, sizeGb: 10, format: "ext4" as const };
  }),
);
// #endregion volume

// #region snapshots
export const WeeklySnapshots = BetterStack.Cloud.ScheduledVolumeSnapshot(
  "Weekly",
  Effect.gen(function* () {
    const volume = yield* Data;
    return { volumeId: volume.id, frequency: "weekly" as const };
  }),
);
// #endregion snapshots
