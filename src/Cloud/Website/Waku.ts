// Adapted from @alchemy.run/hetzner@2.0.0-beta.87 (Apache-2.0), src/Website/Waku.ts; modified.
import * as Namespace from "alchemy/Namespace";
import { makeFrameworkSite, type FrameworkSiteProps } from "./FrameworkSite.ts";

/** The framework-integration package that drives the Waku build. */
export const WAKU_FRAMEWORK_SPECIFIER = "@alchemy.run/frontend-frameworks/waku";

/** The Node container deploy target for the Waku build. */
export const WAKU_NODE_TARGET_SPECIFIER = "@alchemy.run/frontend-frameworks/waku/node";

const wakuOptions = (props: WakuProps) =>
  props.waku !== undefined ? { waku: props.waku } : undefined;

export interface WakuProps extends FrameworkSiteProps {
  /**
   * Serializable Waku config merged OVER the project's own
   * `waku.config.*`.
   */
  waku?: {
    srcDir?: string;
    distDir?: string;
    basePath?: string;
  };
}

/**
 * Deploy a [Waku](https://waku.gg) application to a Better Stack Cloud server:
 * the RSC server as a systemd unit on port 3000, static assets (SSG
 * pages included) baked into the unit. Prerendered pages are served
 * extensionless (`/about` not `/about/`).
 *
 *
 * ### Creating Waku Sites
 * **Example:** Basic Waku App
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.Waku("Web", {
 *   rootDir: "./app",
 * });
 * ```
 *
 * **Example:** Custom Domain
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.Waku("Web", {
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
 * @see https://waku.gg/
 * @see https://betterstack.com/docs/cloud/servers/
 *
 * @resource
 * @product Website
 */
export const Waku = (id: string, props: WakuProps = {}) =>
  makeFrameworkSite(id, props, {
    name: "Waku",
    framework: WAKU_FRAMEWORK_SPECIFIER,
    target: WAKU_NODE_TARGET_SPECIFIER,
    options: wakuOptions(props),
    htmlHandling: "drop-trailing-slash",
  }).pipe(Namespace.push(id));
