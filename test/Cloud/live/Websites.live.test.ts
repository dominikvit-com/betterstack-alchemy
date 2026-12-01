/**
 * `Cloud.Website.<Framework>` and the container form of `Cloud.Service` on
 * ONE real `AM1` server, one phase per invocation, resumable: a phase that
 * fails for a fixable reason leaves the server (and state) as they are, to
 * fix and re-run the same phase. Only the `destroy` phase destroys.
 *
 * Every site listens on port 3000, so sites take turns: each phase declares
 * at most one site (its own logical id), and the next phase's deploy removes
 * the previous one — which is how removal is checked (unit stopped, unit
 * file and `/opt/<unit>` gone, port 3000 answered by the new site only).
 *
 * Phases (`BETTERSTACK_TEST_WEBSITE_PHASE`), in order:
 *
 * - `server` — the firewall (SSH open), the server. The only phase that may
 *   create a server, and only when state holds none.
 * - `astro` — `Website.Astro` from `test/Cloud/Website/fixtures/astro-ssr`
 *   (copied to `.alchemy/live/`, `node_modules` linked): server-rendered
 *   pages per request, env at runtime, static assets with their content
 *   types, `/health`; then an unchanged redeploy plans no change at all.
 * - `astro-changed` — the page source changed: the redeploy goes live on
 *   the same unit.
 * - `app` — any other framework composite on an app outside the repository:
 *   `BETTERSTACK_TEST_WEBSITE_APP=<Framework>:<absolute dir>` and
 *   `BETTERSTACK_TEST_WEBSITE_CHECKS='[{"path":"/","contains":"…","contentType":"text/html"}, …]'`
 *   (each check: `path`, optional `status` (200), `contains`, `contentType`
 *   prefix). Run it once per framework; each one replaces the previous site.
 * - `container` / `container-changed` — `Cloud.Service` with `context` (a
 *   busybox image built with the local Docker CLI, `fixtures/web-container`)
 *   on port 8080: env reaches the container, a changed image redeploys.
 * - `clear` — no site, no container: both removed from the server.
 * - `destroy` — destroy the stack, then census: nothing named after the
 *   suite left. `status` prints state, facts and the census.
 *
 * ```sh
 * export BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
 *   BETTERSTACK_TEST_CLOUD=1 BETTERSTACK_TEST_CLOUD_SERVER=1 BETTERSTACK_TEST_CLOUD_BILLABLE=1 \
 *   ALCHEMY_TEST_STAGE=web
 * for phase in server astro astro-changed container container-changed clear destroy; do
 *   BETTERSTACK_TEST_WEBSITE_PHASE=$phase bun run test:live test/Cloud/live/Websites.live.test.ts || break
 * done
 * ```
 *
 * Skipped unless live, `BETTERSTACK_TEST_CLOUD_BILLABLE=1` AND the phase
 * variable is set. Facts across phases (server id, address, the last site's
 * unit) are in `.alchemy/live/websites-<stage>.json` (never a key or token).
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { currentFile, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Core from "@alchemy.run/test/Core";
import type * as Plan from "alchemy/Plan";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as BetterStack from "../../../src/index.ts";
import { WaitBudgets } from "../../../src/internal/budget.ts";
import * as Cloud from "../../../src/sdk/services/cloud.ts";
import { enabled, mode, name, providers, sdk } from "../../support/index.ts";
import { LIVE_BUDGETS, liveProbe, stateSummary } from "./shared.ts";

const PHASES = [
  "server",
  "astro",
  "astro-changed",
  "app",
  "conflict",
  "container",
  "container-changed",
  "clear",
  "destroy",
  "status",
  "ssh",
] as const;
type Phase = (typeof PHASES)[number];

const requested = process.env.BETTERSTACK_TEST_WEBSITE_PHASE;
const phase = PHASES.find((p) => p === requested);
if (requested !== undefined && requested !== "" && phase === undefined) {
  throw new Error(`BETTERSTACK_TEST_WEBSITE_PHASE=${requested} is not one of ${PHASES.join(", ")}`);
}
const active = mode === "live" && enabled.cloudBillable && phase !== undefined;

const options: Core.MakeOptions = {
  providers: providers().pipe(
    Layer.provide(
      Layer.succeed(WaitBudgets, {
        ...LIVE_BUDGETS,
        // A framework server's first start on 1 vCPU (and Next.js's `npm install`).
        "BetterStack.Cloud.Service:health": { timeout: "4 minutes", interval: "3 seconds" },
      }),
    ),
  ),
};
const scratch = Core.scratchStack(options, "websites", currentFile());
const { test } = Test.make({ ...options, state: scratch.state });

const SITE_PORT = 3000;
const CONTAINER_PORT = 8080;
const FRAMEWORKS = {
  Astro: BetterStack.Cloud.Website.Astro,
  Foldkit: BetterStack.Cloud.Website.Foldkit,
  Nextjs: BetterStack.Cloud.Website.Nextjs,
  Nuxt: BetterStack.Cloud.Website.Nuxt,
  Octane: BetterStack.Cloud.Website.Octane,
  ReactRouter: BetterStack.Cloud.Website.ReactRouter,
  SolidStart: BetterStack.Cloud.Website.SolidStart,
  SvelteKit: BetterStack.Cloud.Website.SvelteKit,
  TanStackStart: BetterStack.Cloud.Website.TanStackStart,
  Vinext: BetterStack.Cloud.Website.Vinext,
  Vite: BetterStack.Cloud.Website.Vite,
  Vocs: BetterStack.Cloud.Website.Vocs,
  Waku: BetterStack.Cloud.Website.Waku,
} as const;
type Framework = keyof typeof FRAMEWORKS;

// ---------------------------------------------------------------------------
// Working copies and facts (under `.alchemy/live/`, gitignored)
// ---------------------------------------------------------------------------

const liveDir = join(process.cwd(), ".alchemy", "live");
const factsFile = join(liveDir, `websites-${scratch.stage}.json`);

interface Facts {
  readonly serverId: string;
  readonly ipv4: string;
  /** The site or container the last phase left on the server. */
  readonly units?: ReadonlyArray<string>;
  /** The framework site the last phase left on the server (it holds port 3000). */
  readonly site?: { readonly framework: Framework; readonly rootDir: string };
}
const readFacts = (): Facts | undefined =>
  existsSync(factsFile) ? (JSON.parse(readFileSync(factsFile, "utf8")) as Facts) : undefined;
const writeFacts = (facts: Facts) => {
  mkdirSync(liveDir, { recursive: true });
  writeFileSync(factsFile, `${JSON.stringify(facts, null, 2)}\n`);
};

const ASTRO_FIXTURE = new URL("../Website/fixtures/astro-ssr", import.meta.url).pathname;
const CONTAINER_FIXTURE = new URL("../fixtures/web-container", import.meta.url).pathname;

/**
 * The page of the Astro working copy: the fixture's page plus its version
 * and a per-request counter value (two requests, two values: rendered on
 * demand, not prerendered).
 */
const astroPage = (version: "v1" | "v2") =>
  readFileSync(join(ASTRO_FIXTURE, "src", "pages", "index.astro"), "utf8")
    .replace("---\n<html>", "const now = process.hrtime.bigint().toString();\n---\n<html>")
    .replace("</body>", `<p id="version">${version}</p><p id="now">{now}</p></body>`);

/** A FIXED working copy of the Astro fixture, so a re-run sees the same `rootDir`. */
const astroDir = (version: "v1" | "v2") => {
  const dir = join(liveDir, `websites-astro-${scratch.stage}`);
  for (const entry of ["package.json", "astro.config.mjs", "public", "src"]) {
    cpSync(join(ASTRO_FIXTURE, entry), join(dir, entry), { recursive: true });
  }
  if (!existsSync(join(dir, "node_modules"))) {
    symlinkSync(join(ASTRO_FIXTURE, "node_modules"), join(dir, "node_modules"), "dir");
  }
  writeFileSync(join(dir, "src", "pages", "index.astro"), astroPage(version));
  return dir;
};

/** A FIXED copy of the static site fixture (for the port-conflict phase). */
const staticDir = () => {
  const dir = join(liveDir, `websites-static-${scratch.stage}`);
  cpSync(new URL("../Website/fixtures/static", import.meta.url).pathname, dir, { recursive: true });
  return dir;
};

/** A FIXED working copy of the container fixture with the page of `version`. */
const containerDir = (version: "v1" | "v2") => {
  const dir = join(liveDir, `websites-container-${scratch.stage}`);
  rmSync(dir, { recursive: true, force: true });
  cpSync(CONTAINER_FIXTURE, dir, { recursive: true });
  writeFileSync(join(dir, "www", "index.html"), `<h1>container ${version}</h1>\n`);
  return dir;
};

// ---------------------------------------------------------------------------
// The stack
// ---------------------------------------------------------------------------

type Site =
  | { readonly kind: "framework"; readonly framework: Framework; readonly rootDir: string }
  | { readonly kind: "container"; readonly context: string }
  | undefined;

const websitesStack = (site: Site) =>
  Effect.gen(function* () {
    const firewall = yield* BetterStack.Cloud.Firewall("Fw", { name: name("web-fw") });
    const sshRule = yield* BetterStack.Cloud.FirewallRule("FwSsh", {
      firewallId: firewall.id,
      direction: "inbound",
      protocol: "tcp",
      portFrom: 22,
      ipAddresses: ["0.0.0.0/0", "::/0"],
    });
    const server = yield* BetterStack.Cloud.Server("Server", {
      name: name("web-server"),
      serverType: "AM1",
      image: "ubuntu-26-04",
      term: "monthly",
      firewallIds: [firewall.id],
    });
    if (site?.kind === "framework") {
      const website = yield* FRAMEWORKS[site.framework](site.framework, {
        rootDir: site.rootDir,
        server,
        firewall,
        env: { GREETING: "hello-live" },
      });
      return { firewall, sshRule, server, website, container: undefined };
    }
    if (site?.kind === "container") {
      yield* BetterStack.Cloud.FirewallRule("FwContainer", {
        firewallId: firewall.id,
        direction: "inbound",
        protocol: "tcp",
        portFrom: CONTAINER_PORT,
        ipAddresses: ["0.0.0.0/0", "::/0"],
      });
      const container = yield* BetterStack.Cloud.Service("Box", {
        server,
        context: site.context,
        port: CONTAINER_PORT,
        env: { GREETING: "hello-container" },
      });
      return { firewall, sshRule, server, website: undefined, container };
    }
    return { firewall, sshRule, server, website: undefined, container: undefined };
  });

// ---------------------------------------------------------------------------
// Guard rails: this file may create ONE server, in `server`, and never replace it
// ---------------------------------------------------------------------------

class GuardRefused extends Error {}

const SERVER_TYPE = "BetterStack.Cloud.Server";

const planActions = (plan: Plan.Plan) =>
  [
    ...Object.entries(plan.resources),
    ...Object.entries(plan.deletions as Record<string, Plan.Delete | undefined>),
  ].flatMap(([fqn, node]) =>
    node === undefined
      ? []
      : [
          {
            fqn,
            action: node.action as string,
            type:
              (node.resource as { Type?: string } | undefined)?.Type ??
              (node.state as { resourceType?: string } | undefined)?.resourceType,
          },
        ],
  );

const deploy = <A, E, R>(label: string, stack: Effect.Effect<A, E, R>, allowCreate: boolean) =>
  Effect.gen(function* () {
    const plan = yield* scratch.plan(stack);
    const actions = planActions(plan as Plan.Plan);
    yield* Effect.logInfo(
      `[${label}] plan: ${actions.map((a) => `${a.fqn} ${a.action}`).join(", ")}`,
    );
    const bad = actions.filter(
      (a) =>
        a.type === SERVER_TYPE &&
        a.action !== "noop" &&
        a.action !== "update" &&
        !(a.action === "create" && allowCreate),
    );
    if (bad.length > 0) {
      return yield* Effect.fail(
        new GuardRefused(
          `[${label}] refused before deploying: the plan would ${bad.map((a) => `${a.action} ${a.fqn}`).join(", ")}`,
        ),
      );
    }
    return { deployed: yield* scratch.deploy(stack), actions };
  });

const serverRow = stateSummary(scratch).pipe(
  Effect.map((rows) =>
    rows.find((row) => row.type === SERVER_TYPE && row.fqn === "Server" && row.id != null),
  ),
);

/** Later phases: the facts, and state holding the SAME server. */
const resume = (label: string) =>
  Effect.gen(function* () {
    const facts = readFacts();
    const row = yield* serverRow;
    if (facts === undefined || row === undefined || String(row.id) !== facts.serverId) {
      return yield* Effect.fail(
        new GuardRefused(
          `[${label}] refused: run 'server' first with the same ALCHEMY_TEST_STAGE (facts: ${facts?.serverId ?? "none"}, state: ${row?.id ?? "none"})`,
        ),
      );
    }
    return facts;
  });

// ---------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------

interface Answer {
  readonly status: number;
  readonly body: string;
  readonly headers: Headers;
}

/** One GET; retried (≤ 60 s) only while the address refuses or answers 5xx. */
const get = (url: string) =>
  Effect.tryPromise(async () => {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: "manual" });
    const answer: Answer = {
      status: response.status,
      body: await response.text(),
      headers: response.headers,
    };
    if (answer.status >= 500) throw new Error(`${url} answered ${answer.status}: ${answer.body}`);
    return answer;
  }).pipe(Effect.retry({ schedule: Schedule.spaced("3 seconds"), times: 20 }));

/** Fails when port `port` still answers on `ipv4` (connection refused or reset = gone). */
const refuses = (url: string) =>
  Effect.promise(async () => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      return `answered ${response.status}`;
    } catch {
      return "refused";
    }
  });

const ssh = (server: BetterStack.Cloud.SshServerLike, command: string) =>
  liveProbe.ssh(server, command).pipe(Effect.map((r) => r.stdout.trim()));

/** Every unit `units` names is gone from the server: inactive, no unit file, no app dir. */
const unitsGone = (server: BetterStack.Cloud.SshServerLike, units: ReadonlyArray<string>) =>
  Effect.forEach(units, (unit) =>
    Effect.gen(function* () {
      const left = yield* ssh(
        server,
        `systemctl is-active ${unit}.service || true; ls /etc/systemd/system/${unit}.service /opt/${unit} 2>&1 || true; docker ps -a --format '{{.Names}}' 2>/dev/null | grep -x ${unit} || true`,
      );
      expect(left).toContain("inactive");
      expect(left).not.toMatch(new RegExp(`^/etc/systemd/system/${unit}\\.service$`, "m"));
      expect(left).toContain(`/opt/${unit}': No such file or directory`);
      expect(left.split("\n")).not.toContain(unit);
    }),
  );

interface Check {
  readonly path: string;
  readonly status?: number;
  readonly contains?: string;
  readonly contentType?: string;
}

const runChecks = (base: string, checks: ReadonlyArray<Check>) =>
  Effect.forEach(checks, (check) =>
    Effect.gen(function* () {
      const answer = yield* get(`${base}${check.path}`);
      const summary = `${check.path} → ${answer.status} ${answer.headers.get("content-type")} ${answer.body.slice(0, 200).replace(/\s+/g, " ")}`;
      yield* Effect.logInfo(summary);
      expect({ path: check.path, status: answer.status }).toEqual({
        path: check.path,
        status: check.status ?? 200,
      });
      if (check.contentType !== undefined) {
        expect(answer.headers.get("content-type") ?? "").toContain(check.contentType);
      }
      if (check.contains !== undefined) expect(answer.body).toContain(check.contains);
      return summary;
    }),
  );

const census = Effect.gen(function* () {
  const prefix = name("web");
  const servers = yield* sdk(Stream.runCollect(Cloud.listServer.items({})));
  const firewalls = yield* sdk(Stream.runCollect(Cloud.listFirewall.items({})));
  const keys = yield* sdk(Stream.runCollect(Cloud.listSshKey.items({})));
  return {
    servers: Array.from(servers)
      .filter((s) => s.status !== "destroyed" && s.status !== "terminated")
      .filter((s) => (s.name ?? "").startsWith(prefix))
      .map((s) => ({ id: String(s.id), name: s.name, status: s.status })),
    firewalls: Array.from(firewalls)
      .filter((f) => (f.name ?? "").startsWith(prefix))
      .map((f) => ({ id: String(f.id), name: f.name })),
    deployKeys: Array.from(keys)
      .map((k) => k.slug ?? "")
      .filter((slug) => slug.includes(scratch.stage) && slug.includes("deploy")),
  };
});

// ---------------------------------------------------------------------------
// The phases
// ---------------------------------------------------------------------------

const siteChecks = (
  label: string,
  site: Site & { kind: "framework" },
  checks: ReadonlyArray<Check>,
) =>
  Effect.gen(function* () {
    let facts = yield* resume(label);
    if (facts.site !== undefined && facts.site.framework !== site.framework) {
      // Port 3000 is the previous site's until it is gone: remove it in a deploy of its own
      // (in ONE deploy the engine creates the new site before it deletes the old one).
      const { deployed: cleared } = yield* deploy(
        `${label}: remove ${facts.site.framework}`,
        websitesStack(undefined),
        false,
      );
      yield* unitsGone(cleared.server, facts.units ?? []);
      expect(yield* refuses(`http://${facts.ipv4}:${SITE_PORT}/`)).toEqual("refused");
      facts = { serverId: facts.serverId, ipv4: facts.ipv4, units: [] };
      writeFacts(facts);
    }
    const { deployed } = yield* deploy(label, websitesStack(site), false);
    const website = deployed.website!;
    expect(deployed.server.id).toEqual(facts.serverId);
    expect(website.server!.id).toEqual(facts.serverId);
    expect(website.service!.serverId).toEqual(facts.serverId);
    expect(website.url).toEqual(`http://${facts.ipv4}:${SITE_PORT}`);
    const unit = website.service!.unitName;
    expect(yield* ssh(deployed.server, `systemctl is-active ${unit}.service`)).toEqual("active");
    // The previous phase's unit (another site, the container) is gone.
    yield* unitsGone(
      deployed.server,
      (facts.units ?? []).filter((u) => u !== unit),
    );
    const answers = yield* runChecks(website.url as string, [
      { path: "/health", contains: "ok" },
      ...checks,
    ]);
    writeFacts({
      ...facts,
      units: [unit],
      site: { framework: site.framework, rootDir: site.rootDir },
    });
    return { deployed, unit, answers };
  });

const astroChecks = (version: "v1" | "v2"): ReadonlyArray<Check> => [
  { path: "/", contains: "Astro SSR fixture", contentType: "text/html" },
  { path: "/", contains: `<p id="greeting">hello-live</p>` },
  { path: "/", contains: `<p id="version">${version}</p>` },
  { path: "/style.css", contentType: "text/css" },
];

const runPhase = (current: Phase) =>
  Effect.gen(function* () {
    switch (current) {
      case "server": {
        const facts = readFacts();
        const row = yield* serverRow;
        if (facts !== undefined && (row === undefined || String(row.id) !== facts.serverId)) {
          return yield* Effect.fail(
            new GuardRefused(`[server] refused: facts record ${facts.serverId}, state ${row?.id}`),
          );
        }
        if (row === undefined && (yield* census).servers.length > 0) {
          return yield* Effect.fail(
            new GuardRefused(`[server] refused: the account already holds a server of this suite`),
          );
        }
        const { deployed } = yield* deploy("server", websitesStack(undefined), row === undefined);
        const server = deployed.server;
        expect(server.ipv4).toEqual(expect.any(String));
        expect(yield* ssh(server, "whoami")).toEqual("root");
        const arch = yield* ssh(server, "uname -m; nproc; free -m | awk '/^Mem:/ {print $2}'");
        yield* Effect.logInfo(`[server] ${server.id} ${server.ipv4}: ${arch.replace(/\n/g, " ")}`);
        writeFacts({ serverId: String(server.id), ipv4: server.ipv4!, units: facts?.units });
        return;
      }
      case "astro":
      case "astro-changed": {
        const version = current === "astro" ? "v1" : "v2";
        const site = { kind: "framework", framework: "Astro", rootDir: astroDir(version) } as const;
        const before = current === "astro-changed" ? readFacts()?.units : undefined;
        const { deployed, unit } = yield* siteChecks(current, site, astroChecks(version));
        if (before !== undefined) expect([unit]).toEqual(before);
        // On demand: each request renders the page again.
        const now = (body: string) => /<p id="now">(\d+)<\/p>/.exec(body)?.[1];
        const first = now((yield* get(`${deployed.website!.url}/`)).body);
        const second = now((yield* get(`${deployed.website!.url}/`)).body);
        expect(first).toEqual(expect.any(String));
        expect(second).not.toEqual(first);
        // A route the app doesn't have: Astro's own 404 page.
        const missing = yield* get(`${deployed.website!.url}/no/such/page`);
        expect(missing.status).toEqual(404);
        // An unchanged redeploy plans nothing (no build, no SSH).
        const again = planActions((yield* scratch.plan(websitesStack(site))) as Plan.Plan);
        expect(again.filter((a) => a.action !== "noop")).toEqual([]);
        return;
      }
      case "app": {
        const spec = process.env.BETTERSTACK_TEST_WEBSITE_APP ?? "";
        const [framework, rootDir] = [
          spec.slice(0, spec.indexOf(":")),
          spec.slice(spec.indexOf(":") + 1),
        ];
        if (!(framework in FRAMEWORKS) || !existsSync(rootDir)) {
          return yield* Effect.fail(
            new Error(`BETTERSTACK_TEST_WEBSITE_APP=<Framework>:<dir> (got '${spec}')`),
          );
        }
        const checks = JSON.parse(process.env.BETTERSTACK_TEST_WEBSITE_CHECKS ?? "[]") as Check[];
        const site = { kind: "framework", framework: framework as Framework, rootDir } as const;
        yield* siteChecks(`app ${framework}`, site, checks);
        const again = planActions((yield* scratch.plan(websitesStack(site))) as Plan.Plan);
        expect(again.filter((a) => a.action !== "noop")).toEqual([]);
        return;
      }
      case "conflict": {
        // A second site on the port the current one holds: the deploy must fail, fast, naming
        // the holder (before the fix the health gate took the OLD site's /health for the new
        // unit's, seen live 2026-12-01). Then a deploy without it removes the failed unit.
        const facts = yield* resume("conflict");
        if (facts.site === undefined) {
          return yield* Effect.fail(
            new GuardRefused("[conflict] needs a site on the server first"),
          );
        }
        const current = { kind: "framework", ...facts.site } as const;
        const withSecond = websitesStack(current).pipe(
          Effect.tap((infra) =>
            BetterStack.Cloud.Website.StaticSite("Second", {
              command: "true",
              outdir: "public",
              cwd: staticDir(),
              server: infra.server,
            }),
          ),
        );
        const started = Date.now();
        const failed = yield* Effect.flip(deploy("conflict", withSecond, false));
        const seconds = Math.round((Date.now() - started) / 1000);
        const message = String((failed as { message?: string }).message ?? failed);
        yield* Effect.logInfo(`[conflict] failed after ${seconds}s: ${message.slice(0, 600)}`);
        expect((failed as { _tag?: string })._tag).toEqual("ServiceNotHealthy");
        expect(message).toContain("port 3000 is held by another process, not by this unit");
        expect(message).toContain(`/${facts.units![0]}.service`);
        const { deployed } = yield* deploy(
          "conflict: back to one site",
          websitesStack(current),
          false,
        );
        const left = yield* ssh(
          deployed.server,
          "ls /etc/systemd/system | grep -c '^cloud-live-websites' || true",
        );
        expect(left).toEqual("1");
        yield* runChecks(`http://${facts.ipv4}:${SITE_PORT}`, [
          { path: "/health", contains: "ok" },
        ]);
        expect(
          yield* ssh(deployed.server, `systemctl is-active ${facts.units![0]}.service`),
        ).toEqual("active");
        return;
      }
      case "container":
      case "container-changed": {
        const version = current === "container" ? "v1" : "v2";
        const facts = yield* resume(current);
        const site = { kind: "container", context: containerDir(version) } as const;
        const { deployed } = yield* deploy(current, websitesStack(site), false);
        const box = deployed.container!;
        expect(box.serverId).toEqual(facts.serverId);
        expect(box.url).toEqual(`http://${facts.ipv4}:${CONTAINER_PORT}`);
        expect(yield* ssh(deployed.server, `systemctl is-active ${box.unitName}.service`)).toEqual(
          "active",
        );
        expect(
          yield* ssh(
            deployed.server,
            `docker ps --filter name=^${box.unitName}$ --format '{{.Names}}'`,
          ),
        ).toEqual(box.unitName);
        yield* unitsGone(
          deployed.server,
          (facts.units ?? []).filter((u) => u !== box.unitName),
        );
        yield* runChecks(box.url!, [
          { path: "/", contains: `container ${version}`, contentType: "text/html" },
          { path: "/greeting.txt", contains: "hello-container" },
          { path: "/health", contains: "ok" },
        ]);
        writeFacts({ serverId: facts.serverId, ipv4: facts.ipv4, units: [box.unitName] });
        const again = planActions((yield* scratch.plan(websitesStack(site))) as Plan.Plan);
        expect(again.filter((a) => a.action !== "noop")).toEqual([]);
        return;
      }
      case "clear": {
        const facts = yield* resume("clear");
        const { deployed } = yield* deploy("clear", websitesStack(undefined), false);
        yield* unitsGone(deployed.server, facts.units ?? []);
        expect(yield* refuses(`http://${facts.ipv4}:${SITE_PORT}/`)).toEqual("refused");
        expect(yield* refuses(`http://${facts.ipv4}:${CONTAINER_PORT}/`)).toEqual("refused");
        writeFacts({ serverId: facts.serverId, ipv4: facts.ipv4, units: [] });
        return;
      }
      case "destroy": {
        yield* scratch.destroy();
        expect(yield* stateSummary(scratch)).toEqual([]);
        const left = yield* census;
        yield* Effect.logInfo(`[destroy] census: ${JSON.stringify(left)}`);
        expect(left.servers).toEqual([]);
        expect(left.firewalls).toEqual([]);
        rmSync(factsFile, { force: true });
        return;
      }
      case "ssh": {
        // Debugging: run BETTERSTACK_TEST_WEBSITE_SSH on the server as root, print the output.
        yield* resume("ssh");
        const row = (yield* scratch.plan(websitesStack(undefined))) as Plan.Plan;
        const server = (
          row.resources.Server as { state?: { attr?: BetterStack.Cloud.SshServerLike } }
        ).state?.attr;
        yield* Effect.logInfo(
          `[ssh]\n${yield* ssh(server!, process.env.BETTERSTACK_TEST_WEBSITE_SSH ?? "true")}`,
        );
        return;
      }
      case "status": {
        const text = JSON.stringify(
          {
            facts: readFacts() ?? null,
            state: yield* stateSummary(scratch),
            account: yield* census,
          },
          null,
          2,
        );
        console.log(text);
        return;
      }
    }
  });

const TIMEOUT: Record<Phase, number> = {
  server: 40 * 60_000,
  astro: 20 * 60_000,
  "astro-changed": 15 * 60_000,
  app: 25 * 60_000,
  conflict: 15 * 60_000,
  container: 25 * 60_000,
  "container-changed": 15 * 60_000,
  clear: 10 * 60_000,
  destroy: 30 * 60_000,
  status: 5 * 60_000,
  ssh: 5 * 60_000,
};

test.skipIf(!active)(
  `websites on one server: ${phase ?? "(BETTERSTACK_TEST_WEBSITE_PHASE unset)"}`,
  // Like `test.provider`, but without its `stack.destroy()` on the way out.
  Core.withProviders(runPhase(phase ?? "status"), options, scratch.name),
  {
    tags: ["provider:betterstack:cloud", "live"],
    timeout: TIMEOUT[phase ?? "status"],
  },
);
