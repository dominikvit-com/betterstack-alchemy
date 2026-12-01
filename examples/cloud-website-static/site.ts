import * as BetterStack from "../../src/index.ts";

/**
 * The site: `node build.mjs` copies `site/` to `dist/` (any build command
 * works: `hugo --minify`, `npm run build`, …), and `dist/` is served by the
 * generated Node server as one `Cloud.Service` on port 3000. No `server` is
 * given, so this creates one `AM1` server (billable).
 */
export const Site = BetterStack.Cloud.Website.StaticSite("Site", {
  command: "node build.mjs",
  outdir: "dist",
  cwd: new URL(".", import.meta.url).pathname,
  errorPage: "404.html",
  tags: { example: "cloud-website-static" },
});
