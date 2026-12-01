/**
 * Deploys the docs site to Cloudflare as a static-assets Worker, the way
 * Alchemy deploys alchemy.run (`website/alchemy.run.ts` in alchemy-run/alchemy).
 *
 *   bun alchemy deploy                  # stage "dev" (your own preview)
 *   bun alchemy deploy --stage prod     # production
 *   bun alchemy destroy --stage <stage>
 *
 * Optional custom domain, read from config (never hard-coded): set
 * `DOCS_DOMAIN=docs.example.com` for the prod deploy. The zone must be on the
 * same Cloudflare account. Without it, the site is served on workers.dev.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

const Docs = Cloudflare.Website.StaticSite(
  "Docs",
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    // The props effect may not fail (its error channel is `never`): a malformed
    // DOCS_DOMAIN is a configuration defect, so it dies with the config error.
    const domain = yield* Config.String("DOCS_DOMAIN").pipe(
      Config.withDefault(undefined),
      Effect.orDie,
    );
    const prod = stage === "prod";

    return {
      name: prod ? "betterstack-alchemy-docs" : undefined,
      command: "npm run build",
      outdir: "dist",
      env: domain ? { SITE_URL: `https://${domain}` } : undefined,
      domain: prod && domain ? { name: domain } : undefined,
      // No `memo`: pages read ../src (generated reference) and ../examples/docs-snippets,
      // so always rebuild rather than risk publishing a stale site.
      assets: { notFoundHandling: "404-page" },
    } satisfies Cloudflare.Website.StaticSiteProps<{}>;
  }),
);

export default Alchemy.Stack(
  "BetterStackAlchemyDocs",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const docs = yield* Docs;
    return { url: docs.url };
  }),
);
