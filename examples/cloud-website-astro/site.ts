import * as BetterStack from "../../src/index.ts";

/**
 * The site: this directory's Astro project, built through
 * `@alchemy.run/frontend-frameworks/astro` with the `astro/node` target and
 * run as one `Cloud.Service` on port 3000. No `server` is given, so this
 * creates one `AM1` server (billable).
 */
export const Site = BetterStack.Cloud.Website.Astro("Site", {
  rootDir: new URL(".", import.meta.url).pathname,
  // Only hash what affects the build, so unchanged sources skip the build and the deploy.
  memo: { include: ["src/**", "public/**", "package.json", "astro.config.mjs"] },
  env: { GREETING: "Hello from Astro on Better Stack Cloud!" },
  tags: { example: "cloud-website-astro" },
});
