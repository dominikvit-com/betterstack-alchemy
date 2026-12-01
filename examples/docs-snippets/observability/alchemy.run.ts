// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import Api from "./api.ts";
import { Wall } from "./shared.ts";
import Worker from "./worker.ts";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const firewall = yield* Wall;
    for (const [id, port] of [
      ["Ssh", 22],
      ["Http", 3000],
    ] as const) {
      yield* BetterStack.Cloud.FirewallRule(id, {
        firewallId: firewall.id,
        direction: "inbound",
        protocol: "tcp",
        portFrom: port,
        ipAddresses: ["0.0.0.0/0", "::/0"],
      });
    }
    const api = yield* Api;
    const worker = yield* Worker;

    // #region monitor
    const uptime = yield* BetterStack.Incidents.Monitor("ApiUp", {
      url: Output.interpolate`${api.url}/health`,
      monitorType: "status",
      checkFrequency: 60,
    });
    // #endregion monitor

    return { apiUrl: api.url, workerUnit: worker.unitName, monitorId: uptime.id };
  }),
);
