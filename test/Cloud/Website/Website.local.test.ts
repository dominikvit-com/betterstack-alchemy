/**
 * `Cloud.Website.*` built and run for real, locally. Each test runs a real
 * `stack.deploy` of the composite (mock Cloud API, fake SSH transport), so
 * the build goes through exactly the code a deploy uses: `Command.Build` +
 * the generated serve entry for `StaticSite`, Alchemy's `Website.Server`
 * provider driving `@alchemy.run/frontend-frameworks/astro` with the
 * `astro/node` target for `Astro`. Then it takes what the deploy copied to
 * the "server" — `bundle.zip`, the env file and the systemd unit — unpacks
 * the archive into a temporary app dir as the unit's `unzip` does, and starts
 * the unit's `ExecStart` entry with the local `node`, cwd = the app dir, the
 * env file's variables (with `PORT` swapped for a free local port), and calls
 * it over HTTP. The child is always killed (SIGTERM, then SIGKILL).
 *
 * The Astro fixture (`fixtures/astro-ssr`) has its own `package.json`;
 * install it once with `bun install --cwd test/Cloud/Website/fixtures/astro-ssr`
 * (≈ 140 MB, ≈ 15 s). Without it the Astro test is skipped and says so.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import { Site as AstroExample } from "../../../examples/cloud-website-astro/site.ts";
import { Site as StaticExample } from "../../../examples/cloud-website-static/site.ts";
import { appDirOf } from "../../../src/Cloud/hosted.ts";
import * as BetterStack from "../../../src/index.ts";
import { forFile, mode, providers } from "../../support/index.ts";
import {
  call,
  copyFixture,
  execStartEntry,
  freePort,
  makeFakeSsh,
  offlineProviders,
  parseEnvFile,
  runUnit,
  stepOf,
  unpack,
  untilAnswers,
  withAddresses,
} from "./harness.ts";

const ssh = makeFakeSsh();
const { test } = Test.make({ providers: offlineProviders(providers(), ssh.connect) });
const here = forFile(import.meta.path);
const addressed = withAddresses(here);
const tags = ["provider:betterstack:cloud", "local"];

const ASTRO_FIXTURE = join(import.meta.dir, "fixtures", "astro-ssr");
const inCi = process.env.CI === "true" || process.env.CI === "1";
const astroInstalled = existsSync(join(ASTRO_FIXTURE, "node_modules", "astro", "package.json"));
const EXAMPLES = join(import.meta.dir, "..", "..", "..", "examples");
const astroExampleInstalled = existsSync(
  join(EXAMPLES, "cloud-website-astro", "node_modules", "astro", "package.json"),
);

/** What the deploy put on the server for `service`, unpacked and started locally. */
const startDeployed = (service: BetterStack.Cloud.ServiceAttributes, host: string | undefined) =>
  Effect.gen(function* () {
    const appDir = appDirOf(service.unitName);
    const archive = ssh.lastFile(host, `${appDir}/bundle.zip`);
    const unit = new TextDecoder().decode(
      ssh.lastFile(host, `/etc/systemd/system/${service.unitName}.service`),
    );
    const envFile = parseEnvFile(new TextDecoder().decode(ssh.lastFile(host, `${appDir}/env`)));
    expect(archive).toBeDefined();
    const entry = execStartEntry(unit, appDir);
    const local = yield* unpack(archive!);
    expect(local.files).toContain(entry);
    const port = yield* freePort();
    const env = { ...envFile, PORT: String(port), HOST: "127.0.0.1" };
    const { output } = yield* runUnit(local.appDir, entry, env);
    const base = `http://127.0.0.1:${port}`;
    yield* untilAnswers(`${base}/health`, output);
    return { base, files: local.files, entry, envFile, output };
  });

test.provider.skipIf(mode !== "offline")(
  "StaticSite: the deployed archive, run with node, serves the fixture with content types and cache headers",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const cwd = copyFixture(join(import.meta.dir, "fixtures", "static"));
      const deploy = () =>
        stack.deploy(
          Effect.gen(function* () {
            const box = yield* BetterStack.Cloud.Server("Box", {
              teamId: "t1",
              serverType: "AM1",
              image: "ubuntu-26-04",
            });
            return yield* BetterStack.Cloud.Website.StaticSite("Docs", {
              command: "true",
              outdir: "public",
              cwd,
              server: box,
              errorPage: "404.html",
              env: { GREETING: "static" },
            });
          }),
        );
      const site = yield* addressed(deploy());
      const host = site.server!.sshHost;
      expect(site.url).toEqual(`http://${site.server!.ipv4}:3000`);
      expect(site.service!.port).toEqual(3000);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const unit = yield* startDeployed(site.service!, host);
          // The unit runs the generated serve entry next to the copied directory.
          expect(unit.entry).toEqual("serve-node.mjs");
          expect(unit.files).toEqual([
            "public/404.html",
            "public/about/index.html",
            "public/app.js",
            "public/index.html",
            "public/logo.svg",
            "public/style.css",
            "serve-node.mjs",
          ]);
          expect(unit.envFile.PORT).toEqual("3000");
          expect(unit.envFile.GREETING).toEqual("static");

          const health = yield* call(`${unit.base}/health`);
          expect(health.status).toEqual(200);
          expect(health.body).toEqual("ok");

          const index = yield* call(`${unit.base}/`);
          expect(index.status).toEqual(200);
          expect(index.headers.get("content-type")).toEqual("text/html; charset=utf-8");
          expect(index.headers.get("cache-control")).toEqual("no-cache");
          expect(index.body).toContain("<h1>Static fixture</h1>");

          for (const [path, type] of [
            ["/style.css", "text/css; charset=utf-8"],
            ["/app.js", "text/javascript; charset=utf-8"],
            ["/logo.svg", "image/svg+xml"],
          ] as const) {
            const asset = yield* call(`${unit.base}${path}`);
            expect(asset.status).toEqual(200);
            expect(asset.headers.get("content-type")).toEqual(type);
            expect(asset.headers.get("cache-control")).toEqual("no-cache");
          }
          const about = yield* call(`${unit.base}/about/`);
          expect(about.body).toContain("About page");

          // `errorPage`: a miss answers the 404 page with a real 404.
          const missing = yield* call(`${unit.base}/nope`);
          expect(missing.status).toEqual(404);
          expect(missing.body).toContain("Custom 404");
        }),
      );

      // Unchanged output: no SSH at all on redeploy.
      const before = ssh.on(host).length;
      yield* addressed(deploy());
      expect(ssh.on(host).length).toEqual(before);

      yield* stack.destroy();
      rmSync(cwd, { recursive: true, force: true });
    }),
  { tags, timeout: 120_000 },
);

// In CI the fixtures are installed (ci.yml "Install the Astro test fixtures"): never skip there,
// so a missing install fails loudly instead of silently skipping (finding Y17).
test.provider.skipIf(mode !== "offline" || (!astroInstalled && !inCi))(
  "Astro SSR: built through the Node target, the deployed archive run with node renders per request",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const site = yield* addressed(
        stack.deploy(
          BetterStack.Cloud.Website.Astro("Ssr", {
            rootDir: ASTRO_FIXTURE,
            env: { GREETING: "hello-from-env" },
          }),
        ),
      );
      const host = site.server!.sshHost;
      const service = site.service!;
      expect(site.url).toEqual(`http://${site.server!.ipv4}:3000`);
      expect(ssh.on(host).map(stepOf)).toContain("health");

      yield* Effect.scoped(
        Effect.gen(function* () {
          const unit = yield* startDeployed(service, host);
          // The Node target's serve entry, the server chunks and the client assets, as built.
          expect(unit.entry).toMatch(/serve-node\.mjs$/);
          expect(unit.files).toContain("client/style.css");
          expect(unit.envFile.GREETING).toEqual("hello-from-env");

          const health = yield* call(`${unit.base}/health`);
          expect(health.status).toEqual(200);
          expect(health.body).toEqual("ok");

          // On-demand rendering: the env is read and the request path rendered at request time.
          const home = yield* call(`${unit.base}/`);
          expect(home.status).toEqual(200);
          expect(home.headers.get("content-type")).toContain("text/html");
          expect(home.body).toContain("Astro SSR fixture");
          expect(home.body).toContain(`<p id="greeting">hello-from-env</p>`);
          expect(home.body).toContain(`<p id="path">/</p>`);

          const css = yield* call(`${unit.base}/style.css`);
          expect(css.status).toEqual(200);
          expect(css.headers.get("content-type")).toEqual("text/css; charset=utf-8");
          expect(css.body).toContain("rebeccapurple");
        }),
      );

      yield* stack.destroy();
    }),
  // One real `astro build` in a child process (cold: tens of seconds on a
  // laptop) plus a deploy and a local run: more than the 120 s default.
  { tags, timeout: 480_000 },
);

// ---------------------------------------------------------------------------
// The examples: the same `Site` programs `examples/cloud-website-*/alchemy.run.ts`
// deploy, deployed here offline and their units run locally.
// ---------------------------------------------------------------------------

test.provider.skipIf(mode !== "offline")(
  "examples/cloud-website-static: deploys, and its unit serves the page",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const site = yield* addressed(stack.deploy(StaticExample));
      expect(site.server!.metadata).toEqual({ example: "cloud-website-static" });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const unit = yield* startDeployed(site.service!, site.server!.sshHost);
          const home = yield* call(`${unit.base}/`);
          expect(home.status).toEqual(200);
          expect(home.body).toContain("Hello from Better Stack Cloud");
          expect((yield* call(`${unit.base}/missing`)).status).toEqual(404);
        }),
      );
      yield* stack.destroy();
    }),
  { tags, timeout: 120_000 },
);

test.provider.skipIf(mode !== "offline" || (!astroExampleInstalled && !inCi))(
  "examples/cloud-website-astro: builds, and its unit renders the greeting per request",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const site = yield* addressed(stack.deploy(AstroExample));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const unit = yield* startDeployed(site.service!, site.server!.sshHost);
          const home = yield* call(`${unit.base}/`);
          expect(home.status).toEqual(200);
          expect(home.body).toContain("<h1>Hello from Astro on Better Stack Cloud!</h1>");
          expect(home.body).toMatch(/<time>\d{4}-\d{2}-\d{2}T/);
        }),
      );
      yield* stack.destroy();
    }),
  // One real `astro build`, as in the fixture test above.
  { tags, timeout: 480_000 },
);
