// Adapted from @alchemy.run/hetzner@2.0.0-beta.87 (Apache-2.0), src/Website/Foldkit.ts; modified.
import * as Namespace from "alchemy/Namespace";
import { makeFrameworkSite, type FrameworkSiteProps } from "./FrameworkSite.ts";
import type { ViteProps } from "./Vite.ts";

/** The framework-integration package that drives the Foldkit build. */
export const FOLDKIT_FRAMEWORK_SPECIFIER = "@alchemy.run/frontend-frameworks/foldkit";

/** The Node deploy target for the Foldkit build. */
export const FOLDKIT_NODE_TARGET_SPECIFIER = "@alchemy.run/frontend-frameworks/foldkit/node";

/** Configuration for a Foldkit website. */
export interface FoldkitProps extends FrameworkSiteProps {
  /** Serializable overrides merged over vite.config.*. */
  vite?: ViteProps["vite"];
}

/**
 * Deploy a [Foldkit](https://foldkit.dev) application to Better Stack Cloud.
 * Browser-only apps use SPA routing. With `ssr.build` enabled in the
 * Foldkit Vite plugin, prerendered pages and assets are served first,
 * followed by Foldkit's generated request handler for SSR and hybrid routes.
 *
 * The build uses `@alchemy.run/frontend-frameworks/foldkit` and the
 * project's Vite configuration. No application adapter is required.
 * Native Foldkit development and live reload run without cloud resources;
 * `Alchemy.remote()` opts into a live deployment during development.
 *
 * ### Creating a Website
 * **Example:** SPA, SSR, or prerendered Foldkit application
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.Foldkit("Web", {
 *   rootDir: "./app",
 * });
 * ```
 *
 * ### Server Configuration
 * **Example:** Runtime environment for server-rendered pages
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.Foldkit("Web", {
 *   rootDir: "./app",
 *   env: { API_BASE: "https://api.example.com" },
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
 * @see https://foldkit.dev/
 * @see https://betterstack.com/docs/cloud/servers/
 *
 * @resource
 * @product Website
 */
export const Foldkit = (id: string, props: FoldkitProps = {}) =>
  makeFrameworkSite(id, props, {
    name: "Foldkit",
    framework: FOLDKIT_FRAMEWORK_SPECIFIER,
    target: FOLDKIT_NODE_TARGET_SPECIFIER,
    options: {
      vite: props.vite,
      notFoundHandling:
        props.assets?.notFoundHandling === "single-page-application"
          ? "spa"
          : props.assets?.notFoundHandling,
      htmlHandling: props.assets?.htmlHandling,
    },
  }).pipe(Namespace.push(id));
