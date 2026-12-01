import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
/**
 * `Cloud.Website.*` offline: real `stack.deploy` / redeploy / destroy against
 * the mock Cloud API through the real providers, with the fake SSH transport
 * (`harness.ts`) recording what each deploy copies and runs. The framework
 * composites run on a fake `Website.Server` provider (no framework toolchain:
 * it writes the same Node serve entry the deploy targets write), so these
 * tests prove the composite's wiring — which resources, which props, which
 * order — not a framework build. `Website.local.test.ts` builds and runs for
 * real.
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import { formatPlanLines } from "alchemy/Cli/LoggingCli";
import { DnsAdapterNotRegistered } from "alchemy/DNS/Adapter";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { appDirOf } from "../../../src/Cloud/hosted.ts";
import * as BetterStack from "../../../src/index.ts";
import { forFile, mode, providers } from "../../support/index.ts";
import {
  copyFixture,
  FAKE_DNS,
  fakeDns,
  fakeFrameworkBuild,
  fakeZone,
  makeFakeSsh,
  offlineProviders,
  stepOf,
  unpack,
  withAddresses,
  type FakeBuild,
} from "./harness.ts";

const ssh = makeFakeSsh();
const builds: Array<FakeBuild> = [];
const { test } = Test.make({
  providers: offlineProviders(
    providers(),
    ssh.connect,
    Layer.merge(fakeFrameworkBuild(builds), fakeDns),
  ),
});
const run = test.provider.skipIf(mode !== "offline");
const options = { tags: ["provider:betterstack:cloud", "unit"], timeout: 120_000 };

const here = forFile(import.meta.path);
const addressed = withAddresses(here);
const team = { teamId: "t1" };
const FRAMEWORK_FIXTURE = join(import.meta.dir, "fixtures", "framework-app");

const servers = () => here.mock.all("cloud", "server").filter((s) => !s.deleted);
const steps = (host: string | undefined, since = 0) => ssh.on(host).slice(since).map(stepOf);
const writes = () => here.mock.requests().filter((r) => r.method !== "GET").length;

/** The failure a deploy died with: the first defect in its cause. */
const defectOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return undefined;
  return exit.cause.reasons.find(Cause.isDieReason)?.defect;
};

run(
  "Website.Vite with no server: creates an AM1 server and a prebuilt Service; no-op; asset change; destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const rootDir = copyFixture(FRAMEWORK_FIXTURE);
      const deploy = () =>
        stack.deploy(
          BetterStack.Cloud.Website.Vite("Site", {
            rootDir,
            env: { GREETING: "hi", TOKEN: Redacted.make("web-secret") },
            tags: { app: "site" },
            assets: { notFoundHandling: "404-page" },
          }),
        );

      // ---- create -----------------------------------------------------------
      const before = servers().length;
      const site = yield* addressed(deploy());
      expect(servers().length).toEqual(before + 1);
      const server = site.server!;
      const service = site.service!;
      expect(server.serverType).toEqual("AM1");
      expect(server.image).toEqual("ubuntu-26-04");
      expect(server.metadata).toEqual({ app: "site" });
      expect(service.serverId).toEqual(server.id);
      expect(service.port).toEqual(3000);
      expect(site.url).toEqual(`http://${server.ipv4}:3000`);

      // The framework build was asked for Vite's integration and Node target.
      const build = builds.find((b) => b.root === rootDir)!;
      expect(build.framework).toEqual("@alchemy.run/frontend-frameworks/vite");
      expect(build.target).toEqual("@alchemy.run/frontend-frameworks/vite/node");
      expect(build.options).toEqual({ notFoundHandling: "spa", htmlHandling: undefined });

      // The deploy: one SSH session, the prebuilt archive, env, unit, start, /health.
      const host = server.sshHost;
      const unit = service.unitName;
      const appDir = appDirOf(unit);
      expect(steps(host)).toEqual([
        "connect",
        "ssh-ready",
        "tools",
        "node",
        `scp ${appDir}/bundle.zip`,
        `scp ${appDir}/env`,
        "chmod env",
        `scp /etc/systemd/system/${unit}.service`,
        "start",
        "health",
        "close",
      ]);
      const health = ssh.on(host).find((op) => stepOf(op) === "health")!.command!;
      expect(health).toContain("http://127.0.0.1:3000/health");

      // Copied as built (`prebuilt`): the serve entry at its place in dist/, the client assets next to it.
      const { files, appDir: unpacked } = yield* unpack(
        ssh.lastFile(host, `${appDir}/bundle.zip`)!,
      );
      rmSync(unpacked, { recursive: true, force: true });
      expect(files).toEqual([
        "client/about.html",
        "client/assets/app.css",
        "server/serve-node.mjs",
      ]);
      const unitText = new TextDecoder().decode(
        ssh.lastFile(host, `/etc/systemd/system/${unit}.service`),
      );
      expect(unitText).toContain(`ExecStart=/usr/bin/env node ${appDir}/server/serve-node.mjs`);
      const env = new TextDecoder().decode(ssh.lastFile(host, `${appDir}/env`));
      expect(env).toContain(`PORT="3000"`);
      expect(env).toContain(`GREETING="hi"`);
      expect(env).toContain(`TOKEN="web-secret"`);
      expect(JSON.stringify(site)).not.toContain("web-secret");

      // ---- redeploy, nothing changed: no SSH, no API write ------------------
      const opsBefore = ssh.on(host).length;
      const writesBefore = writes();
      const buildsBefore = builds.length;
      const again = yield* addressed(deploy());
      expect(ssh.on(host).length).toEqual(opsBefore);
      expect(writes()).toEqual(writesBefore);
      expect(builds.length).toEqual(buildsBefore);
      expect(again.service!.code.hash).toEqual(service.code.hash);

      // ---- an asset-only change: rebuilt, re-copied, same unit and server ----
      appendFileSync(join(rootDir, "src", "assets", "app.css"), "p { margin: 0; }\n");
      const mark = ssh.on(host).length;
      const changed = yield* addressed(deploy());
      expect(builds.length).toEqual(buildsBefore + 1);
      expect(changed.server!.id).toEqual(server.id);
      expect(changed.service!.unitName).toEqual(unit);
      expect(changed.service!.code.hash).not.toEqual(service.code.hash);
      expect(steps(host, mark)).toContain(`scp ${appDir}/bundle.zip`);
      expect(steps(host, mark)).toContain("start");
      expect(servers().length).toEqual(before + 1);

      // ---- destroy: the unit is removed, then the server --------------------
      const destroyMark = ssh.on(host).length;
      yield* stack.destroy();
      const removed = ssh
        .on(host)
        .slice(destroyMark)
        .map((op) => op.command ?? "")
        .find((c) => c.includes(`disable --now ${unit}.service`));
      expect(removed).toContain(`rm -rf '${appDir}'`);
      expect(servers().map((s) => s.id)).not.toContain(server.id);
      rmSync(rootDir, { recursive: true, force: true });
    }),
  options,
);

run(
  "Website.Astro on an existing server with a firewall: no new server, a rule for port 3000",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const rootDir = copyFixture(FRAMEWORK_FIXTURE);
      const serversBefore = servers().map((s) => s.id);
      const result = yield* addressed(
        stack.deploy(
          Effect.gen(function* () {
            const firewall = yield* BetterStack.Cloud.Firewall("Fw", { ...team });
            const box = yield* BetterStack.Cloud.Server("Box", {
              ...team,
              serverType: "AM1",
              image: "ubuntu-26-04",
              firewallIds: [firewall.id],
            });
            const site = yield* BetterStack.Cloud.Website.Astro("Docs", {
              rootDir,
              server: box,
              firewall,
              astro: { output: "server" },
            });
            return { firewall, box, site };
          }),
        ),
      );
      // The site's Service runs on the given server; the composite made no server of its own.
      expect(result.site.server!.id).toEqual(result.box.id);
      expect(result.site.service!.serverId).toEqual(result.box.id);
      // Only `Box` exists among this test's servers: the composite made none of its own.
      expect(
        servers()
          .filter((s) => !serversBefore.includes(s.id))
          .map((s) => s.id),
      ).toEqual([result.box.id]);
      const build = builds.find((b) => b.root === rootDir)!;
      expect(build.framework).toEqual("@alchemy.run/frontend-frameworks/astro");
      expect(build.target).toEqual("@alchemy.run/frontend-frameworks/astro/node");
      // The port is opened on the firewall.
      // (A new firewall comes with an allow-all outbound rule: only inbound rules matter here.)
      const inbound = () =>
        here.mock
          .all("cloud", "firewall_rule")
          .filter(
            (r) =>
              !r.deleted &&
              r.scope.firewall_id === result.firewall.id &&
              r.attributes.direction === "inbound",
          );
      const rules = inbound();
      expect(
        rules.map((r) => ({
          direction: r.attributes.direction,
          protocol: r.attributes.protocol,
          port: r.attributes.port_from,
        })),
      ).toEqual([{ direction: "inbound", protocol: "tcp", port: 3000 }]);
      yield* stack.destroy();
      expect(inbound()).toEqual([]);
      rmSync(rootDir, { recursive: true, force: true });
    }),
  options,
);

run(
  "domain through a DNS adapter: an A record at the server's IPv4, the URL on the domain",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const rootDir = copyFixture(FRAMEWORK_FIXTURE);
      const site = yield* addressed(
        stack.deploy(
          BetterStack.Cloud.Website.Nuxt("Shop", {
            rootDir,
            domain: { name: "shop.example.com", dns: { type: FAKE_DNS } },
          }),
        ),
      );
      expect(site.url).toEqual("http://shop.example.com:3000");
      expect(fakeZone.get("shop.example.com")).toEqual([site.server!.ipv4]);
      yield* stack.destroy();
      expect(fakeZone.has("shop.example.com")).toBe(false);
      rmSync(rootDir, { recursive: true, force: true });
    }),
  options,
);

run(
  "domain without a DNS adapter fails with WebsiteDomainError before anything is created",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const before = writes();
      const exit = yield* Effect.exit(
        stack.deploy(
          BetterStack.Cloud.Website.SvelteKit("Kit", {
            rootDir: FRAMEWORK_FIXTURE,
            domain: "kit.example.com",
          }),
        ),
      );
      const defect = defectOf(exit);
      expect(defect).toBeInstanceOf(BetterStack.Cloud.Website.WebsiteDomainError);
      expect((defect as BetterStack.Cloud.Website.WebsiteDomainError).domain).toEqual(
        "kit.example.com",
      );
      expect((defect as Error).message).toContain("Cloudflare.DNS.Adapter()");
      expect(writes()).toEqual(before);

      // A `dns` naming an adapter no provider layer registered: Alchemy's own typed error.
      const staticDir = copyFixture(join(import.meta.dir, "fixtures", "static"));
      const unregistered = yield* Effect.exit(
        stack.deploy(
          BetterStack.Cloud.Website.StaticSite("Static", {
            command: "true",
            outdir: "public",
            cwd: staticDir,
            domain: { name: "static.example.com", dns: { type: "Nowhere.DNS" } },
          }),
        ),
      );
      expect(defectOf(unregistered)).toBeInstanceOf(DnsAdapterNotRegistered);
      yield* stack.destroy();
      rmSync(staticDir, { recursive: true, force: true });
    }),
  options,
);

/** Every JSON state row of a stack under `.alchemy/state`. */
const stateRows = (stackName: string, stage: string) => {
  const dir = join(process.cwd(), ".alchemy", "state", stackName, stage);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => readFileSync(join(dir, file), "utf8"));
};
/** `text` with every value inside the state store's `__redacted__` marker removed. */
const outsideRedactedMarkers = (text: string) =>
  JSON.stringify(
    JSON.parse(text, (_key, value) =>
      value !== null && typeof value === "object" && "__redacted__" in value ? "<marker>" : value,
    ),
  );

run(
  "secrets (finding Y8): a Redacted website env value never reaches the plan, state outside the marker, attributes, SSH command lines or the build",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const SECRET = "y8-website-secret-51f0";
      const rootDir = copyFixture(FRAMEWORK_FIXTURE);
      const staticDir = copyFixture(join(import.meta.dir, "fixtures", "static"));
      const sites = (greeting: string) =>
        Effect.gen(function* () {
          const vite = yield* BetterStack.Cloud.Website.Vite("SecretVite", {
            rootDir,
            env: { GREETING: greeting, TOKEN: Redacted.make(SECRET) },
          });
          const server = vite.server!;
          const plain = yield* BetterStack.Cloud.Website.StaticSite("SecretStatic", {
            command: "true",
            outdir: "public",
            cwd: staticDir,
            server,
            env: { GREETING: greeting, TOKEN: Redacted.make(SECRET) },
          });
          return { vite, plain };
        });
      const deployed = yield* addressed(stack.deploy(sites("one")));
      const host = deployed.vite.server!.sshHost;
      // The unit gets it: in its env file, nowhere else on the wire.
      for (const service of [deployed.vite.service!, deployed.plain.service!]) {
        const env = new TextDecoder().decode(
          ssh.lastFile(host, `${appDirOf(service.unitName)}/env`),
        );
        expect(env).toContain(`TOKEN="${SECRET}"`);
      }
      for (const op of ssh.on(host)) expect(op.command ?? "").not.toContain(SECRET);
      // Attributes.
      expect(JSON.stringify(deployed)).not.toContain(SECRET);
      // The deployed build never sees it (secrets are runtime-only).
      const build = builds.filter((b) => b.root === rootDir).at(-1)!;
      expect(build.env).toEqual({ GREETING: "one" });
      // State: only inside the redaction marker.
      const rows = stateRows(stack.name, stack.stage);
      expect(rows.some((row) => row.includes(SECRET))).toBe(true);
      for (const row of rows) expect(outsideRedactedMarkers(row)).not.toContain(SECRET);
      // The detailed plan of a change to both sites.
      const plan = yield* stack.plan(sites("two"));
      const printed = formatPlanLines(plan as never, { detailed: true }).join("\n");
      expect(printed).toContain("GREETING");
      expect(printed).not.toContain(SECRET);
      yield* stack.destroy();
      rmSync(rootDir, { recursive: true, force: true });
      rmSync(staticDir, { recursive: true, force: true });
    }),
  options,
);
