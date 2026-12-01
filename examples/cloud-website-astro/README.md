# cloud-website-astro

An [Astro](https://astro.build) site rendered on demand on Better Stack Cloud
with `BetterStack.Cloud.Website.Astro` — no adapter in `astro.config.mjs`. The
`examples/hetzner-website-astro` of this provider.

The Astro build runs through `@alchemy.run/frontend-frameworks/astro` with the
`astro/node` deploy target; its Node server (which also serves `public/` and
answers `/health`) runs as one `Cloud.Service` on port 3000.

- The home page is server-rendered per request and reads `GREETING` from `process.env`.
- `public/style.css` is served by the same Node server.
- An uptime monitor watches the site's `/health`.

```ts
const site = yield* BetterStack.Cloud.Website.Astro("Site", {
  rootDir: new URL(".", import.meta.url).pathname,
  memo: { include: ["src/**", "public/**", "package.json", "astro.config.mjs"] },
  env: { GREETING: "Hello from Astro on Better Stack Cloud!" },
});
```

## Deploy

From the repository root (the example imports the provider from `../../src`;
the integration package `@alchemy.run/frontend-frameworks` comes from the root
`devDependencies`, Astro from this directory):

```sh
bun install
bun install --cwd examples/cloud-website-astro
BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
  bunx alchemy deploy examples/cloud-website-astro/alchemy.run.ts
```

**This creates a billable server** (an `AM1`, monthly term) because no
`server` is given. In your own project, depend on `betterstack-alchemy`,
`alchemy`, `effect`, `@effect/platform-node` and `@alchemy.run/frontend-frameworks`.

Unchanged sources skip the build entirely on later deploys (the inputs named in
`memo.include` are content-hashed); a changed page or asset rebuilds,
re-copies and restarts the unit.

## Dev

```sh
bunx alchemy dev examples/cloud-website-astro/alchemy.run.ts
```

`alchemy dev` runs Astro's own dev server (HMR included); no server is created.

## Destroy

```sh
bunx alchemy destroy examples/cloud-website-astro/alchemy.run.ts
```
