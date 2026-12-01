/**
 * An Astro SSR site on Better Stack Cloud (the `examples/hetzner-website-astro`
 * of this provider): the Astro Node server on one AM1 server, plus an uptime
 * monitor on its `/health`.
 *
 *   bun install --cwd examples/cloud-website-astro
 *   BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
 *     bunx alchemy deploy examples/cloud-website-astro/alchemy.run.ts
 */
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import { Site } from "./site.ts";

export default Alchemy.Stack(
  "BetterStackCloudWebsiteAstro",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const site = yield* Site;

    yield* BetterStack.Incidents.Monitor("SiteUp", {
      url: Output.interpolate`${site.url}/health`,
      monitorType: "status",
      checkFrequency: 60,
    });

    return { url: site.url };
  }),
);
