/**
 * Shared by the `Cloud.Website` tests (not a test file): the fake SSH
 * transport, the address watcher for the mock's servers, a fake framework
 * build provider, a fake DNS adapter, and the helpers that unpack what a
 * deploy copied to the "server" and run it with the local `node` exactly as
 * the systemd unit would.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { isResolved } from "alchemy/Diff";
import * as DNS from "alchemy/DNS/Adapter";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { initialCwd } from "alchemy/Util/Node";
import { unzipFiles } from "alchemy/Util/zip";
import { Server as FrameworkServer } from "alchemy/Website/Server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as BetterStack from "../../../src/index.ts";
import { WaitBudgets } from "../../../src/internal/budget.ts";

// ---------------------------------------------------------------------------
// Fake SSH
// ---------------------------------------------------------------------------

export interface Op {
  readonly host: string;
  readonly kind: "connect" | "exec" | "scp" | "close";
  readonly command?: string;
  readonly remote?: string;
  readonly bytes?: Uint8Array<ArrayBufferLike>;
}

/** A recording SSH transport that answers like a healthy Ubuntu box. */
export const makeFakeSsh = () => {
  const ops: Array<Op> = [];
  const connect: BetterStack.Cloud.SshConnect = (target) =>
    Effect.sync(() => {
      const host = target.host;
      ops.push({ host, kind: "connect" });
      return {
        exec: (command: string) =>
          Effect.sync(() => {
            ops.push({ host, kind: "exec", command });
            return { stdout: "", stderr: "", code: 0 };
          }),
        scp: (local: string | Uint8Array<ArrayBufferLike>, remote: string) =>
          Effect.sync(() => {
            ops.push({
              host,
              kind: "scp",
              remote,
              bytes: typeof local === "string" ? new TextEncoder().encode(local) : local,
            });
          }),
        close: Effect.sync(() => {
          ops.push({ host, kind: "close" });
        }),
      };
    });
  const on = (host: string | undefined) => ops.filter((op) => op.host === host);
  const lastFile = (host: string | undefined, remote: string) =>
    on(host)
      .filter((op) => op.kind === "scp" && op.remote === remote)
      .at(-1)?.bytes;
  return { ops, connect, on, lastFile };
};

/** A readable name for each step a deploy performs. */
export const stepOf = (op: Op): string => {
  if (op.kind !== "exec") return op.kind === "scp" ? `scp ${op.remote}` : op.kind;
  const c = op.command!;
  if (c === "true") return "ssh-ready";
  if (c.includes("cloud-init status --wait")) return "tools";
  if (c.includes("deb.nodesource.com")) return "node";
  if (c.startsWith("chmod 600")) return "chmod env";
  if (c.includes("systemctl enable --now") && c.includes("unzip")) return "start";
  if (c.includes("not ready")) return "health";
  if (c.includes("systemctl disable --now")) return "remove";
  return `exec ${c.slice(0, 30)}`;
};

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

/** The test providers with the fake SSH transport and tight offline budgets, plus `extra` layers. */
export const offlineProviders = <A, E, R, A2 = never, R2 = never>(
  base: Layer.Layer<A, E, R>,
  connect: BetterStack.Cloud.SshConnect,
  extra?: Layer.Layer<A2, never, R2>,
) => {
  const layer = base.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(WaitBudgets, {
          "*": { timeout: "10 seconds", interval: "5 millis" },
          "BetterStack.Cloud.Server:ssh": { timeout: "300 millis", interval: "5 millis" },
          "BetterStack.Cloud.Service:ssh": { timeout: "100 millis", interval: "5 millis" },
          "BetterStack.Cloud.Service:health": { timeout: "4 seconds", interval: "2 seconds" },
        }),
        Layer.succeed(BetterStack.Cloud.SshReadiness, () => Effect.void),
        Layer.succeed(BetterStack.Cloud.SshConnector, connect),
      ),
    ),
  );
  return extra === undefined ? layer : Layer.merge(layer, extra);
};

/** The slice of `forFile(...)` the address watcher needs. */
interface MockHandle {
  readonly mock: {
    all(
      api: "cloud",
      resource: string,
    ): Array<{ id: string; deleted?: boolean; attributes: Record<string, unknown> }>;
    update(api: "cloud", resource: string, id: string, attrs: Record<string, unknown>): void;
  };
}

/**
 * The mock gives servers no public addresses. While `effect` runs, give every
 * server without one an IPv4 and an IPv6 the way the live API reports them.
 */
export const withAddresses =
  (here: MockHandle) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const watcher = Effect.sync(() => {
        for (const server of here.mock.all("cloud", "server")) {
          const ips = server.attributes.ip_addresses as Array<unknown> | undefined;
          if (server.deleted || (ips !== undefined && ips.length > 0)) continue;
          const n = (Number(server.id) % 250) + 1;
          here.mock.update("cloud", "server", server.id, {
            ip_addresses: [
              { id: `v4-${server.id}`, ip: `198.51.100.${n}`, type: "ipv4", reserved_ip: false },
              { id: `v6-${server.id}`, ip: `2001:db8::${n}`, type: "ipv6", reserved_ip: false },
            ],
          });
        }
      }).pipe(Effect.repeat(Schedule.spaced("1 millis")), Effect.asVoid);
      return yield* Effect.raceFirst(effect, Effect.andThen(watcher, Effect.never));
    });

// ---------------------------------------------------------------------------
// A fake framework build (`Website.Server`)
// ---------------------------------------------------------------------------

/** Every build the fake ran: the specifiers the composite asked for. */
export interface FakeBuild {
  readonly framework: string;
  readonly target: string;
  readonly root: string;
  readonly options: Record<string, unknown> | undefined;
  /** The env the build resource was given. */
  readonly env?: Record<string, unknown> | undefined;
}

const hashTree = (dir: string): string => {
  const hash = createHash("sha256");
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else hash.update(relative(dir, full)).update(readFileSync(full));
    }
  };
  if (existsSync(dir)) walk(dir);
  return hash.digest("hex");
};

/**
 * Replaces `Website.Server`'s provider (a direct provider layer wins over the
 * collection): instead of running a framework toolchain it "builds" `<root>/src`
 * into `<root>/dist/client` and writes `<root>/dist/server/serve-node.mjs` with
 * the SAME generator the Node deploy targets use, around a tiny fetch handler
 * (`ssr:<pathname>`). Attributes are relative to the initial cwd, as the real
 * provider reports them; an unchanged `src` is a no-op.
 */
export const fakeFrameworkBuild = (builds: Array<FakeBuild>) =>
  Provider.effect(
    FrameworkServer,
    Effect.gen(function* () {
      const build = (props: {
        framework: string;
        target: string;
        root?: string;
        options?: Record<string, unknown>;
        env?: Record<string, unknown>;
      }) =>
        Effect.gen(function* () {
          const root = resolve(initialCwd, props.root ?? ".");
          builds.push({
            framework: props.framework,
            target: props.target,
            root,
            options: props.options,
            env: props.env,
          });
          const dist = join(root, "dist");
          rmSync(dist, { recursive: true, force: true });
          cpSync(join(root, "src"), join(dist, "client"), { recursive: true });
          const core = yield* Effect.promise(() => import("@alchemy.run/frontend-frameworks/core"));
          const servePath = join(dist, "server", core.NODE_SERVE_ENTRY_FILE_NAME);
          yield* core
            .writeNodeServeEntry({
              output: {
                clientDirectory: join(dist, "client"),
                serverModules: [],
                externalWorkspaces: new Set<string>(),
              },
              servePath,
              serveModuleName: `server/${core.NODE_SERVE_ENTRY_FILE_NAME}`,
              clientDirExpression: core.relativeClientDirExpression(
                servePath,
                join(dist, "client"),
              ),
              handler: {
                kind: "fetch",
                imports: "",
                expr: `(async (request) => new Response("ssr:" + new URL(request.url).pathname + ":" + (process.env.GREETING ?? "")))`,
              },
              platform: "node",
            })
            .pipe(Effect.provide(NodeServices.layer), Effect.orDie);
          return {
            distDir: relative(initialCwd, dist),
            clientDir: relative(initialCwd, join(dist, "client")),
            serverEntry: relative(initialCwd, servePath),
            url: undefined,
            hash: { input: hashTree(join(root, "src")), output: hashTree(dist) },
          };
        });
      return {
        list: () => Effect.succeed([]),
        diff: Effect.fn(function* ({ news, olds, output }) {
          if (!output || !isResolved(news)) return undefined;
          if (JSON.stringify(news) !== JSON.stringify(olds)) return { action: "update" } as const;
          const root = resolve(initialCwd, news.root ?? ".");
          return hashTree(join(root, "src")) === output.hash.input
            ? ({ action: "noop" } as const)
            : ({ action: "update" } as const);
        }),
        reconcile: Effect.fn(function* ({ news }) {
          return yield* build(news);
        }),
        delete: Effect.fn(function* () {}),
      };
    }),
  );

// ---------------------------------------------------------------------------
// A fake DNS adapter
// ---------------------------------------------------------------------------

export interface FakeDnsRecordProps {
  name: string;
  ipv4: string[];
}
export type FakeDnsRecord = Resource<
  "BetterStackTest.FakeDnsRecord",
  FakeDnsRecordProps,
  FakeDnsRecordProps & { id: string }
>;
export const FakeDnsRecord = Resource<FakeDnsRecord>("BetterStackTest.FakeDnsRecord");

/** The fake DNS host's zone: hostname → IPv4 addresses. */
export const fakeZone = new Map<string, Array<string>>();

const fakeDnsProvider = Provider.effect(
  FakeDnsRecord,
  Effect.succeed({
    list: () => Effect.succeed([]),
    reconcile: Effect.fn(function* ({ news }) {
      fakeZone.set(news.name, [...news.ipv4]);
      return { id: news.name, ...news };
    }),
    delete: Effect.fn(function* ({ olds }) {
      fakeZone.delete(olds.name);
    }),
  }),
);

/** `domain.dns: { type: FAKE_DNS }` publishes through {@link FakeDnsRecord}. */
export const FAKE_DNS = "BetterStackTest.DNS";

/** The adapter (registered like any DNS host's `providers()` would) and its record provider. */
export const fakeDns = Layer.merge(
  DNS.adapterLayer(FAKE_DNS, {
    alias: (id, args) =>
      FakeDnsRecord(id, {
        name: args.name,
        ipv4: ("ipv4" in args.target ? args.target.ipv4 : []) as unknown as string[],
      }),
    aliasSet: () => Effect.die("aliasSet is not used by Cloud.Website"),
    records: () => Effect.die("records is not used by Cloud.Website"),
  }),
  fakeDnsProvider,
);

// ---------------------------------------------------------------------------
// Running a deployed unit locally
// ---------------------------------------------------------------------------

/** Unpack an archive into a fresh app dir, as the unit's `unzip` does. */
export const unpack = (archive: Uint8Array<ArrayBufferLike>) =>
  Effect.gen(function* () {
    const files = yield* unzipFiles(archive);
    const appDir = mkdtempSync(join(tmpdir(), "alchemy-web-"));
    for (const [path, content] of Object.entries(files)) {
      const target = join(appDir, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    return { appDir, files: Object.keys(files).sort() };
  });

/** Read a systemd `EnvironmentFile=` written by `systemdEnvFile` (double-quoted values). */
export const parseEnvFile = (text: string): Record<string, string> => {
  const env: Record<string, string> = {};
  let rest = text;
  while (rest.length > 0) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"\n?/s.exec(rest);
    if (match === null) throw new Error(`unparseable env file at: ${rest.slice(0, 40)}`);
    env[match[1]!] = match[2]!.replaceAll(/\\(["\\`$])/g, "$1");
    rest = rest.slice(match[0].length);
  }
  return env;
};

/** The entry `ExecStart=/usr/bin/env node <appDir>/<entry>` runs, relative to the app dir. */
export const execStartEntry = (unit: string, appDir: string): string => {
  const match = /^ExecStart=\/usr\/bin\/env node (\S+)$/m.exec(unit);
  if (match === null) throw new Error(`no node ExecStart in unit:\n${unit}`);
  const prefix = `${appDir}/`;
  if (!match[1]!.startsWith(prefix)) throw new Error(`ExecStart outside ${appDir}: ${match[1]}`);
  return match[1]!.slice(prefix.length);
};

export const freePort = () =>
  Effect.promise(
    () =>
      new Promise<number>((done, fail) => {
        const server = createServer();
        server.once("error", fail);
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          const port = typeof address === "object" && address !== null ? address.port : 0;
          server.close(() => done(port));
        });
      }),
  );

const kill = (child: ChildProcess) =>
  Effect.promise(
    () =>
      new Promise<void>((done) => {
        if (child.exitCode !== null || child.signalCode !== null) return done();
        const timer = setTimeout(() => child.kill("SIGKILL"), 2_000);
        child.once("exit", () => {
          clearTimeout(timer);
          done();
        });
        child.kill("SIGTERM");
      }),
  );

/**
 * Start `node <appDir>/<entry>` with cwd = the app dir (the unit's
 * `WorkingDirectory`) and exactly `env`; killed (SIGTERM, then SIGKILL) when
 * the scope closes, and the app dir removed.
 */
export const runUnit = (appDir: string, entry: string, env: Record<string, string>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const output: Array<string> = [];
      const child = spawn("node", [join(appDir, entry)], {
        cwd: appDir,
        env: { PATH: process.env.PATH ?? "", ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout?.on("data", (chunk) => output.push(String(chunk)));
      child.stderr?.on("data", (chunk) => output.push(String(chunk)));
      return { child, output };
    }),
    ({ child }) =>
      kill(child).pipe(
        Effect.andThen(Effect.sync(() => rmSync(appDir, { recursive: true, force: true }))),
      ),
  );

export interface HttpResult {
  readonly status: number;
  readonly body: string;
  readonly headers: Headers;
}

/** One request, bounded by a 5 s timeout. */
export const call = (url: string, init?: RequestInit) =>
  Effect.promise(async (): Promise<HttpResult> => {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(5_000) });
    return { status: response.status, body: await response.text(), headers: response.headers };
  });

/** Poll `url` until it answers (≤ 20 s), failing with the process output. */
export const untilAnswers = (url: string, output: Array<string>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = yield* Effect.tryPromise(async () => {
        const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
        return { status: response.status, body: await response.text(), headers: response.headers };
      }).pipe(Effect.option);
      if (result._tag === "Some") return result.value;
      yield* Effect.sleep("200 millis");
    }
    return yield* Effect.die(
      new Error(`${url} never answered. Process output:\n${output.join("")}`),
    );
  });

/** Copy a fixture directory into a fresh temp directory (without `node_modules`, `dist`). */
export const copyFixture = (fixture: string) => {
  const dir = mkdtempSync(join(tmpdir(), "alchemy-web-fixture-"));
  cpSync(fixture, dir, {
    recursive: true,
    filter: (source) => !/[\\/](node_modules|dist|\.astro)([\\/]|$)/.test(source),
  });
  return dir;
};
