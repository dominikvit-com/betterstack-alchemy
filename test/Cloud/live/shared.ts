/**
 * The ONE live server, shared by the all-in-one suite
 * (`SharedServer.live.test.ts`) and the resumable, phase-per-invocation suite
 * (`SharedServer.resumable.live.test.ts`), and proven offline by
 * `SharedServer.resumable.offline.test.ts`.
 *
 * What lives here:
 *
 * - the stack, per phase: {@link sharedServerStack} (+ {@link sharedServices},
 *   {@link sharedWebsite}), and {@link phaseStack} naming each phase's
 *   configuration;
 * - each phase's assertions: `check*` (split into SDK/attribute checks, which
 *   also run against the mock, and host checks over real SSH and HTTP, which
 *   run only live);
 * - the resumable machinery: {@link runPhase} (guard rails, the JSON hand-off
 *   in `.alchemy/live/`, status, destroy + census) and {@link phaseProgram}
 *   (a phase as a test body that never destroys).
 *
 * Budget: ONE `AM1` server creation for the whole project. Every phase after
 * `base` refuses to run when its plan would create, replace or delete a
 * `BetterStack.Cloud.Server`; `base` refuses when the account already holds a
 * server its state doesn't, or when this stage's server was already destroyed.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect } from "@alchemy.run/test";
import * as Core from "@alchemy.run/test/Core";
import type * as Input from "alchemy/Input";
import type * as Plan from "alchemy/Plan";
import * as State from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as BetterStack from "../../../src/index.ts";
import type { WaitBudgets } from "../../../src/internal/budget.ts";
import type { BetterStackOpContext } from "../../../src/sdk/protocol.ts";
import * as Cloud from "../../../src/sdk/services/cloud.ts";
import { mode, name } from "../../support/index.ts";

// ---------------------------------------------------------------------------
// The stack
// ---------------------------------------------------------------------------

/** Which configuration of the shared server stack to deploy. */
export type SharedServerPhase = "base" | "changed" | "restored";

/** Everything the shared stack creates, as resolved attributes. */
export interface SharedServerInfra {
  readonly key: BetterStack.Cloud.SshKey;
  readonly network: BetterStack.Cloud.Network;
  readonly network2: BetterStack.Cloud.Network;
  readonly firewall: BetterStack.Cloud.Firewall;
  readonly sshRule: BetterStack.Cloud.FirewallRule;
  readonly group: BetterStack.Cloud.PlacementGroup;
  readonly server: BetterStack.Cloud.Server;
  readonly volume: BetterStack.Cloud.Volume;
  readonly privateIp: BetterStack.Cloud.ServerPrivateIp;
}

// A real key, unrelated to the deploy key: proves `sshKeys` attaches the user's keys too.
const USER_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKTuL0S2HntAcPP0bkwM17XWpQq5Wmj1zdOoArNW49KI alchemy-test-1";

/** The mock needs a team on Cloud creates; the live API takes the token's. */
const team = mode === "offline" ? { teamId: "t1" } : {};

/** The suite's name prefix: everything it creates is named `name("shared-…")`. */
export const SUITE_PREFIX = () => name("shared");

/**
 * The shared stack, in one of its phases. Every phase keeps the SAME
 * server (explicit `name`, same image, type and create-only props): only
 * in-place changes between phases. `serverOverrides` exists only so the
 * offline proof can make a phase that WOULD replace the server.
 *
 * `onServer` runs inside the same deploy, after the server exists; its
 * result comes back as `extra`.
 */
export const sharedServerStack = <A = undefined, E = never, R = never>(
  phase: SharedServerPhase,
  onServer?: (infra: SharedServerInfra) => Effect.Effect<A, E, R>,
  serverOverrides: Partial<BetterStack.Cloud.ServerProps> = {},
) =>
  Effect.gen(function* () {
    const key = yield* BetterStack.Cloud.SshKey("UserKey", {
      ...team,
      slug: name("shared-user-key"),
      publicKey: USER_KEY,
    });
    const network = yield* BetterStack.Cloud.Network("Net", {
      ...team,
      name: name("shared-net"),
      ipPrefix: "10.91.0.0",
      ipPrefixLength: 24,
    });
    const network2 = yield* BetterStack.Cloud.Network("Net2", {
      ...team,
      name: name("shared-net-2"),
      ipPrefix: "10.92.0.0",
      ipPrefixLength: 24,
    });
    const firewall = yield* BetterStack.Cloud.Firewall("Fw", { ...team, name: name("shared-fw") });
    // SSH must stay reachable from the deploying machine while the firewall is attached.
    const sshRule = yield* BetterStack.Cloud.FirewallRule("FwSsh", {
      firewallId: firewall.id,
      direction: "inbound",
      protocol: "tcp",
      portFrom: 22,
      ipAddresses: ["0.0.0.0/0", "::/0"],
    });
    const group = yield* BetterStack.Cloud.PlacementGroup("Group", {
      ...team,
      name: name("shared-group"),
      placementType: "spread",
    });
    const server = yield* BetterStack.Cloud.Server("Server", {
      ...team,
      name: phase === "changed" ? name("shared-server-renamed") : name("shared-server"),
      serverType: "AM1",
      image: "ubuntu-26-04",
      term: "monthly",
      sshKeys: [key.slug],
      placementGroupId: group.id,
      networkIds: phase === "changed" ? [network.id, network2.id] : [network.id],
      firewallIds: phase === "changed" ? [] : [firewall.id],
      metadata: phase === "changed" ? { suite: "shared", phase: "changed" } : { suite: "shared" },
      ...serverOverrides,
    });
    const volume = yield* BetterStack.Cloud.Volume("Volume", {
      name: name("shared-volume"),
      serverId: phase === "changed" ? null : server.id,
      sizeGb: phase === "base" ? 1 : 2,
      format: "ext4",
      autoMount: true,
    });
    const privateIp = yield* BetterStack.Cloud.ServerPrivateIp("PrivateIp", {
      serverId: server.id,
      networkId: network.id,
      ipAddress: "10.91.0.10",
    });
    const infra: SharedServerInfra = {
      key,
      network,
      network2,
      firewall,
      sshRule,
      group,
      server,
      volume,
      privateIp,
    };
    const extra = onServer === undefined ? undefined : yield* onServer(infra);
    return { ...infra, extra };
  });

export const SERVICE_PORT = 3000;
export const MOUNT_PATH = "/mnt/alchemy-live";
const fixture = (file: string) => new URL(`../fixtures/service/${file}`, import.meta.url).href;

/** What the services part of the shared stack deploys. */
export interface SharedServicesPhase {
  /** `v1` runs `api.ts`, `v2` runs `api-v2.ts` (new code) with a new greeting (new env). */
  readonly version: "v1" | "v2";
  /** Mount the suite's volume into the Api at {@link MOUNT_PATH}. */
  readonly mount: boolean;
}

/**
 * The Service part of the shared stack, run through `onServer` so the SAME
 * deploy puts it on the ONE server: a firewall rule for the Api's port on
 * the suite's firewall, an HTTP Service (the `api.ts` / `api-v2.ts` fixture,
 * inline form so it targets `infra.server`) and a background Service (the
 * `worker.ts` fixture).
 */
export const sharedServices = (phase: SharedServicesPhase) => (infra: SharedServerInfra) =>
  Effect.gen(function* () {
    const apiRule = yield* BetterStack.Cloud.FirewallRule("FwApi", {
      firewallId: infra.firewall.id,
      direction: "inbound",
      protocol: "tcp",
      portFrom: SERVICE_PORT,
      ipAddresses: ["0.0.0.0/0", "::/0"],
    });
    const impl = phase.mount
      ? Effect.gen(function* () {
          yield* BetterStack.Cloud.MountVolume(infra.volume, { path: MOUNT_PATH });
        }).pipe(Effect.provide(BetterStack.Cloud.MountVolumeLive))
      : Effect.void;
    const api = yield* BetterStack.Cloud.Service(
      "LiveApi",
      {
        server: infra.server,
        main: fixture(phase.version === "v1" ? "api.ts" : "api-v2.ts"),
        port: SERVICE_PORT,
        env: {
          GREETING: `hello-${phase.version}`,
          API_SECRET: Redacted.make("live-secret"),
          ...(phase.mount ? { READ_FILE: `${MOUNT_PATH}/probe.txt` } : {}),
        },
      },
      impl,
    );
    const worker = yield* BetterStack.Cloud.Service(
      "LiveWorker",
      {
        server: infra.server,
        main: fixture("worker.ts"),
        env: { MARKER_FILE: "/var/tmp/alchemy-live-worker" },
      },
      Effect.void,
    );
    return { apiRule, api, worker };
  });

/**
 * The website part of the shared stack (through `onServer`, so it lands on
 * the ONE server): `Cloud.Website.StaticSite` serving a copy of
 * `test/Cloud/Website/fixtures/static` (`cwd`) with `server` and `firewall`
 * set, so the composite creates no server and opens port 3000 on the suite's
 * firewall. Websites listen on 3000 like the Api Service, so this phase runs
 * after the Services are removed.
 */
export const sharedWebsite = (cwd: string) => (infra: SharedServerInfra) =>
  Effect.gen(function* () {
    const site = yield* BetterStack.Cloud.Website.StaticSite("LiveSite", {
      command: "true",
      outdir: "public",
      cwd,
      server: infra.server,
      firewall: infra.firewall,
      errorPage: "404.html",
    });
    return { site };
  });

/**
 * A FIXED copy of the static fixture for the website phase (under
 * `.alchemy/`, gitignored), so re-running the phase sees the same `cwd` and
 * is a no-op deploy.
 */
export const siteDirFor = (stage: string) => {
  const dir = join(process.cwd(), ".alchemy", "live", `site-${stage}`);
  mkdirSync(dir, { recursive: true });
  cpSync(new URL("../Website/fixtures/static", import.meta.url).pathname, dir, {
    recursive: true,
  });
  return dir;
};

/** The phases that deploy, each with its configuration of the shared stack. */
export type DeployPhase = "base" | "changed" | "restored" | "services-removed" | "website";

/** Every phase of the resumable suite. */
export type ResumablePhase = DeployPhase | "destroy" | "status";

export const RESUMABLE_PHASES: ReadonlyArray<ResumablePhase> = [
  "base",
  "changed",
  "restored",
  "services-removed",
  "website",
  "destroy",
  "status",
];

/** Each deploy phase's stack (the same configurations the all-in-one suite deploys in order). */
export const phaseStack = {
  base: (overrides?: Partial<BetterStack.Cloud.ServerProps>) =>
    sharedServerStack("base", sharedServices({ version: "v1", mount: false }), overrides),
  changed: (overrides?: Partial<BetterStack.Cloud.ServerProps>) =>
    sharedServerStack("changed", sharedServices({ version: "v2", mount: false }), overrides),
  restored: (overrides?: Partial<BetterStack.Cloud.ServerProps>) =>
    sharedServerStack("restored", sharedServices({ version: "v2", mount: true }), overrides),
  "services-removed": (overrides?: Partial<BetterStack.Cloud.ServerProps>) =>
    sharedServerStack("restored", undefined, overrides),
  website: (siteDir: string, overrides?: Partial<BetterStack.Cloud.ServerProps>) =>
    sharedServerStack("restored", sharedWebsite(siteDir), overrides),
};

// ---------------------------------------------------------------------------
// What the checks need: the SDK, and (live) the server and its ports
// ---------------------------------------------------------------------------

/** Runs an SDK effect with the suite's credentials (`support`'s `sdk`, or `forFile(...).sdk`). */
export type Sdk = <A, E>(effect: Effect.Effect<A, E, BetterStackOpContext>) => Effect.Effect<A, E>;

/** Reaches the server: SSH as root with the deploy key, HTTP on its public address. */
export interface Probe {
  readonly ssh: (
    server: BetterStack.Cloud.SshServerLike,
    command: string,
  ) => Effect.Effect<{ readonly stdout: string }, unknown, any>;
  readonly get: (
    url: string,
  ) => Effect.Effect<{ readonly body: string; readonly headers: Headers }, unknown>;
}

/** The real probe: `ssh` with the deploy key, `fetch` until 200 (≤ 60 s). */
export const liveProbe: Probe = {
  ssh: (server, command) =>
    Effect.acquireUseRelease(
      BetterStack.Cloud.sshClientForServer(server),
      (session) => session.exec(command),
      (session) => session.close,
    ),
  get: (url) =>
    Effect.tryPromise(async () => {
      const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      if (response.status !== 200) throw new Error(`${url} answered ${response.status}`);
      return { body: await response.text(), headers: response.headers };
    }).pipe(Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 30 })),
};

/**
 * Wait budgets for the live runs, injected through `WaitBudgets`: a first
 * boot of an `AM1` (1 vCPU, 1 GiB) gets 3 minutes for the health gate.
 */
export const LIVE_BUDGETS: WaitBudgets = {
  "BetterStack.Cloud.Service:health": { timeout: "3 minutes", interval: "3 seconds" },
};

export interface CheckContext {
  readonly sdk: Sdk;
  /** `undefined`: skip what needs the real server (offline). */
  readonly probe: Probe | undefined;
}

const getServer = (sdk: Sdk, id: string) =>
  sdk(Cloud.getServer({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));
const getVolume = (sdk: Sdk, id: string) =>
  sdk(Cloud.getVolume({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));
const isGoneServer = (s: Cloud.Server | undefined) =>
  s === undefined || s.status === "destroyed" || s.status === "terminated";

/** `metadata` without the stack's `alchemy` ownership marker. */
const userMetadata = (metadata: Record<string, string | undefined> | undefined) => {
  const { alchemy: _, ...rest } = metadata ?? {};
  return rest;
};

// ---------------------------------------------------------------------------
// Cross-phase facts (the JSON hand-off): ids and names only, never a secret
// ---------------------------------------------------------------------------

/** What `base` records for the later phases. Ids and names only: no key, no token. */
export interface SharedFacts {
  readonly version: 1;
  readonly stack: string;
  readonly stage: string;
  readonly serverId: string;
  readonly serverName: string;
  readonly ipv4: string | undefined;
  readonly sshHost: string | undefined;
  readonly volumeId: string;
  readonly deployKeySlug: string | undefined;
  readonly userKeySlug: string;
  readonly networkId: string;
  readonly network2Id: string;
  readonly firewallId: string;
  readonly groupId: string;
  readonly apiUnit: string;
  readonly workerUnit: string;
  readonly apiUrl: string | undefined;
  readonly apiCodeHashV1: string;
  readonly recordedAt: string;
}

/** Where a stage's facts live (`.alchemy/` is gitignored). */
export const factsFileFor = (stage: string, root = join(process.cwd(), ".alchemy", "live")) =>
  join(root, `shared-server-${stage}.json`);

/** Written by `destroy`: this stage's one server was spent; `base` refuses afterwards. */
export const tombstoneFileFor = (factsFile: string) =>
  factsFile.replace(/\.json$/, ".destroyed.json");

export const readFacts = (file: string): SharedFacts | undefined =>
  existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as SharedFacts) : undefined;

const writeJson = (file: string, value: unknown) => {
  mkdirSync(dirname(file), { recursive: true });
  const text = `${JSON.stringify(value, null, 2)}\n`;
  // Belt and braces: never put a private key or a token on disk.
  if (/PRIVATE KEY|live-secret/.test(text))
    throw new Error(`refusing to write a secret to ${file}`);
  writeFileSync(file, text);
};

/** A phase that needs `base`'s facts and doesn't find them. */
export class MissingFacts extends Error {
  readonly _tag = "MissingFacts";
}
/** A guard rail stopped a phase before it changed anything. */
export class GuardRefused extends Error {
  readonly _tag = "GuardRefused";
}

const requireFacts = (file: string, phase: string) =>
  Effect.suspend(() => {
    const facts = readFacts(file);
    return facts === undefined
      ? Effect.fail(
          new MissingFacts(
            `phase '${phase}' needs the facts the 'base' phase records in ${file}, and there are none. Run BETTERSTACK_TEST_SERVER_PHASE=base first (or status, to see where things stand).`,
          ),
        )
      : Effect.succeed(facts);
  });

// ---------------------------------------------------------------------------
// The checks of each phase
// ---------------------------------------------------------------------------

/** What `stack.deploy(phaseStack[P](...))` resolves to. */
type Deployed<P extends keyof typeof phaseStack> = Input.Input.Resolve<
  Effect.Success<ReturnType<(typeof phaseStack)[P]>>
>;

/** `base`: the server, its attachments, the Services. Returns the facts to record. */
export const checkBase = (
  ctx: CheckContext,
  base: Deployed<"base">,
  meta: { stack: string; stage: string },
) =>
  Effect.gen(function* () {
    const { sdk, probe } = ctx;
    const server = base.server;
    expect(server.status).toEqual("running");
    expect(server.serverType).toEqual("AM1");
    expect(server.term).toEqual("monthly");
    expect(server.sshHost).toEqual(expect.any(String));
    expect(server.ipv4 ?? server.ipv6).toEqual(server.sshHost);
    expect(Redacted.isRedacted(server.privateKey)).toBe(true);
    // The host key was generated here and installed by the bootstrap: every login requires it.
    expect(server.hostKeyTrust).toEqual("pinned");
    expect(server.hostPublicKey).toMatch(/^ssh-ed25519 /);
    expect([...server.sshKeys].sort()).toEqual([base.key.slug, server.deployKeySlug!].sort());
    expect(server.networkIds).toEqual([base.network.id]);
    expect(server.firewallIds).toEqual([base.firewall.id]);
    expect(server.placementGroupId).toEqual(base.group.id);

    const live = yield* getServer(sdk, server.id);
    expect(live?.status).toEqual("running");
    expect(live?.term).toEqual("monthly");
    expect(live?.serverType).toEqual("AM1");
    expect(live?.firewallIds).toEqual([base.firewall.id]);
    expect((yield* sdk(Cloud.getSshKey({ slug: server.deployKeySlug! }))).publicKey).toEqual(
      server.deployPublicKey,
    );
    expect(base.volume.status).toEqual("attached");
    expect((yield* getVolume(sdk, base.volume.id))?.serverId).toEqual(server.id);
    const privateIps = yield* sdk(
      Stream.runCollect(Cloud.listServerPrivateIp.items({ serverId: server.id })),
    );
    expect(Array.from(privateIps).map((ip) => ip.ipAddress)).toContain("10.91.0.10");

    const api = base.extra!.api;
    const worker = base.extra!.worker;
    expect(api.serverId).toEqual(server.id);
    expect(api.url).toEqual(`http://${server.ipv4}:${SERVICE_PORT}`);
    expect(worker.serverId).toEqual(server.id);
    expect(worker.unitName).not.toEqual(api.unitName);

    if (probe !== undefined) {
      // SSH readiness: the deploy already proved it; log in again and look around.
      expect((yield* probe.ssh(server, "whoami")).stdout.trim()).toEqual("root");
      expect((yield* probe.ssh(server, "ip -o addr show")).stdout).toContain("10.91.0.10");
      // 1 GiB of RAM: what the box has left with both Services running.
      const memory = yield* probe.ssh(server, "free -m | awk '/^Mem:/ { print $7 }'");
      expect(Number(memory.stdout.trim())).toBeGreaterThan(150);
      const v1 = JSON.parse((yield* probe.get(`${api.url}/`)).body) as Record<string, unknown>;
      expect(v1.greeting).toEqual("hello-v1");
      expect(v1.version).toEqual("v1");
      expect(v1.secretLength).toEqual("live-secret".length);
      expect((yield* probe.get(`${api.url}/health`)).body).toEqual(`{"ok":true}`);
      expect(
        (yield* probe.ssh(server, `systemctl is-active ${worker.unitName}.service`)).stdout.trim(),
      ).toEqual("active");
      const journal = yield* probe.ssh(
        server,
        `journalctl -u ${worker.unitName}.service -n 50 --no-pager`,
      );
      expect(journal.stdout).toContain("worker tick");
      // The env file holds the secret, root-only.
      const envMode = yield* probe.ssh(server, `stat -c %a /opt/${api.unitName}/env`);
      expect(envMode.stdout.trim()).toEqual("600");
      // The unit stops gracefully within systemd's budget.
      const unit = yield* probe.ssh(
        server,
        `systemctl show ${api.unitName}.service -p TimeoutStopUSec --value`,
      );
      expect(unit.stdout.trim()).toEqual("30s");
    }

    return {
      version: 1,
      stack: meta.stack,
      stage: meta.stage,
      serverId: server.id,
      serverName: server.name,
      ipv4: server.ipv4,
      sshHost: server.sshHost,
      volumeId: base.volume.id,
      deployKeySlug: server.deployKeySlug,
      userKeySlug: base.key.slug,
      networkId: base.network.id,
      network2Id: base.network2.id,
      firewallId: base.firewall.id,
      groupId: base.group.id,
      apiUnit: api.unitName,
      workerUnit: worker.unitName,
      apiUrl: api.url,
      apiCodeHashV1: api.code.hash,
      recordedAt: new Date().toISOString(),
    } satisfies SharedFacts;
  });

/** `changed`: rename, tags, network2 attached, firewall detached, volume grown and detached; new code + env. */
export const checkChanged = (ctx: CheckContext, changed: Deployed<"changed">, facts: SharedFacts) =>
  Effect.gen(function* () {
    const { sdk, probe } = ctx;
    expect(changed.server.id).toEqual(facts.serverId);
    expect(changed.server.name).toEqual(name("shared-server-renamed"));
    const afterChange = yield* getServer(sdk, facts.serverId);
    expect(afterChange?.name).toEqual(name("shared-server-renamed"));
    expect(userMetadata(afterChange?.metadata)).toEqual({ suite: "shared", phase: "changed" });
    expect([...(afterChange?.networkIds ?? [])].sort()).toEqual(
      [facts.networkId, facts.network2Id].sort(),
    );
    expect(afterChange?.firewallIds).toEqual([]);
    expect(changed.volume.id).toEqual(facts.volumeId);
    expect(changed.volume.sizeGb).toEqual(2);
    const detached = yield* getVolume(sdk, facts.volumeId);
    expect(detached?.status).toEqual("available");
    expect(detached?.serverId ?? null).toEqual(null);
    expect(detached?.sizeGb).toEqual(2);

    expect(changed.extra!.api.unitName).toEqual(facts.apiUnit);
    expect(changed.extra!.worker.unitName).toEqual(facts.workerUnit);
    expect(changed.extra!.api.code.hash).not.toEqual(facts.apiCodeHashV1);
    if (probe !== undefined) {
      const v2 = JSON.parse((yield* probe.get(`${facts.apiUrl}/`)).body) as Record<string, unknown>;
      expect(v2.greeting).toEqual("hello-v2");
      expect(v2.version).toEqual("v2");
    }
  });

/** `restored`: network2 detached, firewall and volume back; the Api mounts the volume. */
export const checkRestored = (
  ctx: CheckContext,
  restored: Deployed<"restored">,
  facts: SharedFacts,
) =>
  Effect.gen(function* () {
    const { sdk, probe } = ctx;
    expect(restored.server.id).toEqual(facts.serverId);
    const afterRestore = yield* getServer(sdk, facts.serverId);
    expect(afterRestore?.networkIds).toEqual([facts.networkId]);
    expect(afterRestore?.firewallIds).toEqual([facts.firewallId]);
    expect((yield* getVolume(sdk, facts.volumeId))?.serverId).toEqual(facts.serverId);
    expect(restored.extra!.api.volumes).toEqual([{ volumeId: facts.volumeId, path: MOUNT_PATH }]);
    if (probe !== undefined) {
      // Still reachable with the same deploy key, through the `Cloud.Ssh` binding.
      const uname = yield* Effect.scoped(
        Effect.gen(function* () {
          const ssh = yield* BetterStack.Cloud.Ssh(restored.server);
          const { stdout } = yield* ssh.exec("uname -a");
          return stdout;
        }),
      ).pipe(Effect.provide(BetterStack.Cloud.SshLive));
      expect(uname).toContain("Linux");
      const server = restored.server;
      const mounted = yield* probe.ssh(server, `findmnt -n -o SOURCE ${MOUNT_PATH}`);
      expect(mounted.stdout.trim().length).toBeGreaterThan(0);
      yield* probe.ssh(server, `echo -n written-over-ssh > ${MOUNT_PATH}/probe.txt`);
      expect((yield* probe.get(`${facts.apiUrl}/file`)).body).toEqual("written-over-ssh");
      // OUR fstab line, exactly once (a line the server's autoMount wrote is not ours to count).
      const ours = yield* probe.ssh(
        server,
        `awk -v p=${MOUNT_PATH} '$2 == p && $4 == "defaults,nofail"' /etc/fstab | wc -l`,
      );
      expect(ours.stdout.trim()).toEqual("1");
    }
  });

/** `services-removed`: units stopped and deleted, volume unmounted, our fstab line gone. */
export const checkServicesRemoved = (
  ctx: CheckContext,
  removed: Deployed<"services-removed">,
  facts: SharedFacts,
) =>
  Effect.gen(function* () {
    expect(removed.server.id).toEqual(facts.serverId);
    expect(removed.extra).toBeUndefined();
    const { probe } = ctx;
    if (probe !== undefined) {
      for (const unit of [facts.apiUnit, facts.workerUnit]) {
        const left = yield* probe.ssh(
          removed.server,
          `systemctl is-active ${unit}.service; ls /etc/systemd/system/${unit}.service /opt/${unit} 2>&1; true`,
        );
        expect(left.stdout).not.toMatch(/^active$/m);
        expect(left.stdout).toContain("No such file or directory");
      }
      const unmounted = yield* probe.ssh(
        removed.server,
        `findmnt -n ${MOUNT_PATH}; awk -v p=${MOUNT_PATH} '$2 == p' /etc/fstab | wc -l; true`,
      );
      expect(unmounted.stdout.trim()).toEqual("0");
    }
  });

/** `website`: `Cloud.Website.StaticSite` on the same server, port 3000. */
export const checkWebsite = (
  ctx: CheckContext,
  withSite: Deployed<"website">,
  facts: SharedFacts,
) =>
  Effect.gen(function* () {
    const site = withSite.extra!.site;
    expect(site.server!.id).toEqual(facts.serverId);
    expect(site.service!.serverId).toEqual(facts.serverId);
    expect(site.url).toEqual(`http://${withSite.server.ipv4}:3000`);
    const { probe } = ctx;
    if (probe !== undefined) {
      const home = yield* probe.get(`${site.url}/`);
      expect(home.body).toContain("<h1>Static fixture</h1>");
      expect(home.headers.get("content-type")).toEqual("text/html; charset=utf-8");
      const css = yield* probe.get(`${site.url}/style.css`);
      expect(css.headers.get("content-type")).toEqual("text/css; charset=utf-8");
      expect(css.headers.get("cache-control")).toEqual("no-cache");
      expect((yield* probe.get(`${site.url}/health`)).body).toEqual("ok");
      expect(
        (yield* probe.ssh(
          withSite.server,
          `systemctl is-active ${site.service!.unitName}.service`,
        )).stdout.trim(),
      ).toEqual("active");
    }
  });

// ---------------------------------------------------------------------------
// The account: census of what the suite touches
// ---------------------------------------------------------------------------

/** Every Cloud object the suite's resource types hold in the account (live objects only). */
export const census = (sdk: Sdk, serverIdForIps?: string) =>
  Effect.gen(function* () {
    const all = <A>(stream: Stream.Stream<A, unknown, BetterStackOpContext>) =>
      sdk(
        Stream.runCollect(stream) as Effect.Effect<Iterable<A>, unknown, BetterStackOpContext>,
      ).pipe(Effect.map((items) => Array.from(items)));
    const servers = (yield* all(Cloud.listServer.items({}))).filter((s) => !isGoneServer(s));
    const volumes = (yield* all(Cloud.listVolume.items({}))).filter(
      (v) => v.status !== "destroyed",
    );
    const sshKeys = yield* all(Cloud.listSshKey.items({}));
    const networks = yield* all(Cloud.listNetwork.items({}));
    const firewalls = yield* all(Cloud.listFirewall.items({}));
    const placementGroups = yield* all(Cloud.listPlacementGroup.items({}));
    const privateIps =
      serverIdForIps === undefined || servers.every((s) => String(s.id) !== serverIdForIps)
        ? []
        : yield* all(Cloud.listServerPrivateIp.items({ serverId: serverIdForIps }));
    return {
      servers: servers.map((s) => ({ id: String(s.id), name: s.name, status: s.status })),
      volumes: volumes.map((v) => ({
        id: String(v.id),
        name: v.name,
        status: v.status,
        serverId: v.serverId,
      })),
      sshKeys: sshKeys.map((k) => ({ slug: k.slug })),
      networks: networks.map((n) => ({ id: String(n.id), name: n.name })),
      firewalls: firewalls.map((f) => ({ id: String(f.id), name: f.name })),
      placementGroups: placementGroups.map((g) => ({ id: String(g.id), name: g.name })),
      privateIps: privateIps.map((ip) => ({ ipAddress: ip.ipAddress })),
    };
  });

export type Census = Effect.Success<ReturnType<typeof census>>;

/** `destroy`: every object gone, nothing named after the suite left, the deploy key gone. */
export const checkDestroyed = (ctx: CheckContext, facts: SharedFacts | undefined) =>
  Effect.gen(function* () {
    const { sdk } = ctx;
    const prefix = SUITE_PREFIX();
    if (facts !== undefined) {
      expect(isGoneServer(yield* getServer(sdk, facts.serverId))).toBe(true);
      const volume = yield* getVolume(sdk, facts.volumeId);
      expect(volume === undefined || volume.status === "destroyed").toBe(true);
      for (const slug of [facts.userKeySlug, facts.deployKeySlug].filter(
        (s): s is string => s !== undefined,
      )) {
        const key = yield* sdk(Cloud.getSshKey({ slug })).pipe(
          Effect.catchTag("NotFound", () => Effect.undefined),
        );
        expect(key).toBeUndefined();
      }
      for (const id of [facts.networkId, facts.network2Id]) {
        const network = yield* sdk(Cloud.getNetwork({ id })).pipe(
          Effect.catchTag("NotFound", () => Effect.undefined),
        );
        expect(network).toBeUndefined();
      }
      const firewall = yield* sdk(Cloud.getFirewall({ id: facts.firewallId })).pipe(
        Effect.catchTag("NotFound", () => Effect.undefined),
      );
      expect(firewall).toBeUndefined();
      const group = yield* sdk(Cloud.getPlacementGroup({ id: facts.groupId })).pipe(
        Effect.catchTag("NotFound", () => Effect.undefined),
      );
      expect(group).toBeUndefined();
    }
    // Nothing named after the suite is left, of any type the suite touches.
    const left = yield* census(sdk);
    const named = (value: string | undefined) => (value ?? "").startsWith(prefix);
    expect({
      servers: left.servers.filter((s) => named(s.name)),
      volumes: left.volumes.filter((v) => named(v.name)),
      sshKeys: left.sshKeys.filter(
        (k) =>
          named(k.slug) || (facts?.deployKeySlug !== undefined && k.slug === facts.deployKeySlug),
      ),
      networks: left.networks.filter((n) => named(n.name)),
      firewalls: left.firewalls.filter((f) => named(f.name)),
      placementGroups: left.placementGroups.filter((g) => named(g.name)),
    }).toEqual({
      servers: [],
      volumes: [],
      sshKeys: [],
      networks: [],
      firewalls: [],
      placementGroups: [],
    });
  });

// ---------------------------------------------------------------------------
// The resumable runner
// ---------------------------------------------------------------------------

const SERVER_TYPE = "BetterStack.Cloud.Server";

/** The `BetterStack.Cloud.Server` nodes of a plan, as `"<fqn> <action>"`. */
export const serverActions = (plan: Plan.Plan): Array<{ fqn: string; action: string }> => {
  const nodes = [
    ...Object.entries(plan.resources),
    ...Object.entries(plan.deletions as Record<string, Plan.Delete | undefined>),
  ];
  return nodes.flatMap(([fqn, node]) => {
    if (node === undefined) return [];
    const type =
      (node.resource as { Type?: string } | undefined)?.Type ??
      (node.state as { resourceType?: string } | undefined)?.resourceType;
    return type === SERVER_TYPE ? [{ fqn, action: node.action }] : [];
  });
};

/**
 * The plan guard: refuse (before anything is applied) a plan that would
 * create, replace or delete a `BetterStack.Cloud.Server`, except the one
 * create `base` is allowed when state holds no server.
 */
export const guardPlan = (plan: Plan.Plan, phase: string, allowCreate: boolean) =>
  Effect.suspend(() => {
    const actions = serverActions(plan);
    const bad = actions.filter(
      (a) =>
        a.action !== "noop" && a.action !== "update" && !(a.action === "create" && allowCreate),
    );
    const creates = actions.filter((a) => a.action === "create").length;
    if (bad.length > 0 || creates > 1) {
      return Effect.fail(
        new GuardRefused(
          `phase '${phase}' refused before deploying: its plan would ${[...bad]
            .map((a) => `${a.action} ${a.fqn}`)
            .join(
              ", ",
            )}${creates > 1 ? ` (${creates} server creates)` : ""}. The live budget is ONE server creation; nothing was changed.`,
        ),
      );
    }
    return Effect.succeed(actions);
  });

/** Everything a phase needs. */
export interface PhaseContext extends CheckContext {
  readonly scratch: Core.ScratchStack;
  readonly factsFile: string;
  readonly siteDir: () => string;
  /** Wraps every deploy (offline: gives the mock's servers public addresses). */
  readonly aroundDeploy?: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** Server props merged into the stack (offline only: to prove the replace guard). */
  readonly serverOverrides?: Partial<BetterStack.Cloud.ServerProps>;
  /** Fail after the deploy, before the checks (offline only: to prove a failed phase destroys nothing). */
  readonly failAfterDeploy?: boolean;
  /** Where `status` reports (default: the log). */
  readonly report?: (text: string) => void;
}

/** What state holds for the stack: one row per resource. */
export const stateSummary = (scratch: Core.ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    const fqns = yield* state.list({ stack: scratch.name, stage: scratch.stage });
    const rows = yield* Effect.forEach(fqns, (fqn) =>
      state.get({ stack: scratch.name, stage: scratch.stage, fqn }),
    );
    return rows.flatMap((row) => {
      if (row === undefined || State.isActionState(row)) return [];
      const resource = row as State.ResourceState;
      const attr = (resource as { attr?: Record<string, unknown> }).attr;
      return [
        {
          fqn: resource.fqn,
          type: resource.resourceType,
          status: resource.status,
          id: attr?.id ?? attr?.slug ?? attr?.unitName,
          staleDeployKeySlugs: attr?.staleDeployKeySlugs,
        },
      ];
    });
  }).pipe(Effect.provide(scratch.state));

// A row without an id is a create the API refused (e.g. `PaymentRequired`,
// observed live 2026-12-01): the engine persists the row before calling the
// provider, but no server exists. It must not count as "the server", or a
// retry of `base` is refused as a second creation. The account census in
// `base` still guards the case where a server exists that state has no id for.
const serverInState = (scratch: Core.ScratchStack) =>
  stateSummary(scratch).pipe(
    Effect.map((rows) =>
      rows.find(
        (row) =>
          row.type === SERVER_TYPE &&
          row.fqn === "Server" &&
          row.id !== undefined &&
          row.id !== null,
      ),
    ),
  );

const deployPhase = <A, E, R>(
  ctx: PhaseContext,
  phase: string,
  stack: Effect.Effect<A, E, R>,
  allowCreate: boolean,
) =>
  Effect.gen(function* () {
    const around = ctx.aroundDeploy ?? (<X, Y, Z>(e: Effect.Effect<X, Y, Z>) => e);
    const plan = yield* around(ctx.scratch.plan(stack));
    const actions = yield* guardPlan(plan as Plan.Plan, phase, allowCreate);
    yield* Effect.logInfo(
      `[${phase}] plan guard passed: ${actions.map((a) => `${a.fqn} ${a.action}`).join(", ") || "no server node"}`,
    );
    const deployed = yield* around(ctx.scratch.deploy(stack));
    if (ctx.failAfterDeploy) {
      return yield* Effect.fail(new Error(`[${phase}] injected failure after the deploy`));
    }
    return deployed;
  });

/** Later phases: the facts, and state holding the SAME server they record. */
const resume = (ctx: PhaseContext, phase: string) =>
  Effect.gen(function* () {
    const facts = yield* requireFacts(ctx.factsFile, phase);
    const row = yield* serverInState(ctx.scratch);
    if (row === undefined || String(row.id) !== facts.serverId) {
      return yield* Effect.fail(
        new GuardRefused(
          `phase '${phase}' refused: the facts record server ${facts.serverId}, but state (${ctx.scratch.name} / ${ctx.scratch.stage}) holds ${row === undefined ? "no server" : `server ${row.id}`}. Use the same ALCHEMY_TEST_STAGE as 'base', or run status.`,
        ),
      );
    }
    return facts;
  });

/**
 * Run ONE phase of the shared-server suite against `ctx.scratch`. Never
 * destroys (except the `destroy` phase); every deploy phase is idempotent: a
 * re-run after a successful deploy is a no-op deploy plus the checks.
 */
export const runPhase = (phase: ResumablePhase, ctx: PhaseContext) =>
  Effect.gen(function* () {
    const meta = { stack: ctx.scratch.name, stage: ctx.scratch.stage };
    switch (phase) {
      case "base": {
        const tombstone = tombstoneFileFor(ctx.factsFile);
        if (existsSync(tombstone)) {
          return yield* Effect.fail(
            new GuardRefused(
              `phase 'base' refused: stage ${meta.stage} already spent its server (${tombstone} records the destroy). Creating another would be a second server creation.`,
            ),
          );
        }
        const facts = readFacts(ctx.factsFile);
        const row = yield* serverInState(ctx.scratch);
        if (facts !== undefined && (row === undefined || String(row.id) !== facts.serverId)) {
          return yield* Effect.fail(
            new GuardRefused(
              `phase 'base' refused: ${ctx.factsFile} records server ${facts.serverId}, but state holds ${row === undefined ? "no server" : `server ${row.id}`}. Run status; never let base create a second server.`,
            ),
          );
        }
        if (row === undefined) {
          // About to create THE server: the account must hold none.
          const existing = (yield* census(ctx.sdk)).servers;
          if (existing.length > 0) {
            return yield* Effect.fail(
              new GuardRefused(
                `phase 'base' refused before creating anything: state holds no server, but the account already has ${existing
                  .map((s) => `${s.id} (${s.name}, ${s.status})`)
                  .join(", ")}. Creating one now could be a second server creation.`,
              ),
            );
          }
        }
        const base = yield* deployPhase(
          ctx,
          "base",
          phaseStack.base(ctx.serverOverrides),
          row === undefined,
        );
        const recorded = yield* checkBase(ctx, base, meta);
        writeJson(ctx.factsFile, recorded);
        return { phase, facts: recorded };
      }
      case "changed": {
        const facts = yield* resume(ctx, phase);
        const changed = yield* deployPhase(
          ctx,
          phase,
          phaseStack.changed(ctx.serverOverrides),
          false,
        );
        yield* checkChanged(ctx, changed, facts);
        return { phase, facts };
      }
      case "restored": {
        const facts = yield* resume(ctx, phase);
        const restored = yield* deployPhase(
          ctx,
          phase,
          phaseStack.restored(ctx.serverOverrides),
          false,
        );
        yield* checkRestored(ctx, restored, facts);
        return { phase, facts };
      }
      case "services-removed": {
        const facts = yield* resume(ctx, phase);
        const removed = yield* deployPhase(
          ctx,
          phase,
          phaseStack["services-removed"](ctx.serverOverrides),
          false,
        );
        yield* checkServicesRemoved(ctx, removed, facts);
        return { phase, facts };
      }
      case "website": {
        const facts = yield* resume(ctx, phase);
        const withSite = yield* deployPhase(
          ctx,
          phase,
          phaseStack.website(ctx.siteDir(), ctx.serverOverrides),
          false,
        );
        yield* checkWebsite(ctx, withSite, facts);
        return { phase, facts };
      }
      case "destroy": {
        const facts = readFacts(ctx.factsFile);
        if (facts === undefined) {
          yield* Effect.logWarning(
            `[destroy] no facts in ${ctx.factsFile}: destroying what state holds, then a census by name only`,
          );
        }
        const destroyed = yield* Effect.exit(ctx.scratch.destroy());
        if (destroyed._tag === "Failure") {
          // A deploy key a destroyed server still holds fails the destroy (and keeps its row).
          const rows = yield* stateSummary(ctx.scratch);
          return yield* Effect.fail(
            new Error(
              `[destroy] stack.destroy() failed; state still holds ${JSON.stringify(rows)}. If the Server row lists staleDeployKeySlugs, the API still holds those keys for the destroyed server: run destroy again later. Cause: ${String(destroyed.cause)}`,
            ),
          );
        }
        yield* checkDestroyed(ctx, facts);
        expect(yield* stateSummary(ctx.scratch)).toEqual([]);
        if (facts !== undefined) {
          writeJson(tombstoneFileFor(ctx.factsFile), {
            ...facts,
            destroyedAt: new Date().toISOString(),
          });
          rmSync(ctx.factsFile, { force: true });
        }
        return { phase, facts };
      }
      case "status": {
        const facts = readFacts(ctx.factsFile);
        const rows = yield* stateSummary(ctx.scratch);
        const account = yield* census(ctx.sdk, facts?.serverId);
        const tombstone = tombstoneFileFor(ctx.factsFile);
        const text = JSON.stringify(
          {
            stack: meta.stack,
            stage: meta.stage,
            factsFile: ctx.factsFile,
            facts: facts ?? null,
            destroyedTombstone: existsSync(tombstone) ? tombstone : null,
            state: rows,
            account,
          },
          null,
          2,
        );
        (ctx.report ?? ((t: string) => console.log(t)))(text);
        yield* Effect.logInfo(`[status]\n${text}`);
        return { phase, facts, rows, account };
      }
    }
  });

/**
 * One phase as a test body: `runPhase` with the providers and a placeholder
 * stack in scope, exactly like `test.provider` does it, but WITHOUT the
 * `Effect.ensuring(scratch.destroy())` that `test.provider` adds — a failed
 * phase leaves the server and the state as they are, to fix and re-run.
 */
export const phaseProgram = (phase: ResumablePhase, ctx: PhaseContext, options: Core.MakeOptions) =>
  Core.withProviders(runPhase(phase, ctx), options, ctx.scratch.name);
