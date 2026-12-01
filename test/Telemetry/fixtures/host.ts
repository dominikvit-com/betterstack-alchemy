/**
 * Shared harness for the binding suites (`test/{Telemetry,Incidents,Errors}/Bindings.test.ts`):
 * bindings are tested FROM A HOST, never by calling the SDK with the
 * deployer's credentials.
 *
 * - Deploy: a real `stack.deploy` of a `Cloud.Service` fixture against the
 *   mock, with a FAKE SSH transport that records every `scp`, so a test reads
 *   the exact env file the server would get.
 * - Runtime: the same fixture is bundled the way a deploy bundles it, unpacked
 *   into a temp dir and started with the local `node` with the env file the
 *   deploy produced (parsed the way systemd reads it), then driven over HTTP.
 *
 * Every wait is bounded; children are always killed (SIGTERM, then SIGKILL).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Bundle from "alchemy/Bundle/Bundle";
import { unzipFiles } from "alchemy/Util/zip";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { appDirOf, createCloudHostedSupport } from "../../../src/Cloud/hosted.ts";
import * as BetterStack from "../../../src/index.ts";
import { WaitBudgets } from "../../../src/internal/budget.ts";

// ---------------------------------------------------------------------------
// The fake SSH transport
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
  /** The last version of a file copied to `host`, or `undefined`. */
  const file = (host: string | undefined, remote: string): string | undefined => {
    const op = ops.filter((o) => o.host === host && o.kind === "scp" && o.remote === remote).at(-1);
    return op?.bytes === undefined ? undefined : new TextDecoder().decode(op.bytes);
  };
  /** The env file of a unit on `host`. */
  const envFile = (host: string | undefined, unitName: string) =>
    file(host, `${appDirOf(unitName)}/env`);
  return { ops, connect, file, envFile };
};

/** `providers` with the fake SSH transport and short offline wait budgets. */
export const hostProviders = <A, E, R>(
  base: Layer.Layer<A, E, R>,
  ssh: ReturnType<typeof makeFakeSsh>,
) =>
  base.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(WaitBudgets, {
          "*": { timeout: "10 seconds", interval: "5 millis" },
          "BetterStack.Cloud.Server:ssh": { timeout: "300 millis", interval: "5 millis" },
          "BetterStack.Cloud.Service:ssh": { timeout: "100 millis", interval: "5 millis" },
          "BetterStack.Cloud.Service:health": { timeout: "4 seconds", interval: "2 seconds" },
        }),
        Layer.succeed(BetterStack.Cloud.SshReadiness, () => Effect.void),
        Layer.succeed(BetterStack.Cloud.SshConnector, ssh.connect),
      ),
    ),
  );

/** What `withAddresses` needs from the mock. */
export interface MockServers {
  readonly all: (
    api: "cloud",
    resource: "server",
  ) => ReadonlyArray<{ id: string; deleted?: boolean; attributes: Record<string, unknown> }>;
  readonly update: (
    api: "cloud",
    resource: "server",
    id: string,
    attrs: Record<string, unknown>,
  ) => void;
}

/**
 * The mock gives servers no public addresses. While `effect` runs, give every
 * server without one an IPv4 and an IPv6, the way the live API reports them.
 */
export const withAddresses =
  (mock: MockServers) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const watcher = Effect.sync(() => {
        for (const server of mock.all("cloud", "server")) {
          const ips = server.attributes.ip_addresses as Array<unknown> | undefined;
          if (server.deleted || (ips !== undefined && ips.length > 0)) continue;
          const n = (Number(server.id) % 250) + 1;
          mock.update("cloud", "server", server.id, {
            ip_addresses: [
              { id: `v4-${server.id}`, ip: `203.0.113.${n}`, type: "ipv4", reserved_ip: false },
              { id: `v6-${server.id}`, ip: `2001:db8::${n}`, type: "ipv6", reserved_ip: false },
            ],
          });
        }
      }).pipe(Effect.repeat(Schedule.spaced("1 millis")), Effect.asVoid);
      return yield* Effect.raceFirst(effect, Effect.andThen(watcher, Effect.never));
    });

// ---------------------------------------------------------------------------
// Env files
// ---------------------------------------------------------------------------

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

/**
 * The value a binding reads from a bound env value, as Alchemy's
 * `unpackEnvValue` does: a `Redacted` marker unwrapped, a JSON-packed string
 * (`"\"1015\""`, how an id that looks like a number travels) unquoted.
 */
export const unpacked = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "string") return parsed;
    const marker = parsed as { _tag?: string; value?: unknown } | null;
    if (marker?._tag === "Redacted") return String(marker.value);
  } catch {
    // a plain string
  }
  return raw;
};

// ---------------------------------------------------------------------------
// Running a fixture with the local node
// ---------------------------------------------------------------------------

/** Bundle `main` the way a deploy does and unpack it into a fresh app dir. */
export const bundleInto = (main: string) =>
  Effect.gen(function* () {
    const virtualEntryPlugin = yield* Bundle.virtualEntryPlugin;
    const hosted = createCloudHostedSupport({
      stackName: "bindings-local",
      stage: "local",
      virtualEntryPlugin,
    });
    const program = yield* hosted.bundleProgram({ main });
    const files = yield* unzipFiles(program.archive);
    const appDir = mkdtempSync(join(tmpdir(), "alchemy-bind-"));
    for (const [path, content] of Object.entries(files)) {
      const target = join(appDir, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    return { ...program, appDir };
  }).pipe(Effect.provide(NodeServices.layer));

export const freePort = () =>
  Effect.promise(
    () =>
      new Promise<number>((resolve, reject) => {
        const server = createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          const port = typeof address === "object" && address !== null ? address.port : 0;
          server.close(() => resolve(port));
        });
      }),
  );

const kill = (child: ChildProcess) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        const timer = setTimeout(() => child.kill("SIGKILL"), 2_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill("SIGTERM");
      }),
  );

/**
 * Start `node <appDir>/<entryRel>` like the unit does (cwd = the app dir,
 * only the given env plus `PATH`). Killed, and the app dir removed, when the
 * scope closes. `exited` resolves when the process exits on its own.
 */
export const runUnit = (appDir: string, entryRel: string, env: Record<string, string>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const output: Array<string> = [];
      const child = spawn("node", [join(appDir, entryRel)], {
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

/** Send SIGTERM and wait (bounded) for a graceful exit: what `systemctl stop` does. */
export const stopGracefully = (child: ChildProcess) =>
  Effect.promise(
    () =>
      new Promise<number | null>((resolve) => {
        if (child.exitCode !== null) return resolve(child.exitCode);
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
        }, 10_000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
        child.kill("SIGTERM");
      }),
  );

/** One request, bounded by a 10 s timeout. */
export const call = (url: string, init?: RequestInit) =>
  Effect.promise(async () => {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
    return { status: response.status, body: await response.text() };
  });

/** Poll `url` until it answers (at most 20 s), else die with the process output. */
export const untilAnswers = (url: string, output: Array<string>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = yield* Effect.tryPromise(async () => {
        const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
        return { status: response.status, body: await response.text() };
      }).pipe(Effect.option);
      if (result._tag === "Some") return result.value;
      yield* Effect.sleep("200 millis");
    }
    return yield* Effect.die(
      new Error(`${url} never answered. Process output:\n${output.join("")}`),
    );
  });

/** Poll `check` (at most ~15 s) until it returns true. */
export const eventually = (check: () => boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (check()) return true;
      yield* Effect.sleep("100 millis");
    }
    return check();
  });
