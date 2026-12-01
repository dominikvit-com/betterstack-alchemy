// Adapted from @alchemy.run/hetzner@2.0.0-beta.87 (Apache-2.0), src/Website/Vinext.ts; modified.
import * as Namespace from "alchemy/Namespace";
import { makeFrameworkSite, type FrameworkSiteProps } from "./FrameworkSite.ts";

/**
 * The framework-integration module that drives vinext's Vite build plus
 * vinext's Node `startProdServer` serve entry.
 */
export const VINEXT_NODE_FRAMEWORK_SPECIFIER = "@alchemy.run/frontend-frameworks/vinext/node";

export interface VinextProps extends FrameworkSiteProps {}

/**
 * Deploy a [vinext](https://vinext.dev) application to a Better Stack Cloud
 * server: vinext's Vite build then a long-running `startProdServer` systemd
 * unit on port 3000. Does **not** use the Cloudflare Worker entry
 * (`vinext/server/fetch-handler`).
 *
 * The `dist/` output is packed into the unit archive. `vinext`,
 * `react`, `react-dom`, and `react-server-dom-webpack` are installed on
 * the unit with `npm install` rather than bundled.
 *
 * During `alchemy dev` the site is `vinext dev` and no cloud resources
 * are declared; `Alchemy.remote()` opts back into the live Service.
 *
 * ### Creating vinext Sites
 * **Example:** Basic vinext App
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.Vinext("Web", {
 *   rootDir: "./app",
 * });
 * ```
 *
 * **Example:** Custom Domain
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.Vinext("Web", {
 *   rootDir: "./app",
 *   // Better Stack has no DNS: the A record goes to Cloudflare.
 *   domain: { name: "app.example.com", dns: Cloudflare.DNS.Adapter() },
 * });
 * ```
 *
 * **Example:** Redis data cache
 * ISR / `"use cache"` default to in-process memory. Set `env.REDIS_URL` on
 * this resource for a durable Redis store; the adapter is injected automatically.
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.Vinext("Web", {
 *   env: {
 *     REDIS_URL: "redis://cache.internal:6379",
 *   },
 * });
 * ```
 *
 * ### Hosting on Better Stack Cloud
 * The site runs as one `Cloud.Service` (a systemd unit, port 3000, gated on
 * the serve entry's `GET /health`) on a `Cloud.Server`. Without `server`,
 * the composite **creates a billable server**: `AM1` (the smallest type) on
 * `ubuntu-26-04`, term `monthly`. Pass `server` to use one you already have
 * (one website per server), and `firewall` when that server has a
 * `Cloud.Firewall` (port 3000 is opened on it). `domain` publishes an `A`
 * record through another provider's DNS adapter (Better Stack has no DNS);
 * the site speaks plain HTTP on 3000, and HTTPS is a `Cloud.LoadBalancer` +
 * managed `Cloud.Certificate` in front (see `StaticSite`). No CDN: the
 * object cache only fronts S3-compatible buckets for SigV4 clients, so the
 * unit serves its own assets. See {@link FrameworkSiteProps}.
 *
 * @see https://github.com/cloudflare/vinext
 * @see https://betterstack.com/docs/cloud/servers/
 *
 * @resource
 * @product Website
 */
export const Vinext = (id: string, props: VinextProps = {}) =>
  makeFrameworkSite(id, props, {
    name: "Vinext",
    framework: VINEXT_NODE_FRAMEWORK_SPECIFIER,
    target: VINEXT_NODE_FRAMEWORK_SPECIFIER,
    install: ["vinext", "react", "react-dom", "react-server-dom-webpack"],
  }).pipe(Namespace.push(id));
