// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import Api from "./src/api.ts";
import { Box, Data } from "./src/server.ts";
import Worker from "./src/worker.ts";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const server = yield* Box;
    const volume = yield* Data;
    const api = yield* Api;
    const worker = yield* Worker;

    const uptime = yield* BetterStack.Incidents.Monitor("ApiUp", {
      url: Output.interpolate`${api.url}/health`,
      monitorType: "status",
      checkFrequency: 60,
    });

    const page = yield* BetterStack.Incidents.StatusPage("Status", {
      companyName: "My App",
      timezone: "UTC",
    });
    const section = yield* BetterStack.Incidents.StatusPageSection("Core", {
      statusPageId: page.id,
      name: "Core services",
    });
    yield* BetterStack.Incidents.StatusPageResource("ApiItem", {
      statusPageId: page.id,
      statusPageSectionId: section.id,
      resourceType: "Monitor",
      resourceId: uptime.id,
      publicName: "API",
    });

    return {
      ipv4: server.ipv4,
      url: api.url,
      volumeId: volume.id,
      monitorId: uptime.id,
      statusPage: page.publicUrl,
      workerUnit: worker.unitName,
    };
  }),
);
