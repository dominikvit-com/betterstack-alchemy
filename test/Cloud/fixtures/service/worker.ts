/**
 * Background Service fixture: no port, no `fetch`; a `ServerHost.run` loop
 * that writes `tick <n>` to `Config.String("MARKER_FILE")` every 200 ms and
 * logs it (the journal on a server).
 */
import { ServerHost } from "alchemy/Runtime/Process";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schedule from "effect/Schedule";
import * as BetterStack from "../../../../src/index.ts";
import { Box } from "./shared.ts";

export default class Worker extends BetterStack.Cloud.Service<Worker>()(
  "Worker",
  { server: Box, main: import.meta.url, env: { MARKER_FILE: "/tmp/alchemy-worker-marker" } },
  Effect.gen(function* () {
    const host = yield* ServerHost;
    yield* host.run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* Config.String("MARKER_FILE");
        let n = 0;
        yield* Effect.gen(function* () {
          n += 1;
          yield* fs.writeFileString(file, `tick ${n}`);
          yield* Effect.log(`worker tick ${n}`);
        }).pipe(Effect.repeat(Schedule.spaced("200 millis")));
      }).pipe(Effect.orDie),
    );
  }),
) {}
