/**
 * A Better Stack Cloud app (the `examples/hetzner-app` of this provider):
 *
 * - `Box` — one AM1 server behind the `Wall` firewall (`src/shared.ts`)
 * - `Data` — a volume both Services mount via `Cloud.MountVolume`
 * - `Api` — HTTP Service on port 3000 (`src/api.ts`)
 * - `Worker` — background Service that writes to the volume and pings a heartbeat (`src/worker.ts`)
 * - `Ping` — an async (no-Effect) Service on port 3001 (`src/ping.ts`)
 * - `Logs`, `Errors`, `WorkerAlive` and an uptime monitor on the Api: the
 *   Better Stack side that watches the Services
 *
 *   BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
 *     bunx alchemy deploy examples/cloud-service/alchemy.run.ts
 */
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import Api from "./src/api.ts";
import { Ping } from "./src/ping-service.ts";
import { Box, Data, Errors, Logs, WallRules, WorkerAlive } from "./src/shared.ts";
import Worker from "./src/worker.ts";

export default Alchemy.Stack(
  "BetterStackCloudService",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    yield* WallRules;
    const server = yield* Box;
    const volume = yield* Data;
    const logs = yield* Logs;
    const errors = yield* Errors;
    const heartbeat = yield* WorkerAlive;
    const worker = yield* Worker;
    const api = yield* Api;
    const ping = yield* Ping;

    // Page someone when the Api's /health stops answering.
    const uptime = yield* BetterStack.Incidents.Monitor("ApiUp", {
      url: Output.interpolate`${api.url}/health`,
      monitorType: "status",
      checkFrequency: 60,
    });

    return {
      serverId: server.id,
      ssh: Output.interpolate`ssh root@${server.sshHost}`,
      volumeId: volume.id,
      apiUrl: api.url,
      pingUrl: ping.url,
      workerUnit: worker.unitName,
      workerLogs: Output.interpolate`journalctl -u ${worker.unitName} -f`,
      logsSourceId: logs.id,
      errorsApplicationId: errors.id,
      heartbeatId: heartbeat.id,
      monitorId: uptime.id,
    };
  }),
);
