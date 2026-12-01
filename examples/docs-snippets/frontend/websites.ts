// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region astro
    const site = yield* BetterStack.Cloud.Website.Astro("Web", {
      rootDir: "./app",
    });
    // #endregion astro
    // #region astro-static
    yield* BetterStack.Cloud.Website.Astro("Docs", {
      rootDir: "./docs",
      astro: { output: "static" },
    });
    // #endregion astro-static
    // #region nextjs
    yield* BetterStack.Cloud.Website.Nextjs("Next", { rootDir: "./next-app" });
    // #endregion nextjs
    // #region vite
    yield* BetterStack.Cloud.Website.Vite("Spa", { rootDir: "./spa" });
    // #endregion vite
    // #region static-site
    yield* BetterStack.Cloud.Website.StaticSite("Blog", {
      command: "hugo --minify",
      outdir: "public",
    });
    // #endregion static-site
    // #region spa
    yield* BetterStack.Cloud.Website.StaticSite("App", {
      command: "npm run build",
      outdir: "dist",
      spa: true,
    });
    // #endregion spa

    // #region shared-server
    const wall = yield* BetterStack.Cloud.Firewall("Wall", {
      rules: [
        { direction: "inbound", protocol: "tcp", portFrom: 22, ipAddresses: ["0.0.0.0/0", "::/0"] },
        { direction: "outbound", protocol: "any", portFrom: 0, ipAddresses: ["0.0.0.0/0", "::/0"] },
      ],
    });
    const box = yield* BetterStack.Cloud.Server("Box", {
      serverType: "AM1",
      image: "ubuntu-26-04",
      firewallIds: [wall.id],
    });
    const shop = yield* BetterStack.Cloud.Website.SvelteKit("Shop", {
      rootDir: "./shop",
      server: box,
      firewall: wall,
    });
    // #endregion shared-server

    // #region env
    yield* BetterStack.Cloud.Website.Vite("Dashboard", {
      rootDir: "./dashboard",
      env: { VITE_API_URL: "https://api.example.com" },
    });
    // #endregion env

    return { url: site.url, shop: shop.url };
  }),
);
