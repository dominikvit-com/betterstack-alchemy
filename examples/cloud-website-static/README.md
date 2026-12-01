# cloud-website-static

A static site on Better Stack Cloud with `BetterStack.Cloud.Website.StaticSite`:
the `examples/hetzner-website-*` of this provider. `dist/` is served by a
small generated Node server (`/health`, content types, `cache-control:
no-cache`, a real 404 page) running as one `Cloud.Service` on port 3000, plus
an uptime monitor on the site's `/health`. `build.mjs` copies `site/` to
`dist/`, standing in for a real build (`hugo --minify`, `npm run build`, …).

```ts
const site = yield* BetterStack.Cloud.Website.StaticSite("Site", {
  command: "node build.mjs", // or "hugo --minify", "npm run build", …
  outdir: "dist",
  cwd: new URL(".", import.meta.url).pathname,
  errorPage: "404.html",
});
```

| File | What it is |
| --- | --- |
| `site/` | the site's sources |
| `build.mjs` | the build: `site/` → `dist/` |
| `site.ts` | the `StaticSite` declaration (also deployed and run by `test/Cloud/Website/Website.local.test.ts`) |
| `alchemy.run.ts` | the stack: the site plus an `Incidents.Monitor` on its `/health` |

## Deploy

From the repository root (the example imports the provider from `../../src`):

```sh
bun install
BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
  bunx alchemy deploy examples/cloud-website-static/alchemy.run.ts
```

**This creates a billable server**: no `server` is given, so the composite
creates an `AM1` (the smallest type, monthly term). Pass `server` to put the
site on one you already have. The token must reach the Cloud and Uptime APIs
(a global API token) because of the monitor; drop the monitor to deploy with
a Cloud-only team token.

The deploy runs the build, writes `serve-node.mjs` next to `dist/` (both
gitignored) and copies them to `/opt/<unit>/` over SSH. `outdir` is build
output: `alchemy destroy` deletes it (as `Command.Build` does everywhere), so
never point it at your sources. Unchanged files are a no-op on redeploy; any
changed file re-copies and restarts the unit.

## Custom domain

Better Stack has no DNS product, so the `A` record goes to another provider's
DNS through its adapter (with that provider's `providers()` in the stack):

```ts
domain: { name: "www.example.com", dns: Cloudflare.DNS.Adapter() },
```

The site then answers on `http://www.example.com:3000`. For HTTPS on 443, put a
`Cloud.LoadBalancer` with a managed `Cloud.Certificate` in front (billable).

## Destroy

```sh
bunx alchemy destroy examples/cloud-website-static/alchemy.run.ts
```
