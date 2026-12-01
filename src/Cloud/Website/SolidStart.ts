// Adapted from @alchemy.run/hetzner@2.0.0-beta.87 (Apache-2.0), src/Website/SolidStart.ts; modified.
import * as Namespace from "alchemy/Namespace";
import { makeFrameworkSite, type FrameworkSiteProps } from "./FrameworkSite.ts";

/** The framework-integration package that drives the SolidStart build. */
export const SOLIDSTART_FRAMEWORK_SPECIFIER = "@alchemy.run/frontend-frameworks/solidstart";

/** The Node container deploy target for the SolidStart build. */
export const SOLIDSTART_NODE_TARGET_SPECIFIER = "@alchemy.run/frontend-frameworks/solidstart/node";

export interface SolidStartProps extends FrameworkSiteProps {
  /**
   * Nitro options forwarded into the nitro plugin the integration appends
   * (prerendering, route rules, storage, ...). `preset` is owned by the
   * Node deploy target and may not be set here. JSON-serializable values
   * only — no functions or plugin instances.
   *
   * This is a prop (rather than project config) because the integration
   * owns the nitro plugin instance: a `nitroV2Plugin()` in your project's
   * `vite.config.*` is rejected, so this prop is the one home for nitro
   * options — and it accepts values derived from other resources' Outputs,
   * which a config file cannot.
   */
  nitro?: Record<string, unknown>;
}

/**
 * Deploy a [SolidStart](https://start.solidjs.com) application to a
 * Better Stack Cloud server: the SSR server as a systemd unit on port 3000,
 * static assets (prerendered pages included) baked into the unit.
 *
 * The build runs through `@alchemy.run/frontend-frameworks/solidstart` with
 * the `@alchemy.run/frontend-frameworks/solidstart/node` deploy target —
 * both must be installed in your project, alongside `@solidjs/start` and
 * `@solidjs/vite-plugin-nitro-2`.
 *
 * Your `vite.config.ts` needs no adapter wiring: the integration drives the
 * project's own `vite build` and appends its own nitro plugin instance
 * carrying nitro's `node` preset.
 *
 * Remove the Nitro 3 `nitro()` plugin (`nitro/vite`) that the current
 * `create-solid --v2` starter puts in `vite.config.ts`: it is not rejected,
 * it runs after the integration's plugin and rewrites `.output` with its own
 * preset, and the unit then crash-loops on
 * `'./index.mjs' does not provide an export named 'handler'` (seen live on
 * 2026-12-01 with `@solidjs/start` 2 and vite 8). That starter also ships
 * without `@solidjs/vite-plugin-nitro-2`, whose 0.1.0 declares a peer of
 * `vite@^7`.
 *
 *
 * ### Creating SolidStart Sites
 * **Example:** Basic SolidStart App
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.SolidStart("Web", {
 *   rootDir: "./app",
 * });
 * ```
 *
 * **Example:** Custom Domain
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.SolidStart("Web", {
 *   rootDir: "./app",
 *   // Better Stack has no DNS: the A record goes to Cloudflare.
 *   domain: { name: "app.example.com", dns: Cloudflare.DNS.Adapter() },
 * });
 * ```
 *
 * ### Server Configuration
 * **Example:** Process Environment
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.SolidStart("Web", {
 *   rootDir: "./app",
 *   env: {
 *     API_BASE: "https://api.example.com",
 *   },
 * });
 * ```
 *
 * ### Prerendering
 * The integration owns the nitro plugin instance (a `nitroV2Plugin()` in
 * your `vite.config.*` is rejected), so nitro options — prerendering
 * included — go on the `nitro` prop. Prerendered pages are baked into the
 * unit and served as static assets.
 *
 * **Example:** Prerender Routes
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.SolidStart("Web", {
 *   rootDir: "./app",
 *   nitro: { prerender: { routes: ["/", "/about"] } },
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
 * @see https://start.solidjs.com/
 * @see https://betterstack.com/docs/cloud/servers/
 *
 * @resource
 * @product Website
 */
export const SolidStart = (id: string, props: SolidStartProps = {}) =>
  makeFrameworkSite(id, props, {
    name: "SolidStart",
    framework: SOLIDSTART_FRAMEWORK_SPECIFIER,
    target: SOLIDSTART_NODE_TARGET_SPECIFIER,
    options: { nitro: props.nitro },
  }).pipe(Namespace.push(id));
