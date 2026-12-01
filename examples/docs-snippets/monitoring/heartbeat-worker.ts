import { ServerHost } from "alchemy/Runtime/Process";
// file: src/worker.ts
import * as BetterStack from "betterstack-alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import { Box, WorkerAlive } from "./shared.ts";

export default class Worker extends BetterStack.Cloud.Service<Worker>()(
  "Worker",
  Effect.gen(function* () {
    const heartbeat = yield* WorkerAlive;
    return { server: Box, main: import.meta.url, env: { HEARTBEAT_URL: heartbeat.url } };
  }),
  Effect.gen(function* () {
    const host = yield* ServerHost;
    yield* host.run(
      Effect.gen(function* () {
        const url = yield* Config.Redacted("HEARTBEAT_URL");
        yield* Effect.tryPromise(() => fetch(Redacted.value(url))).pipe(
          Effect.ignore,
          Effect.repeat(Schedule.spaced("1 minute")),
        );
      }).pipe(Effect.orDie),
    );
  }),
) {}
