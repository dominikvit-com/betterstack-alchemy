# betterstack-alchemy docs site

Astro + Starlight. Layout after Alchemy's docs (alchemy.run), colours after Better Stack's.
Unofficial: not affiliated with or endorsed by Better Stack or Alchemy.

```
src/content/docs/        hand-written hub pages (.mdx)
src/content/docs/reference/   GENERATED API reference — never edit, run `bun run docs:gen` at the root
src/generated/           GENERATED sidebar, status table data, symbol manifest
../examples/docs-snippets/   every TypeScript snippet the hub shows, type-checked against ../src
src/components/          Snippet, PackageManagers, HubMap, StatusTable, diagrams/Tree, header/footer overrides
src/styles/theme.css     the palette, with the source of every hex value
vercel.json              build settings for the Vercel deploy
```

## Develop

```sh
npm ci                       # in website/
npm run dev                  # http://localhost:4321
npm run build                # static site in dist/
```

From the repository root: `bun run docs:gen` regenerates the reference, `bun run docs:check`
runs every freshness check and the build (see "Docs" in `../AGENTS.md`).

## Deploy to Vercel (owner only)

Live at <https://betterstack-alchemy.dominikvit.dev>.

The site is a static Astro build, deployed by Vercel's Git integration: no secrets in this
repository and no deploy workflow. `vercel.json` holds the build settings.

1. On [vercel.com/new](https://vercel.com/new), import this repository.
2. Set **Root Directory** to `website`. Leave everything else as detected (framework Astro,
   install `npm ci`, build `npm run build`, output `dist`, all from `vercel.json`). Keep
   "Include files outside the root directory in the Build Step" on, which is the default: the
   pages read `../examples/docs-snippets`.
3. Deploy. From then on every push to `main` deploys production and every pull request gets a
   preview URL.

The custom domain is set in the project's **Domains** settings and is a `CNAME` to Vercel in the
domain's DNS (DNS only, not proxied). Canonical links and the sitemap use the project's
production domain (`VERCEL_PROJECT_PRODUCTION_URL`, which Vercel sets at build time: the custom
domain when there is one). To force a different canonical origin, set the `SITE_URL` environment
variable on the project.
