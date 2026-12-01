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
src/og/                  social cards (Open Graph images): card.ts draws them, mark.ts is the logo
src/pages/og/            the endpoint that writes one card per page to dist/og/<slug>.png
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

## Social cards

Every docs page gets a 1200×630 PNG at `/og/<slug>.png` (the home page `/og/index.png`),
drawn at build time by `src/pages/og/[...slug].png.ts` with satori (layout → SVG) and sharp
(SVG → PNG), from the page's title, description and section. No network and no runtime
function: they are static files in `dist/og/`. Fonts are static-weight WOFF files from
`@fontsource/inter` and `@fontsource/geist` (satori cannot read WOFF2 or variable fonts).

`src/routeData.ts` adds `og:image` (+ width, height, type, alt) and `twitter:image` (+ alt) to
each page. They need an absolute URL, so they are written only when `site` is set (`SITE_URL`, or
`VERCEL_PROJECT_PRODUCTION_URL` on Vercel, so preview deployments point at the production
images). A local `npm run build` writes the images but no image tags, just as Starlight writes no
canonical link then; build with `VERCEL_PROJECT_PRODUCTION_URL=betterstack-alchemy.dominikvit.dev`
to see the deployed head.

- **Change the card**: edit `src/og/card.ts` (colours, sizes, layout; the header comment explains
  the fitting), build, and open a few PNGs in `dist/og/` (a long reference title such as
  `reference/incidents/outgoingpagerdutyintegration.png`, a long description such as
  `what-is-better-stack.png`). `OG_DEBUG=1 npm run build` draws every layout box.
- **Swap the logo**: replace the SVG in `src/og/mark.ts`. Nothing else draws the mark on cards.
- **Big line**: the page title, except the home page (`cardTitle` in `src/og/paths.ts`).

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
