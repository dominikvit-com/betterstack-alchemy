/**
 * A static site on Better Stack Cloud (the `examples/hetzner-website-*` of
 * this provider): `public/` served from one AM1 server, plus an uptime
 * monitor on its `/health`.
 *
 *   BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
 *     bunx alchemy deploy examples/cloud-website-static/alchemy.run.ts
 */
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import { Site } from "./site.ts";

export default Alchemy.Stack(
  "BetterStackCloudWebsiteStatic",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const site = yield* Site;

    // Page someone when the site stops answering.
    yield* BetterStack.Incidents.Monitor("SiteUp", {
      url: Output.interpolate`${site.url}/health`,
      monitorType: "status",
      checkFrequency: 60,
    });

    return {
      url: site.url,
      ssh: Output.interpolate`ssh root@${site.server!.sshHost}`,
    };
  }),
);
