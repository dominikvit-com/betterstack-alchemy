// Adapted from @alchemy.run/hetzner@2.0.0-beta.87 (Apache-2.0), src/Website/Nextjs.ts; modified.
import * as Namespace from "alchemy/Namespace";
import { makeFrameworkSite, type FrameworkSiteProps } from "./FrameworkSite.ts";

/**
 * The framework-integration module that drives `next build` plus a Node
 * `next({ dev: false })` serve entry. This module IS the Node pipeline
 * (not OpenNext).
 */
export const NEXTJS_NODE_FRAMEWORK_SPECIFIER = "@alchemy.run/frontend-frameworks/nextjs/node";

export interface NextjsProps extends FrameworkSiteProps {}

/**
 * Deploy a Next.js application to a Better Stack Cloud server: `next build`
 * then a long-running `next({ dev: false })` systemd unit on port 3000.
 * Does **not** use OpenNext (those wrappers are Lambda/workerd).
 *
 * The `.next` output (and `public/` when present) is packed into the
 * unit archive. `next`, `react`, and `react-dom` are installed on the
 * unit with `npm install` rather than bundled.
 *
 * During `alchemy dev` the site is `next dev` and no cloud resources
 * are declared; `Alchemy.remote()` opts back into the live Service.
 *
 *
 * ### Creating Next.js Sites
 * **Example:** Basic Next.js App
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.Nextjs("Web", {
 *   rootDir: "./app",
 * });
 * ```
 *
 * **Example:** Custom Domain
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.Nextjs("Web", {
 *   rootDir: "./app",
 *   // Better Stack has no DNS: the A record goes to Cloudflare.
 *   domain: { name: "app.example.com", dns: Cloudflare.DNS.Adapter() },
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
 * @see https://nextjs.org/docs
 * @see https://betterstack.com/docs/cloud/servers/
 *
 * @resource
 * @product Website
 */
export const Nextjs = (id: string, props: NextjsProps = {}) =>
  makeFrameworkSite(id, props, {
    name: "Nextjs",
    framework: NEXTJS_NODE_FRAMEWORK_SPECIFIER,
    target: NEXTJS_NODE_FRAMEWORK_SPECIFIER,
    skipClientAssets: true,
    install: ["next", "react", "react-dom"],
  }).pipe(Namespace.push(id));
