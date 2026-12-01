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
alchemy.run.ts           the Cloudflare deploy stack
```

## Develop

```sh
npm ci                       # in website/
npm run dev                  # http://localhost:4321
npm run build                # static site in dist/
```

From the repository root: `bun run docs:gen` regenerates the reference, `bun run docs:check`
runs every freshness check and the build (see "Docs" in `../AGENTS.md`).

## Deploy to Cloudflare (owner only)

The stack deploys the built site as a static-assets Worker with
`@alchemy.run/cloudflare`'s `Website.StaticSite`, and keeps its state in Cloudflare
(`Cloudflare.state()`), so a laptop and CI share it.

1. Connect Cloudflare to an Alchemy profile once (interactive; it asks for an API token or an
   OAuth login and the account):

   ```sh
   npx alchemy profile edit --add Cloudflare
   ```

2. Deploy. `dev` is the default stage (a workers.dev preview); `prod` is the site:

   ```sh
   npx alchemy deploy                 # stage dev
   npx alchemy deploy --stage prod    # production
   ```

   With bun: `bun alchemy deploy --stage prod`.

3. Optional custom domain: set `DOCS_DOMAIN` when deploying prod. The domain's zone must be in
   the same Cloudflare account; Alchemy creates the Worker's custom domain and DNS record.

   ```sh
   DOCS_DOMAIN=docs.example.com npx alchemy deploy --stage prod
   ```

4. Tear a stage down:

   ```sh
   npx alchemy destroy --stage dev
   ```

### From CI

`.github/workflows/deploy-docs.yml` deploys `prod` on every push to `main`. Before it can run,
set these repository secrets: `CLOUDFLARE_API_TOKEN` (a token that can edit Workers, and DNS if
you use a domain) and `CLOUDFLARE_ACCOUNT_ID`; optionally the repository variable `DOCS_DOMAIN`.
These are the names `@alchemy.run/cloudflare` reads when `CI=true` (a global key also works:
`CLOUDFLARE_API_KEY` + `CLOUDFLARE_EMAIL` instead of the token). The job runs
`alchemy deploy --stage prod --yes`: without `--yes` a non-interactive deploy applies nothing, and
the first run needs it to create the Cloudflare state store.
