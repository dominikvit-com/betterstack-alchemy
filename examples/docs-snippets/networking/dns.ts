// file: alchemy.run.ts
import type { DnsConfig } from "alchemy/DNS/Adapter"; // docs:hide
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

// Stand-in for `@alchemy.run/cloudflare`, which this repo doesn't depend on. // docs:hide
const Cloudflare = { DNS: { Adapter: (): DnsConfig => ({ type: "Cloudflare.DNS" }) } }; // docs:hide

export const Site = Effect.gen(function* () {
  // #region domain
  const site = yield* BetterStack.Cloud.Website.StaticSite("Blog", {
    command: "hugo --minify",
    outdir: "public",
    domain: { name: "blog.example.com", dns: Cloudflare.DNS.Adapter() },
  });
  // #endregion domain
  return site;
});
