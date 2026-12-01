/**
 * Background Service: no port. Writes a marker file to the shared volume,
 * then pings the Better Stack heartbeat every minute. When the loop stops,
 * systemd restarts the unit; when the box stops, the heartbeat goes silent
 * and Better Stack raises an incident.
 */
import { ServerHost } from "alchemy/Runtime/Process";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as BetterStack from "../../../src/index.ts";
import { Box, Data, MARKER_FILE, VOLUME_PATH, WorkerAlive } from "./shared.ts";

export default class Worker extends BetterStack.Cloud.Service<Worker>()(
  "Worker",
  Effect.gen(function* () {
    const heartbeat = yield* WorkerAlive;
    return {
      server: Box,
      main: import.meta.url,
      env: { HEARTBEAT_URL: heartbeat.url },
    };
  }),
  Effect.gen(function* () {
    const volume = yield* Data;
    const mount = yield* BetterStack.Cloud.MountVolume(volume, { path: VOLUME_PATH });
    const host = yield* ServerHost;

    yield* host.run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(mount.path, { recursive: true });
        yield* fs.writeFileString(MARKER_FILE, "hello-from-worker");
        const heartbeat = yield* Config.Redacted("HEARTBEAT_URL");
        yield* Effect.gen(function* () {
          yield* Effect.log("worker alive");
          yield* Effect.tryPromise(() => fetch(Redacted.value(heartbeat))).pipe(Effect.ignore);
        }).pipe(Effect.repeat(Schedule.spaced("1 minute")));
      }).pipe(Effect.orDie),
    );
  }).pipe(Effect.provide(BetterStack.Cloud.MountVolumeLive)),
) {}
