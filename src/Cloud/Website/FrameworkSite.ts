// Adapted from @alchemy.run/hetzner@2.0.0-beta.87 (Apache-2.0), src/Website/FrameworkSite.ts; modified.
/**
 * The shared half of every `Cloud.Website.<Framework>` composite, ported from
 * `@alchemy.run/hetzner`'s `Website/FrameworkSite.ts` (published
 * 2.0.0-beta.87). Same props, same build (`alchemy/Website/Server` with the
 * framework's `@alchemy.run/frontend-frameworks/<framework>/node` deploy
 * target), same hosting model: the framework's Node server, serving its own
 * static assets, as one `Cloud.Service` on a `Cloud.Server`.
 *
 * Differences from Hetzner, each for a reason:
 *
 * - **DNS.** Better Stack has no DNS product, so there is no `zone` prop and
 *   no `RecordSet`: `domain` is published through Alchemy's provider-agnostic
 *   DNS adapters (`domain: { name, dns: Cloudflare.DNS.Adapter() }`). A
 *   plain-string `domain` (which on Hetzner means "an A record in `zone`")
 *   dies with {@link WebsiteDomainError} while the stack program is built.
 * - **Server.** The auto-created server is the smallest Better Stack type,
 *   `AM1` on `ubuntu-26-04` (Hetzner: `cpx12` / `ubuntu-24.04` / `fsn1`);
 *   `tags` become the server's `metadata` (Hetzner: labels).
 * - **Firewall.** New optional {@link FrameworkSiteProps.firewall}: a
 *   `Cloud.Firewall` admits only what its rules allow, so the composite adds
 *   the inbound rule for the site's port. Hetzner has no equivalent.
 * - **Copy as-is.** The Service gets `prebuilt: true` (Hetzner reused
 *   `isExternal: true`, which here means the async `fetch` adapter).
 */
import { AlchemyContext } from "alchemy/AlchemyContext";
import type { MemoOptions } from "alchemy/Command/Memo";
import * as DNS from "alchemy/DNS/Adapter";
import type { Input } from "alchemy/Input";
import * as Output from "alchemy/Output";
import { ProviderModePolicy } from "alchemy/ProviderMode";
import { initialCwd } from "alchemy/Util/Node";
import {
  staticConfigFromAssets,
  type WebsiteAssetsProps,
  type WebsiteNotFoundHandling,
} from "alchemy/Website/assets";
import { packSiteExtraFiles } from "alchemy/Website/packExtraFiles";
import { Server as FrameworkServer, type ServerDevProps } from "alchemy/Website/Server";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import type { Providers } from "../../Providers.ts";
import type { Firewall } from "../Firewall.ts";
import { FirewallRule } from "../FirewallRule.ts";
import { Server } from "../Server.ts";
import { Service } from "../Service.ts";

/**
 * A resource-valued prop: the resource itself, or an Effect that produces
 * it (so `yield* Server(...)` and a module-scope `Server(...)` both type-check).
 */
export type Ref<T> = T | Effect.Effect<T, never, Providers>;

const resolveRef = <T>(ref: Ref<T>): Effect.Effect<T, never, Providers> =>
  Effect.isEffect(ref) ? ref : Effect.succeed(ref);

/**
 * Listen port of every website. The generated Node serve entry reads `PORT`
 * (default 3000) and answers `GET /health`, which is what `Cloud.Service`'s
 * deploy gate polls whenever a `port` is set.
 */
export const DEFAULT_WEBSITE_PORT = 3000;

/** The server type of the server a website creates when `server` is omitted: the smallest one. */
export const DEFAULT_WEBSITE_SERVER_TYPE = "AM1";

/** The image of the server a website creates when `server` is omitted. */
export const DEFAULT_WEBSITE_IMAGE = "ubuntu-26-04";

export type { ServerDevProps, WebsiteAssetsProps, WebsiteNotFoundHandling };
export { staticConfigFromAssets };

/**
 * Custom domain of a website. Better Stack has no DNS product, so the record
 * is always published through a DNS adapter of another provider: `{ name,
 * dns }`, e.g. `{ name: "app.example.com", dns: Cloudflare.DNS.Adapter() }`
 * (with that provider's `providers()` in the stack). The plain-string form is
 * accepted for source compatibility with `Hetzner.Website.*` and fails with
 * {@link WebsiteDomainError}.
 */
export type WebsiteDomain =
  | string
  | {
      /** Hostname, e.g. `app.example.com`. */
      name: string;
      /**
       * DNS host that publishes the `A` record at the server's public IPv4
       * (see [DNS Adapters](https://alchemy.run/infrastructure-as-code/dns-adapters)),
       * e.g. `Cloudflare.DNS.Adapter()` or `AWS.Route53.Adapter()`.
       */
      dns?: DNS.DnsConfig;
    };

/** The hostname of a {@link WebsiteDomain}. */
export const websiteDomainName = (domain: WebsiteDomain | undefined): string | undefined =>
  domain === undefined || typeof domain === "string" ? domain : domain.name;

/** The DNS adapter config of a {@link WebsiteDomain}, when it names one. */
const websiteDomainDns = (domain: WebsiteDomain | undefined): DNS.DnsConfig | undefined =>
  typeof domain === "object" ? domain.dns : undefined;

/**
 * A website's `domain` names no DNS adapter. Better Stack hosts no DNS zones,
 * so the record can only be published through another provider's adapter:
 * `domain: { name, dns: Cloudflare.DNS.Adapter() }`. Raised (as a defect,
 * like any invalid configuration) while the stack program is built, before
 * anything is deployed. A `dns` naming an adapter whose provider layer is
 * missing fails with Alchemy's own `DnsAdapterNotRegistered` instead.
 */
export class WebsiteDomainError extends Data.TaggedError("BetterStack.Cloud.Website.DomainError")<{
  readonly domain: string;
  readonly message: string;
}> {}

/** Dies with {@link WebsiteDomainError} when `domain` is set without a DNS adapter. */
export const requireWebsiteDomainDns = (
  label: string,
  props: { readonly domain?: WebsiteDomain | undefined },
): Effect.Effect<void> => {
  const name = websiteDomainName(props.domain);
  return name !== undefined && websiteDomainDns(props.domain) === undefined
    ? Effect.die(
        new WebsiteDomainError({
          domain: name,
          message:
            `${label}: domain "${name}" needs a DNS adapter. Better Stack has no DNS product, ` +
            `so publish the record through another provider's DNS: ` +
            `domain: { name: "${name}", dns: Cloudflare.DNS.Adapter() } ` +
            `(and that provider's providers() in the stack).`,
        }),
      )
    : Effect.void;
};

/**
 * Point a website's custom domain at its server: an `A` record at the
 * server's public IPv4, declared through `domain.dns` (logical id `Domain`).
 * IPv4 only: the unit listens on `HOST=0.0.0.0`, so an `AAAA` record would
 * point at an address nothing answers on.
 */
export const publishWebsiteDomain = Effect.fn("BetterStack.Cloud.Website.publishDomain")(
  function* (props: { readonly domain?: WebsiteDomain | undefined; readonly server: Server }) {
    const name = websiteDomainName(props.domain);
    const dnsConfig = websiteDomainDns(props.domain);
    if (name === undefined || dnsConfig === undefined) return;
    const dns = yield* DNS.resolve(dnsConfig);
    yield* dns.alias("Domain", {
      name,
      target: {
        ipv4: Output.map(props.server.ipv4, (ip) =>
          ip === undefined ? [] : [ip],
        ) as unknown as Input<string[]>,
      },
    });
  },
);

/**
 * Props shared by every Better Stack framework website composite. The same
 * set as `Hetzner.Website.*` minus `zone` (Better Stack has no DNS), plus
 * `firewall`.
 */
export interface FrameworkSiteProps {
  /**
   * Project root directory (the directory containing `package.json`).
   * @default "."
   */
  rootDir?: string;
  /**
   * Controls which files are hashed to decide whether the build re-runs.
   * @default true
   */
  memo?: MemoOptions | boolean;
  /**
   * Options for the local dev server that runs this site under
   * `alchemy dev`.
   */
  dev?: ServerDevProps;
  /**
   * Process environment for the hosted unit (and the local framework dev
   * server). Accepts `Output`s (e.g. `VITE_API_URL: api.url`) and
   * `Redacted` secrets: those reach the unit at runtime only — written in
   * clear text solely to its env file on the server (mode 600), shown
   * `(redacted)` in the plan, kept inside the state store's redaction marker,
   * and NOT passed to the deployed build (only plain values are).
   */
  env?: Record<string, string | Redacted.Redacted<string> | Output.Output<string | undefined>>;
  /**
   * Static-asset routing (`notFoundHandling`, `htmlHandling`).
   */
  assets?: WebsiteAssetsProps;
  /**
   * Optional custom domain pointed at the server's public IPv4 through a DNS
   * adapter: `{ name: "app.example.com", dns: Cloudflare.DNS.Adapter() }`.
   * The site `url` becomes `http://{domain}:3000` (no TLS on the Service;
   * for HTTPS put a `Cloud.LoadBalancer` with a `Cloud.Certificate` in
   * front). A plain string fails with {@link WebsiteDomainError}: Better
   * Stack has no DNS zone to create the record in.
   */
  domain?: WebsiteDomain;
  /**
   * Server the site's Service runs on: a `Cloud.Server` or an Effect that
   * produces one. The server must carry Alchemy's deploy key (the default
   * `bootstrap: true`). When omitted, the composite **creates a billable
   * server**: `AM1` (the smallest type) on `ubuntu-26-04`, term `monthly`,
   * in the credentials' availability zone. Several sites (and Services) can
   * share one server: each is its own systemd unit, but they all listen on
   * port 3000, so only one website fits per server.
   */
  server?: Ref<Server>;
  /**
   * A `Cloud.Firewall` the server has attached. A firewall admits only what
   * its rules allow, so the composite adds an inbound TCP rule for port
   * 3000 from anywhere (`FirewallRule` with logical id `Port`). Leave it out
   * for a server without a firewall (every port is reachable).
   */
  firewall?: Ref<Firewall>;
  /**
   * Your own tags, set as the `metadata` of the server the composite
   * creates (at most 10). Ignored when `server` is given.
   */
  tags?: Record<string, string>;
}

/** Per-framework wiring for {@link makeFrameworkSite}. */
export interface FrameworkSiteConfig {
  /** Display name used in error messages (e.g. `"SvelteKit"`). */
  name: string;
  /** Framework-integration module specifier. */
  framework: string;
  /** Node deploy-target module specifier. */
  target: string;
  /**
   * Framework-specific build options forwarded to the integration (e.g.
   * `{ kit }`, `{ nuxt }`, `{ astro }`). Must be JSON-serializable.
   */
  options?: Record<string, unknown> | undefined;
  /**
   * Assets-only mode: no server modules (or every page prerendered).
   */
  static?:
    | {
        spa?: boolean | undefined;
        errorPage?: string | undefined;
        htmlHandling?: "none" | "drop-trailing-slash" | undefined;
      }
    | undefined;
  /**
   * Vocs/Waku: serve `about/index.html` at `/about`.
   * @default "none"
   */
  htmlHandling?: "none" | "drop-trailing-slash";
  /**
   * Skip baking `clientDirectory` at `dist/`. Next.js serves `.next`
   * from the unit root instead.
   */
  skipClientAssets?: boolean | undefined;
  /**
   * Packages to `npm install` into the unit instead of bundling (Next.js
   * needs `next` / `react` / `react-dom`).
   */
  install?: string[] | undefined;
}

/** What every website composite returns. */
export interface Website {
  /**
   * Local framework URL under `alchemy dev`, or the live Service URL
   * (`http://{ipv4}:3000` / `http://{domain}:3000`).
   */
  readonly url: string | Output.Output<string | undefined> | undefined;
  /** Server the unit runs on. `undefined` during `alchemy dev`. */
  readonly server: Server | undefined;
  /** Hosted systemd unit. `undefined` during `alchemy dev`. */
  readonly service: Service | undefined;
}

export class FrameworkSiteError extends Data.TaggedError(
  "BetterStack.Cloud.Website.FrameworkSiteError",
)<{
  readonly framework: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

/**
 * `Redacted` values unwrapped, for a LOCAL process only (`alchemy dev`'s
 * framework dev server / dev command): its props never leave the machine.
 * Never use it for a deployed resource's props — that puts the secret in
 * clear text into the plan output and the state file (review finding Y8).
 */
export const unwrapEnv = (
  env:
    | Record<string, string | Redacted.Redacted<string> | Output.Output<string | undefined>>
    | undefined,
): Record<string, string | Output.Output<string | undefined>> | undefined => {
  if (env === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => [
      key,
      Redacted.isRedacted(value) ? Redacted.value(value) : value,
    ]),
  );
};

/**
 * The env a deployed framework BUILD gets: everything except `Redacted`
 * values. A secret is a runtime value (the Service's env file); the core
 * `Website.Server` build resource takes plain strings only, so giving it one
 * would print it in the plan and store it in clear text in state (and
 * risks baking it into client assets).
 */
export const buildEnv = (
  env:
    | Record<string, string | Redacted.Redacted<string> | Output.Output<string | undefined>>
    | undefined,
): Record<string, string | Output.Output<string | undefined>> | undefined => {
  if (env === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string | Output.Output<string | undefined>] =>
        !Redacted.isRedacted(entry[1]),
    ),
  );
};

/** The `server` prop, or a new `AM1` server (logical id `Server`) when it is omitted. */
export const resolveWebsiteServer = Effect.fn(function* (props: {
  readonly server?: Ref<Server> | undefined;
  readonly tags?: Record<string, string> | undefined;
}) {
  if (props.server !== undefined) {
    return yield* resolveRef(props.server);
  }
  return yield* Server("Server", {
    serverType: DEFAULT_WEBSITE_SERVER_TYPE,
    image: DEFAULT_WEBSITE_IMAGE,
    metadata: props.tags,
  });
});

/** With a `firewall`, open the site's port on it (logical id `Port`). */
export const openWebsitePort = Effect.fn(function* (props: {
  readonly firewall?: Ref<Firewall> | undefined;
  readonly port: number;
}) {
  if (props.firewall === undefined) return undefined;
  const firewall = yield* resolveRef(props.firewall);
  return yield* FirewallRule("Port", {
    firewallId: firewall.id,
    direction: "inbound",
    protocol: "tcp",
    portFrom: props.port,
    ipAddresses: ["0.0.0.0/0", "::/0"],
  });
});

export const websiteUrl = (args: {
  readonly domain?: string | undefined;
  readonly service: Service;
  readonly port: number;
}) => (args.domain !== undefined ? `http://${args.domain}:${String(args.port)}` : args.service.url);

/**
 * Shared implementation behind the framework website composites: build
 * through the Node deploy target, then host one `Cloud.Service` on a
 * `Cloud.Server` (an `AM1` created when `server` is omitted).
 *
 * During `alchemy dev` the site is the framework's own dev server and no
 * cloud resources are declared; `Alchemy.remote()` opts back into the live
 * Service path.
 */
const runFrameworkSite = Effect.fn("BetterStack.Cloud.Website.FrameworkSite")(function* (
  _id: string,
  props: FrameworkSiteProps,
  config: FrameworkSiteConfig,
) {
  const ctx = yield* AlchemyContext;
  const remoted = yield* ProviderModePolicy;
  const isLocal = ctx.dev && remoted !== true;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const port = DEFAULT_WEBSITE_PORT;

  if (config.static?.spa && config.static.errorPage) {
    return yield* Effect.die(
      `Cannot provide both "spa" and "errorPage". A SPA answers misses with the index page (200); "errorPage" answers them with a real 404.`,
    );
  }
  yield* requireWebsiteDomainDns(`BetterStack.Cloud.Website.${config.name}`, props);

  const build = yield* FrameworkServer("Build", {
    framework: config.framework,
    target: config.target,
    root: props.rootDir,
    // Local dev: the dev server needs every value. Deployed: secrets are runtime-only.
    env: (isLocal ? unwrapEnv(props.env) : buildEnv(props.env)) as
      | Record<string, string | undefined>
      | undefined,
    options: config.options,
    memo: props.memo,
    dev: props.dev,
  });

  if (isLocal) {
    return {
      url: build.url,
      server: undefined,
      service: undefined,
    } satisfies Website;
  }

  // The build runs at APPLY time (`Website.Server` is a resource), so its
  // attributes are Outputs here: derive every deploy input lazily.
  const buildOut = Output.mapEffect(
    ([serverEntry, distDir]: [string | undefined, string | undefined]) =>
      Effect.gen(function* () {
        if (serverEntry === undefined || distDir === undefined) {
          return yield* Effect.die(
            new FrameworkSiteError({
              framework: config.framework,
              message: `The ${config.name} build produced no Node serve entry (serverModules[0]). The Node deploy target should write serve-node.mjs.`,
            }),
          );
        }
        const main = path.resolve(initialCwd, serverEntry);
        if (!(yield* fs.exists(main).pipe(Effect.orElseSucceed(() => false)))) {
          return yield* Effect.die(
            new FrameworkSiteError({
              framework: config.framework,
              message: `The ${config.name} build produced no server entry at ${main}`,
            }),
          );
        }
        return { distDir: path.resolve(initialCwd, distDir), main };
      }),
  )(
    Output.all(
      build.serverEntry as unknown as Output.Output<string | undefined>,
      build.distDir as unknown as Output.Output<string | undefined>,
    ) as unknown as Output.Output<[string | undefined, string | undefined]>,
  );
  const main = Output.map(buildOut, (out) => out.main);

  const server = yield* resolveWebsiteServer(props);
  yield* openWebsitePort({ firewall: props.firewall, port });
  // As given: `Redacted` values stay redacted in the plan and in state; the
  // Service writes them in clear text only to the unit's root-only env file.
  const env = {
    ...props.env,
    PORT: String(port),
  };

  const extraFiles = Output.mapEffect((out: { distDir: string; main: string }) =>
    packSiteExtraFiles(out.distDir, config.skipClientAssets === true ? "next" : "client").pipe(
      Effect.map((files) =>
        files?.map((file) => ({
          source: file.source,
          destination: file.dest,
        })),
      ),
    ),
  )(buildOut);

  const service = yield* Service("Service", {
    server,
    main: main as unknown as string,
    extraFiles: extraFiles as unknown as Array<{ source: string; destination: string }>,
    port,
    env,
    prebuilt: true,
    build:
      config.install !== undefined && config.install.length > 0
        ? { install: config.install }
        : undefined,
  });

  yield* publishWebsiteDomain({ domain: props.domain, server });

  return {
    url: websiteUrl({ domain: websiteDomainName(props.domain), service, port }),
    server,
    service,
  } satisfies Website;
});

/**
 * Composite-level tagged errors (`FrameworkSiteError`, `WebsiteDomainError`,
 * filesystem) are defects: `Alchemy.Stack` only admits `ConfigError` on the
 * user effect.
 */
export const makeFrameworkSite = (
  id: string,
  props: FrameworkSiteProps,
  config: FrameworkSiteConfig,
) => runFrameworkSite(id, props, config).pipe(Effect.orDie);
