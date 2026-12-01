import { rmSync } from "node:fs";
/**
 * The `Cloud.Website` surface cannot drift:
 *
 * - type level: every framework composite's props carry exactly the shared
 *   {@link FrameworkSiteProps} (same keys, same types), `StaticSite` its
 *   documented subset, and Hetzner-only props (`zone`) are rejected;
 * - runtime: the namespace exports exactly the Hetzner composite set, and
 *   every composite, deployed (mock Cloud API, fake SSH, fake build that
 *   records what it is asked to build), asks `Website.Server` for a framework
 *   and a target specifier that resolve in the installed
 *   `@alchemy.run/frontend-frameworks`.
 */
import { join } from "node:path";
import { expect, it } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { FrameworkSiteProps } from "../../../src/Cloud/Website/FrameworkSite.ts";
import type { StaticSiteProps } from "../../../src/Cloud/Website/StaticSite.ts";
import * as BetterStack from "../../../src/index.ts";
import { forFile, mode, providers } from "../../support/index.ts";
import {
  copyFixture,
  fakeFrameworkBuild,
  makeFakeSsh,
  offlineProviders,
  withAddresses,
  type FakeBuild,
} from "./harness.ts";

const Website = BetterStack.Cloud.Website;

// ---------------------------------------------------------------------------
// Type level
// ---------------------------------------------------------------------------

type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

type PropsOf<F> = F extends (id: string, props?: infer P) => unknown ? NonNullable<P> : never;
type Shared<F> = Pick<PropsOf<F>, keyof FrameworkSiteProps & keyof PropsOf<F>>;

export type SharedSurface = [
  Assert<Equals<Shared<typeof Website.Astro>, FrameworkSiteProps>>,
  Assert<Equals<Shared<typeof Website.Foldkit>, FrameworkSiteProps>>,
  Assert<Equals<Shared<typeof Website.Nextjs>, FrameworkSiteProps>>,
  Assert<Equals<Shared<typeof Website.Nuxt>, FrameworkSiteProps>>,
  Assert<Equals<Shared<typeof Website.Octane>, FrameworkSiteProps>>,
  Assert<Equals<Shared<typeof Website.ReactRouter>, FrameworkSiteProps>>,
  Assert<Equals<Shared<typeof Website.SolidStart>, FrameworkSiteProps>>,
  Assert<Equals<Shared<typeof Website.SvelteKit>, FrameworkSiteProps>>,
  Assert<Equals<Shared<typeof Website.TanStackStart>, FrameworkSiteProps>>,
  Assert<Equals<Shared<typeof Website.Vinext>, FrameworkSiteProps>>,
  Assert<Equals<Shared<typeof Website.Vite>, FrameworkSiteProps>>,
  Assert<Equals<Shared<typeof Website.Vocs>, FrameworkSiteProps>>,
  Assert<Equals<Shared<typeof Website.Waku>, FrameworkSiteProps>>,
  // StaticSite: Hetzner's subset (domain, server, tags, env) plus firewall.
  Assert<
    Equals<
      Pick<StaticSiteProps, "domain" | "server" | "firewall" | "tags" | "env">,
      Pick<FrameworkSiteProps, "domain" | "server" | "firewall" | "tags" | "env">
    >
  >,
  // The shared keys, spelled out: adding or dropping one fails here.
  Assert<
    Equals<
      keyof FrameworkSiteProps,
      "rootDir" | "memo" | "dev" | "env" | "assets" | "domain" | "server" | "firewall" | "tags"
    >
  >,
];

/** Every shared prop at once, on every composite (type-checked, never run). */
const everyShared = (server: BetterStack.Cloud.Server, firewall: BetterStack.Cloud.Firewall) =>
  ({
    rootDir: "./app",
    memo: { lockfile: true },
    dev: { port: 5173 },
    env: { GREETING: "hello" },
    assets: { notFoundHandling: "404-page" },
    domain: { name: "app.example.com", dns: { type: "Cloudflare.DNS" } },
    server,
    firewall,
    tags: { app: "web" },
  }) satisfies FrameworkSiteProps;

export const pins = (server: BetterStack.Cloud.Server, firewall: BetterStack.Cloud.Firewall) => {
  const shared = everyShared(server, firewall);
  return [
    Website.Astro("A", { ...shared, astro: { output: "static" } }),
    Website.Foldkit("F", { ...shared, vite: { outDir: "build" } }),
    Website.Nextjs("Nx", shared),
    Website.Nuxt("N", { ...shared, nuxt: { app: { baseURL: "/docs/" } } }),
    Website.Octane("O", shared),
    Website.ReactRouter("R", shared),
    Website.SolidStart("So", { ...shared, nitro: { prerender: { routes: ["/"] } } }),
    Website.SvelteKit("S", { ...shared, kit: { paths: { base: "/docs" } } }),
    Website.TanStackStart("T", shared),
    Website.Vinext("Vn", shared),
    Website.Vite("V", { ...shared, vite: { outDir: "build", base: "/" } }),
    Website.Vocs("Vo", { ...shared, outDir: "build" }),
    Website.Waku("W", { ...shared, waku: { srcDir: "app" } }),
    Website.StaticSite("St", {
      command: "true",
      outdir: "public",
      domain: shared.domain,
      server,
      firewall,
      tags: shared.tags,
      env: shared.env,
    }),
    // @ts-expect-error Better Stack has no DNS zones: `zone` does not exist here.
    Website.Vite("V", { zone: "example.com" }),
    // @ts-expect-error `srcDir` lives on the `waku` bag (as on Hetzner).
    Website.Waku("W", { srcDir: "app" }),
    // @ts-expect-error `spa` sugar is `assets.notFoundHandling` (as on Hetzner).
    Website.Vite("V", { spa: true }),
  ];
};

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

/** `@alchemy.run/hetzner@2.0.0-beta.87`'s `Website` composites (its `src/Website/index.ts`). */
const HETZNER_COMPOSITES = [
  "Astro",
  "Foldkit",
  "Nextjs",
  "Nuxt",
  "Octane",
  "ReactRouter",
  "SolidStart",
  "StaticSite",
  "SvelteKit",
  "TanStackStart",
  "Vinext",
  "Vite",
  "Vocs",
  "Waku",
];

const tags = ["provider:betterstack:cloud", "unit"];

it(
  "the Website namespace exports exactly Hetzner's composite set",
  () => {
    const composites = Object.entries(Website)
      .filter(([key, value]) => typeof value === "function" && /^[A-Z][a-z]/.test(key))
      .map(([key]) => key)
      .filter((key) => key !== "FrameworkSiteError" && key !== "WebsiteDomainError")
      .sort();
    expect(composites).toEqual(HETZNER_COMPOSITES);
  },
  { tags },
);

const ssh = makeFakeSsh();
const builds: Array<FakeBuild> = [];
const { test } = Test.make({
  providers: offlineProviders(
    providers(),
    ssh.connect,
    Layer.merge(fakeFrameworkBuild(builds), Layer.empty),
  ),
});
const here = forFile(import.meta.path);
const FIXTURE = join(import.meta.dir, "fixtures", "framework-app");

/** Each framework composite (not StaticSite) with the specifiers it must ask for. */
const FRAMEWORKS = [
  ["Astro", Website.ASTRO_FRAMEWORK_SPECIFIER, Website.ASTRO_NODE_TARGET_SPECIFIER],
  ["Foldkit", Website.FOLDKIT_FRAMEWORK_SPECIFIER, Website.FOLDKIT_NODE_TARGET_SPECIFIER],
  ["Nextjs", Website.NEXTJS_NODE_FRAMEWORK_SPECIFIER, Website.NEXTJS_NODE_FRAMEWORK_SPECIFIER],
  ["Nuxt", Website.NUXT_FRAMEWORK_SPECIFIER, Website.NUXT_NODE_TARGET_SPECIFIER],
  ["Octane", Website.OCTANE_FRAMEWORK_SPECIFIER, Website.OCTANE_NODE_TARGET_SPECIFIER],
  [
    "ReactRouter",
    Website.REACT_ROUTER_FRAMEWORK_SPECIFIER,
    Website.REACT_ROUTER_NODE_TARGET_SPECIFIER,
  ],
  ["SolidStart", Website.SOLIDSTART_FRAMEWORK_SPECIFIER, Website.SOLIDSTART_NODE_TARGET_SPECIFIER],
  ["SvelteKit", Website.SVELTEKIT_FRAMEWORK_SPECIFIER, Website.SVELTEKIT_NODE_TARGET_SPECIFIER],
  [
    "TanStackStart",
    Website.TANSTACK_START_FRAMEWORK_SPECIFIER,
    Website.TANSTACK_START_NODE_TARGET_SPECIFIER,
  ],
  ["Vinext", Website.VINEXT_NODE_FRAMEWORK_SPECIFIER, Website.VINEXT_NODE_FRAMEWORK_SPECIFIER],
  ["Vite", Website.VITE_FRAMEWORK_SPECIFIER, Website.VITE_NODE_TARGET_SPECIFIER],
  ["Vocs", Website.VOCS_FRAMEWORK_SPECIFIER, Website.VOCS_NODE_TARGET_SPECIFIER],
  ["Waku", Website.WAKU_FRAMEWORK_SPECIFIER, Website.WAKU_NODE_TARGET_SPECIFIER],
] as const;

test.provider.skipIf(mode !== "offline")(
  "every framework composite builds with specifiers that resolve in @alchemy.run/frontend-frameworks",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const roots = Object.fromEntries(FRAMEWORKS.map(([name]) => [name, copyFixture(FIXTURE)]));
      const deployed = yield* withAddresses(here)(
        stack.deploy(
          Effect.gen(function* () {
            const box = yield* BetterStack.Cloud.Server("Box", {
              teamId: "t1",
              serverType: "AM1",
              image: "ubuntu-26-04",
            });
            const sites: Record<string, BetterStack.Cloud.Website.Website> = {};
            for (const [name] of FRAMEWORKS) {
              const composite = Website[name] as unknown as (
                id: string,
                props: FrameworkSiteProps,
              ) => Effect.Effect<BetterStack.Cloud.Website.Website, never, never>;
              sites[name] = yield* composite(name, { rootDir: roots[name], server: box });
            }
            return { box, sites };
          }) as Effect.Effect<
            {
              box: BetterStack.Cloud.Server;
              sites: Record<string, BetterStack.Cloud.Website.Website>;
            },
            never,
            never
          >,
        ),
      );
      for (const [name, framework, target] of FRAMEWORKS) {
        const build = builds.find((b) => b.root === roots[name]);
        expect({ name, framework: build?.framework, target: build?.target }).toEqual({
          name,
          framework,
          target,
        });
        // Resolves through the installed package's `exports` map (nothing is loaded).
        expect(import.meta.resolve(framework)).toContain("@alchemy.run/frontend-frameworks/dist/");
        expect(import.meta.resolve(target)).toContain("@alchemy.run/frontend-frameworks/dist/");
        const site = deployed.sites[name]!;
        expect(site.service?.serverId).toEqual(deployed.box.id);
      }
      yield* stack.destroy();
      for (const root of Object.values(roots)) rmSync(root, { recursive: true, force: true });
    }),
  { tags, timeout: 120_000 },
);
