// Adapted from @alchemy.run/hetzner@2.0.0-beta.87 (Apache-2.0), src/Website/StaticSite.ts; modified.
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Command from "alchemy/Command";
import type { MemoOptions } from "alchemy/Command/Memo";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import { ProviderModePolicy } from "alchemy/ProviderMode";
import { initialCwd } from "alchemy/Util/Node";
import { loadFrontendCore } from "alchemy/Website/FrontendCore";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import type * as Redacted from "effect/Redacted";
import { Service } from "../Service.ts";
import {
  DEFAULT_WEBSITE_PORT,
  openWebsitePort,
  publishWebsiteDomain,
  requireWebsiteDomainDns,
  resolveWebsiteServer,
  unwrapEnv,
  websiteDomainName,
  websiteUrl,
  type FrameworkSiteProps,
  type Website,
} from "./FrameworkSite.ts";

export interface StaticSiteProps extends Pick<
  FrameworkSiteProps,
  "domain" | "server" | "firewall" | "tags" | "env"
> {
  /**
   * Command that produces the site (e.g. `hugo --minify`), split on
   * whitespace and run without a shell.
   */
  command: string;
  /**
   * Directory the command writes, relative to {@link cwd}. It is build
   * output: destroying the site deletes it (`Command.Build` removes its
   * `outdir`), so never point it at hand-written sources.
   */
  outdir: string;
  /**
   * Working directory for {@link command}.
   * @default process.cwd()
   */
  cwd?: string;
  /**
   * Controls which files are hashed to decide whether the build re-runs.
   * @default true
   */
  memo?: MemoOptions | boolean;
  /**
   * Answer misses with the index page (200) instead of a 404 so
   * client-side routes deep-link correctly. Mutually exclusive with
   * {@link errorPage}.
   */
  spa?: boolean;
  /**
   * Serve this page with a real `404` status for requests that match no
   * file. Mutually exclusive with {@link spa}.
   */
  errorPage?: string;
  /**
   * Local dev configuration. When `alchemy dev` runs, the build command
   * is skipped and `command` is spawned as a long-lived child. Without
   * `dev`, the site is still built and served locally (no cloud Service).
   */
  dev?: {
    /** Shell command to run as the local dev server (e.g. `npm run dev`). */
    command: string;
    /** Working directory for {@link command}. Defaults to {@link StaticSiteProps.cwd}. */
    cwd?: string;
    /** Environment variables for {@link command}, merged on top of `process.env`. */
    env?: Record<string, string | Redacted.Redacted<string>>;
    /** Override for the `url` output if alchemy fails to detect it from stdout of the dev command. */
    url?: string;
  };
}

/**
 * A static site on Better Stack Cloud: a build command's output directory
 * served by a small generated Node server (`GET` assets with their content
 * type, `cache-control: no-cache`, `GET /health`, optional SPA fallback or
 * 404 page) running as one `Cloud.Service` on port 3000. Use it for Hugo,
 * Zola, Eleventy, a hand-written `public/` directory, or any custom
 * pipeline. The port of `Hetzner.Website.StaticSite`.
 *
 * What a deploy does: runs `command` in `cwd` (`Command.Build`, skipped when
 * the inputs are unchanged; destroying the site deletes `outdir`, so it must
 * be build output, never your sources), writes the serve entry `serve-node.mjs` next to
 * `outdir` (the same generator the framework Node targets use, from
 * `@alchemy.run/frontend-frameworks/core`, which must be installed), then
 * copies the entry and `outdir` over SSH as they are (`prebuilt: true`, no
 * bundling) and starts the unit, gated on `/health`. Unchanged output is a
 * no-op with no SSH; any changed file re-copies and restarts the unit.
 *
 * **Server and cost.** Without `server`, the composite **creates a billable
 * `Cloud.Server`**: `AM1` (the smallest type) on `ubuntu-26-04`, term
 * `monthly`. Pass `server` to put the site on a server you already pay
 * for; one website per server (they all listen on 3000). With a
 * `Cloud.Firewall` on that server, pass it as `firewall` and the composite
 * opens port 3000.
 *
 * **Domain and TLS.** Better Stack has no DNS product: `domain` takes a
 * DNS adapter of another provider (`{ name, dns: Cloudflare.DNS.Adapter() }`)
 * and publishes an `A` record at the server's IPv4; the URL becomes
 * `http://{domain}:3000`. The site itself speaks plain HTTP (as on
 * Hetzner). For HTTPS on 443, put a `Cloud.LoadBalancer` in front with a
 * `Cloud.LoadBalancerService` (`protocol: "https"`, `listenPort: 443`,
 * `destinationPort: 3000`, `certificateIds: [certificate.id]` from a managed
 * `Cloud.Certificate`), a `Cloud.LoadBalancerTarget` on the server and a
 * health check on `/health` — a billable load balancer, so it is a recipe,
 * not a prop.
 *
 * **CDN.** None. Better Stack's object cache (`Cloud.ObjectCache`) is an
 * S3-compatible cache in front of buckets at another storage provider, read
 * by S3 clients that sign with SigV4; its docs state no anonymous browser
 * access and no way to front an HTTP origin such as this server, so it
 * cannot serve as the site's CDN. The assets are served by the unit itself.
 *
 * **Verified live** (2026-12-01): served from an existing server (`server` +
 * `firewall`) on port 3000 with the expected content types and
 * `cache-control`. The other `Cloud.Website.*` frameworks are verified
 * offline only.
 *
 * @see https://betterstack.com/docs/cloud/servers/
 *
 * ### Basic Usage
 * **Example:** Deploying a Hugo site
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.StaticSite("Blog", {
 *   command: "hugo --minify",
 *   outdir: "public",
 * });
 * ```
 *
 * **Example:** On a server you already have, behind its firewall
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.StaticSite("Site", {
 *   command: "npm run build",
 *   outdir: "dist",
 *   server,
 *   firewall,
 * });
 * ```
 *
 * **Example:** SPA-style routing
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.StaticSite("App", {
 *   command: "npm run build",
 *   outdir: "dist",
 *   spa: true,
 * });
 * ```
 *
 * ### Custom Domain
 * **Example:** Publish the record in Cloudflare
 * ```typescript
 * // Requires Cloudflare.providers() in the stack.
 * const site = yield* BetterStack.Cloud.Website.StaticSite("Blog", {
 *   command: "hugo --minify",
 *   outdir: "public",
 *   domain: { name: "blog.example.com", dns: Cloudflare.DNS.Adapter() },
 * });
 * ```
 *
 * ### Local Development
 * **Example:** External Dev Server
 * ```typescript
 * const site = yield* BetterStack.Cloud.Website.StaticSite("App", {
 *   command: "npm run build",
 *   outdir: "dist",
 *   dev: { command: "npm run dev" },
 * });
 * ```
 *
 * @resource
 * @product Website
 */
export const StaticSite = (id: string, props: StaticSiteProps) =>
  Effect.gen(function* () {
    const ctx = yield* AlchemyContext;
    const remoted = yield* ProviderModePolicy;
    const isLocal = ctx.dev && remoted !== true;
    const port = DEFAULT_WEBSITE_PORT;

    if (props.spa && props.errorPage) {
      return yield* Effect.die(
        `Cannot provide both "spa" and "errorPage". A SPA answers misses with the index page (200); "errorPage" answers them with a real 404.`,
      );
    }
    yield* requireWebsiteDomainDns("BetterStack.Cloud.Website.StaticSite", props);

    if (isLocal && props.dev) {
      const dev = yield* Command.Dev("Dev", {
        command: props.dev.command,
        cwd: props.dev.cwd ?? props.cwd,
        env: props.dev.env ?? props.env,
      }).pipe(Namespace.push(id));
      const url = Output.map((detected: string | undefined) => detected ?? props.dev?.url)(dev.url);
      return { url, server: undefined, service: undefined } satisfies Website;
    }

    const build = yield* Command.Build("Build", {
      command: props.command,
      cwd: props.cwd,
      memo: props.memo,
      outdir: props.outdir,
      env: props.env,
    }).pipe(Namespace.push(id));

    const path = yield* Path.Path;
    const cwd = path.resolve(initialCwd, props.cwd ?? ".");
    const outdir = path.resolve(cwd, props.outdir);
    const { NODE_SERVE_ENTRY_FILE_NAME, relativeClientDirExpression, writeNodeServeEntry } =
      yield* loadFrontendCore;
    const servePath = path.join(path.dirname(outdir), NODE_SERVE_ENTRY_FILE_NAME);
    yield* writeNodeServeEntry({
      output: { clientDirectory: outdir, serverModules: [], externalWorkspaces: new Set<string>() },
      servePath,
      serveModuleName: NODE_SERVE_ENTRY_FILE_NAME,
      clientDirExpression: relativeClientDirExpression(servePath, outdir),
      notFoundHandling:
        props.errorPage !== undefined ? "404-page" : props.spa === true ? "spa" : "none",
      errorPage: props.errorPage,
      printUrl: isLocal,
      defaultPort: port,
      platform: "node",
    });

    if (isLocal) {
      const bun = yield* Effect.sync(() => process.execPath);
      const dev = yield* Command.Dev("Dev", {
        command: `${bun} ${servePath}`,
        cwd: path.dirname(servePath),
        env: {
          ...unwrapEnv(props.env),
          ALCHEMY_BUILD_HASH: build.hash.output as unknown as string,
          PORT: "0",
          HOST: "127.0.0.1",
        },
      }).pipe(Namespace.push(id));
      return { url: dev.url, server: undefined, service: undefined } satisfies Website;
    }

    const server =
      props.server !== undefined
        ? yield* resolveWebsiteServer(props)
        : yield* resolveWebsiteServer(props).pipe(Namespace.push(id));
    yield* openWebsitePort({ firewall: props.firewall, port }).pipe(Namespace.push(id));
    // `main` waits on the build (Hetzner passes the plain path, so the
    // Service could be diffed and copied before the command has written
    // `outdir`): the Service only runs once `Command.Build` has.
    const main = Output.map(build.outdir as unknown as Output.Output<string>, () => servePath);
    const service = yield* Service(id, {
      server,
      main: main as unknown as string,
      extraFiles: [{ source: outdir, destination: path.basename(outdir) }],
      port,
      // As given: `Redacted` stays redacted in the plan and state (finding Y8).
      env: { ...props.env, PORT: String(port) },
      // The generated static-file server is a complete Node program: copy as-is.
      prebuilt: true,
    });

    yield* publishWebsiteDomain({ domain: props.domain, server }).pipe(Namespace.push(id));

    return {
      url: websiteUrl({ domain: websiteDomainName(props.domain), service, port }),
      server,
      service,
    } satisfies Website;
  }).pipe(Effect.orDie);
