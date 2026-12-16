/**
 * `Cloud.Service` bundle-and-run, locally: the fixture Services are bundled
 * with the SAME function a deploy uses (`createCloudHostedSupport(...).
 * bundleProgram`, real Rolldown, the generated entry importing
 * `betterstack-alchemy/Cloud/Bootstrap` / `Cloud/ServiceHandler`), the archive
 * is unpacked into a temporary app dir as the unit's `unzip` does, the env
 * file is rendered with `systemdEnvFile` and parsed back the way systemd's
 * `EnvironmentFile=` reads it, and the entry is started with the local
 * `node` exactly as the unit's `ExecStart=/usr/bin/env node <appDir>/index.mjs`
 * (cwd = `WorkingDirectory`). Then the process is called over HTTP on an
 * ephemeral port. This proves the bundling and the bootstraps work with the
 * published packages, which no offline lifecycle test can.
 *
 * Every wait is bounded; the child is always killed (SIGTERM, then SIGKILL).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "@alchemy.run/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Bundle from "alchemy/Bundle/Bundle";
import { unzipFiles } from "alchemy/Util/zip";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import {
  composeEnv,
  createCloudHostedSupport,
  FOREIGN_PORT_ATTEMPTS,
  healthScript,
  mountScript,
  renderUnit,
  unmountScript,
  systemdEnvFile,
  type HostedProgramProps,
} from "../../src/Cloud/hosted.ts";
import * as BetterStack from "../../src/index.ts";

const options = { tags: ["provider:betterstack:cloud", "local"], timeout: 90_000 };
const fixture = (name: string) => join(import.meta.dir, "fixtures", "service", name);

/** Bundle `props` the way a deploy does and unpack it into a fresh app dir. */
const bundleInto = (props: HostedProgramProps) =>
  Effect.gen(function* () {
    const virtualEntryPlugin = yield* Bundle.virtualEntryPlugin;
    const hosted = createCloudHostedSupport({
      stackName: "svc-local",
      stage: "local",
      virtualEntryPlugin,
    });
    const program = yield* hosted.bundleProgram(props);
    const files = yield* unzipFiles(program.archive);
    const appDir = mkdtempSync(join(tmpdir(), "alchemy-svc-"));
    for (const [path, content] of Object.entries(files)) {
      const target = join(appDir, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    return { ...program, appDir, files: Object.keys(files), alchemyEnv: hosted.alchemyEnv };
  }).pipe(Effect.provide(NodeServices.layer));

/** Read a systemd `EnvironmentFile=` written by `systemdEnvFile` (double-quoted values). */
const parseEnvFile = (text: string): Record<string, string> => {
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

const freePort = () =>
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

/** Start `node <appDir>/<entryRel>` like the unit does; killed when the scope closes. */
const runUnit = (appDir: string, entryRel: string, env: Record<string, string>) =>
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
    ({ child }) => kill(child),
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

/** One request, bounded by a 5 s timeout. */
const call = (url: string, init?: RequestInit) =>
  Effect.promise(async () => {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(5_000) });
    return { status: response.status, body: await response.text() };
  });

const untilAnswers = (url: string, output: Array<string>) =>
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

const envFor = (input: {
  alchemyEnv: Record<string, string>;
  port: number | undefined;
  env: Record<string, unknown>;
}) => systemdEnvFile(composeEnv({ bindingEnv: {}, ...input })).pipe(Effect.map(parseEnvFile));

it.live(
  "an Effect HTTP Service bundles, boots with the Node bootstrap and serves /health and Config",
  () =>
    Effect.gen(function* () {
      const program = yield* bundleInto({ main: fixture("api.ts") });
      expect(program.entryRel).toEqual("index.mjs");
      expect(program.files).toContain("index.mjs");
      expect(program.hash).toMatch(/^[0-9a-f]{64}$/);
      // The generated entry pulled the bootstrap in: no unresolved package import is left.
      const entry = readFileSync(join(program.appDir, "index.mjs"), "utf8");
      expect(entry).not.toContain('from "betterstack-alchemy/Cloud/Bootstrap"');
      expect(entry).toContain("Better Stack Cloud service");

      const port = yield* freePort();
      const env = yield* envFor({
        alchemyEnv: program.alchemyEnv,
        port,
        env: {
          GREETING: 'hi "there" $HOME',
          API_SECRET: Redacted.make("s3cr3t-value"),
        },
      });
      expect(env.API_SECRET).toEqual("s3cr3t-value");
      const { output } = yield* runUnit(program.appDir, program.entryRel, env);

      const health = yield* untilAnswers(`http://127.0.0.1:${port}/health`, output);
      expect(health.status).toEqual(200);
      expect(JSON.parse(health.body)).toEqual({ ok: true });
      const root = yield* call(`http://127.0.0.1:${port}/`);
      expect(root.status).toEqual(200);
      expect(JSON.parse(root.body)).toEqual({
        greeting: 'hi "there" $HOME',
        secretLength: "s3cr3t-value".length,
        stack: "svc-local",
        version: "v1",
      });
      rmSync(program.appDir, { recursive: true, force: true });
    }),
  options,
);

it.live(
  "a background Service (ServerHost.run, no port) keeps running and reads Config",
  () =>
    Effect.gen(function* () {
      const program = yield* bundleInto({ main: fixture("worker.ts") });
      const marker = join(program.appDir, "marker.txt");
      const env = yield* envFor({
        alchemyEnv: program.alchemyEnv,
        port: undefined,
        env: { MARKER_FILE: marker },
      });
      expect(env.PORT).toBeUndefined();
      const { child, output } = yield* runUnit(program.appDir, program.entryRel, env);
      let ticks = 0;
      for (let attempt = 0; attempt < 100 && ticks < 3; attempt++) {
        yield* Effect.sleep("100 millis");
        const text = yield* Effect.sync(() => {
          try {
            return readFileSync(marker, "utf8");
          } catch {
            return "";
          }
        });
        ticks = Number(/^tick (\d+)$/.exec(text)?.[1] ?? 0);
      }
      expect(ticks).toBeGreaterThanOrEqual(3);
      // Still alive: the loop holds the process like systemd expects.
      expect(child.exitCode).toBeNull();
      // The pipe is read after the file is written, later still on a busy machine (bounded).
      for (let attempt = 0; attempt < 50 && !output.join("").includes("worker tick"); attempt++) {
        yield* Effect.sleep("100 millis");
      }
      expect(output.join("")).toContain("worker tick");
      rmSync(program.appDir, { recursive: true, force: true });
    }),
  options,
);

it.live(
  "an async Service bundles without Effect and serves fetch(request, env)",
  () =>
    Effect.gen(function* () {
      const program = yield* bundleInto({ main: fixture("async-handler.ts"), isExternal: true });
      expect(program.files).toEqual(["index.mjs"]);
      const entry = readFileSync(join(program.appDir, "index.mjs"), "utf8");
      // No Effect runtime in an async bundle.
      expect(entry).not.toContain("effect/Effect");
      expect(entry.length).toBeLessThan(20_000);

      const port = yield* freePort();
      const env = yield* envFor({
        alchemyEnv: { ...program.alchemyEnv, HOST: "127.0.0.1" },
        port,
        env: { GREETING: "pong", COUNT: 3 },
      });
      const { output } = yield* runUnit(program.appDir, program.entryRel, env);
      const health = yield* untilAnswers(`http://127.0.0.1:${port}/health`, output);
      expect(health).toEqual({ status: 200, body: "ok" });
      const get = yield* call(`http://127.0.0.1:${port}/x?y=1`);
      expect(JSON.parse(get.body)).toEqual({ greeting: "pong", count: "3", path: "/x" });
      const post = yield* call(`http://127.0.0.1:${port}/`, { method: "POST", body: "hello body" });
      expect(JSON.parse(post.body)).toEqual({ echo: "hello body", greeting: "pong" });
      rmSync(program.appDir, { recursive: true, force: true });
    }),
  options,
);

it.live(
  "an async Service whose main is a plain Node program just runs it",
  () =>
    Effect.gen(function* () {
      const program = yield* bundleInto({ main: fixture("program.ts"), isExternal: true });
      const marker = join(program.appDir, "program-marker.txt");
      const { child } = yield* runUnit(program.appDir, program.entryRel, {
        MARKER_FILE: marker,
      });
      let text = "";
      for (let attempt = 0; attempt < 50 && text === ""; attempt++) {
        yield* Effect.sleep("100 millis");
        text = yield* Effect.sync(() => {
          try {
            return readFileSync(marker, "utf8");
          } catch {
            return "";
          }
        });
      }
      expect(text).toEqual("program ran");
      expect(child.exitCode).toBeNull();
      rmSync(program.appDir, { recursive: true, force: true });
    }),
  options,
);

it.live(
  "the bundle hash is stable for unchanged code and changes with it",
  () =>
    Effect.gen(function* () {
      const a = yield* bundleInto({ main: fixture("async-handler.ts"), isExternal: true });
      const b = yield* bundleInto({ main: fixture("async-handler.ts"), isExternal: true });
      const c = yield* bundleInto({ main: fixture("program.ts"), isExternal: true });
      expect(a.hash).toEqual(b.hash);
      expect(c.hash).not.toEqual(a.hash);
      for (const dir of [a.appDir, b.appDir, c.appDir])
        rmSync(dir, { recursive: true, force: true });
    }),
  options,
);

it.live(
  "a Service whose props are an Effect over other resources boots and reads their secrets from env",
  () =>
    Effect.gen(function* () {
      const program = yield* bundleInto({ main: fixture("observed.ts") });
      const port = yield* freePort();
      const env = yield* envFor({
        alchemyEnv: program.alchemyEnv,
        port,
        env: {
          BETTERSTACK_SOURCE_TOKEN: Redacted.make("source-token-123"),
          BETTERSTACK_INGESTING_HOST: "s1.eu-nbg-2.betterstackdata.com",
        },
      });
      const { output } = yield* runUnit(program.appDir, program.entryRel, env);
      yield* untilAnswers(`http://127.0.0.1:${port}/health`, output);
      const root = yield* call(`http://127.0.0.1:${port}/`);
      expect(JSON.parse(root.body)).toEqual({
        host: "s1.eu-nbg-2.betterstackdata.com",
        tokenLength: "source-token-123".length,
      });
      rmSync(program.appDir, { recursive: true, force: true });
    }),
  options,
);

it.live(
  "the env file: sorted, double-quoted, escaped, Redacted unwrapped, unset values left out, bad keys refused",
  () =>
    Effect.gen(function* () {
      const text = yield* systemdEnvFile({
        B: 'say "hi" $USER `id` \\',
        A: Redacted.make("secret"),
        N: 3,
        J: { x: 1 },
        NULL: null,
        UNDEF: undefined,
        MULTI: "one\ntwo",
      });
      expect(text).toEqual(
        [
          `A="secret"`,
          `B="say \\"hi\\" \\$USER \\\`id\\\` \\\\"`,
          `J="{\\"x\\":1}"`,
          `MULTI="one\ntwo"`,
          `N="3"`,
          "",
        ].join("\n"),
      );
      expect(parseEnvFile(text)).toEqual({
        A: "secret",
        B: 'say "hi" $USER `id` \\',
        J: '{"x":1}',
        MULTI: "one\ntwo",
        N: "3",
      });
      const bad = yield* Effect.flip(systemdEnvFile({ "MY.KEY": "x" }));
      expect(bad._tag).toEqual("InvalidEnvKey");
    }),
  options,
);

// ---------------------------------------------------------------------------
// Graceful stop (SIGTERM from `systemctl stop` / `restart`)
// ---------------------------------------------------------------------------

/** The `Environment=` lines of the unit a deploy writes, as systemd sets them. */
const unitEnvironment = (entryRel: string) =>
  Object.fromEntries(
    renderUnit({ unitName: "graceful", entryRel })
      .split("\n")
      .filter((line) => line.startsWith("Environment="))
      .map((line) => {
        const [key, ...value] = line.slice("Environment=".length).split("=");
        return [key!, value.join("=")];
      }),
  );

/** The exit of `child`, bounded: `undefined` when it did not exit within `ms`. */
const exitOf = (child: ChildProcess, ms: number) =>
  Effect.promise(
    () =>
      new Promise<{ code: number | null; signal: string | null } | undefined>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          return resolve({ code: child.exitCode, signal: child.signalCode });
        }
        const timer = setTimeout(() => resolve(undefined), ms);
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      }),
  );

/** A new request: its status, or -1 when the connection is refused. */
const fresh = (url: string) =>
  Effect.tryPromise(() =>
    fetch(url, { headers: { connection: "close" }, signal: AbortSignal.timeout(2_000) }),
  ).pipe(
    Effect.map((response) => response.status),
    Effect.orElseSucceed(() => -1),
  );

const readOrEmpty = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

it.live(
  "SIGTERM: an Effect Service finishes the in-flight request, runs its finalizers, exits 0",
  () =>
    Effect.gen(function* () {
      const unitEnv = unitEnvironment("index.mjs");
      // The unit sets the budget, and systemd's stop timeout matches it.
      expect(unitEnv.ALCHEMY_SHUTDOWN_TIMEOUT_MS).toEqual("30000");
      expect(renderUnit({ unitName: "graceful", entryRel: "index.mjs" })).toContain(
        "TimeoutStopSec=30",
      );
      const program = yield* bundleInto({ main: fixture("graceful.ts") });
      const port = yield* freePort();
      const finalizer = join(program.appDir, "finalizer.txt");
      const env = yield* envFor({
        alchemyEnv: program.alchemyEnv,
        port,
        env: { FINALIZER_FILE: finalizer },
      });
      const { child, output } = yield* runUnit(program.appDir, program.entryRel, {
        ...unitEnv,
        // A shorter budget than the unit's keeps the test bounded; same mechanism.
        ALCHEMY_SHUTDOWN_TIMEOUT_MS: "10000",
        ...env,
      });
      yield* untilAnswers(`http://127.0.0.1:${port}/health`, output);
      const inFlight = Effect.runPromise(call(`http://127.0.0.1:${port}/slow`));
      yield* Effect.sleep("300 millis");
      const signalled = Date.now();
      child.kill("SIGTERM");
      yield* Effect.sleep("200 millis");
      // Stopped accepting: a new connection is refused while the old request drains.
      expect(yield* fresh(`http://127.0.0.1:${port}/health`)).toEqual(-1);
      const response = yield* Effect.promise(() => inFlight);
      expect(response).toEqual({ status: 200, body: "done" });
      const exit = yield* exitOf(child, 10_000);
      expect(exit).toEqual({ code: 0, signal: null });
      // It waited for the request (~1.2 s left), not for the whole budget.
      expect(Date.now() - signalled).toBeLessThan(4_000);
      expect(readOrEmpty(finalizer)).toEqual("flushed");
      rmSync(program.appDir, { recursive: true, force: true });
    }),
  options,
);

it.live(
  "SIGTERM without the unit's shutdown budget: the process dies at once (the Hetzner behaviour)",
  () =>
    Effect.gen(function* () {
      const program = yield* bundleInto({ main: fixture("graceful.ts") });
      const port = yield* freePort();
      const finalizer = join(program.appDir, "finalizer.txt");
      const env = yield* envFor({
        alchemyEnv: program.alchemyEnv,
        port,
        env: { FINALIZER_FILE: finalizer },
      });
      const { child, output } = yield* runUnit(program.appDir, program.entryRel, env);
      yield* untilAnswers(`http://127.0.0.1:${port}/health`, output);
      const inFlight = Effect.runPromise(
        Effect.tryPromise(() => fetch(`http://127.0.0.1:${port}/slow`)).pipe(
          Effect.map((r) => r.status),
          Effect.orElseSucceed(() => -1),
        ),
      );
      yield* Effect.sleep("300 millis");
      child.kill("SIGTERM");
      expect(yield* Effect.promise(() => inFlight)).toEqual(-1);
      const exit = yield* exitOf(child, 5_000);
      expect(exit?.signal).toEqual("SIGTERM");
      expect(readOrEmpty(finalizer)).toEqual("");
      rmSync(program.appDir, { recursive: true, force: true });
    }),
  options,
);

it.live(
  "SIGTERM: an async Service stops accepting, finishes the in-flight request, exits 0",
  () =>
    Effect.gen(function* () {
      const program = yield* bundleInto({ main: fixture("async-slow.ts"), isExternal: true });
      const port = yield* freePort();
      const env = yield* envFor({
        alchemyEnv: { ...program.alchemyEnv, HOST: "127.0.0.1" },
        port,
        env: {},
      });
      const { child, output } = yield* runUnit(program.appDir, program.entryRel, {
        ...unitEnvironment("index.mjs"),
        ALCHEMY_SHUTDOWN_TIMEOUT_MS: "10000",
        ...env,
      });
      yield* untilAnswers(`http://127.0.0.1:${port}/`, output);
      const inFlight = Effect.runPromise(call(`http://127.0.0.1:${port}/slow`));
      yield* Effect.sleep("300 millis");
      const signalled = Date.now();
      child.kill("SIGTERM");
      yield* Effect.sleep("200 millis");
      expect(yield* fresh(`http://127.0.0.1:${port}/`)).toEqual(-1);
      expect(yield* Effect.promise(() => inFlight)).toEqual({ status: 200, body: "done" });
      expect(yield* exitOf(child, 10_000)).toEqual({ code: 0, signal: null });
      expect(Date.now() - signalled).toBeLessThan(4_000);
      rmSync(program.appDir, { recursive: true, force: true });
    }),
  options,
);

// ---------------------------------------------------------------------------
// The mount scripts, run by bash against a scratch fstab and fake mount tools
// ---------------------------------------------------------------------------

/** `findmnt`/`mount`/`umount`/`blkid`/`udevadm` over a "SOURCE TARGET" table in `$FAKE_MOUNTS`. */
const FAKE_TOOLS: Record<string, string> = {
  findmnt: `#!/bin/bash
out=""; src=""; tgt=""
while [ $# -gt 0 ]; do
  case "$1" in -n) ;; -o) out="$2"; shift ;; --source) src="$2"; shift ;; *) tgt="$1" ;; esac
  shift
done
touch "$FAKE_MOUNTS"
if [ -n "$src" ]; then
  r=$(awk -v s="$src" '$1 == s { print $2 }' "$FAKE_MOUNTS"); [ -n "$r" ] || exit 1; echo "$r"; exit 0
fi
if [ -z "$tgt" ]; then cat "$FAKE_MOUNTS"; exit 0; fi
line=$(awk -v t="$tgt" '$2 == t' "$FAKE_MOUNTS" | head -1)
[ -n "$line" ] || exit 1
case "$out" in SOURCE) echo "$line" | awk '{ print $1 }' ;; TARGET) echo "$line" | awk '{ print $2 }' ;; *) echo "$line" ;; esac
`,
  mount: `#!/bin/bash
# mount -t <fs> <device> <path>
[ -e "$3" ] || { echo "mount: $3: no such device" >&2; exit 32; }
echo "$3 $4" >> "$FAKE_MOUNTS"
`,
  umount: `#!/bin/bash
[ "$1" = "-l" ] && shift
grep -q -F "$1" "$FAKE_MOUNTS" || exit 32
awk -v x="$1" '$1 != x && $2 != x' "$FAKE_MOUNTS" > "$FAKE_MOUNTS.tmp" && mv "$FAKE_MOUNTS.tmp" "$FAKE_MOUNTS"
`,
  blkid: `#!/bin/bash
echo "1234-abcd"
`,
  udevadm: `#!/bin/bash
exit 0
`,
};

const scratchHost = () => {
  const root = mkdtempSync(join(tmpdir(), "alchemy-mount-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const [tool, body] of Object.entries(FAKE_TOOLS)) {
    writeFileSync(join(bin, tool), body);
    chmodSync(join(bin, tool), 0o755);
  }
  mkdirSync(join(root, "dev"));
  const env = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    ALCHEMY_FSTAB: join(root, "fstab"),
    ALCHEMY_MOUNTS: join(root, "markers"),
    ALCHEMY_MOUNT_RETRY_SECONDS: "0",
    FAKE_MOUNTS: join(root, "mounts"),
  };
  writeFileSync(env.ALCHEMY_FSTAB, "");
  writeFileSync(env.FAKE_MOUNTS, "");
  const run = (script: string) => {
    const result = spawnSync("bash", ["-c", script], { env, encoding: "utf8", timeout: 10_000 });
    return { code: result.status, stderr: result.stderr };
  };
  const read = (file: string) => readFileSync(file, "utf8");
  return {
    root,
    env,
    run,
    fstab: () => read(env.ALCHEMY_FSTAB),
    mounts: () => read(env.FAKE_MOUNTS),
  };
};

it.live(
  "mount scripts: a volume the server auto-mounted is moved to the path; only OUR fstab line is added and removed",
  () =>
    Effect.sync(() => {
      const host = scratchHost();
      const device = join(host.root, "dev", "scsi-0BS_Volume_7");
      writeFileSync(device, "");
      const auto = join(host.root, "mnt", "volume-7");
      const path = join(host.root, "data");
      // What `autoMount: true` may have left: the device mounted under /mnt, with its own fstab line.
      const cloudLine = `${device} ${auto} ext4 discard,nofail,defaults 0 0\n`;
      writeFileSync(host.env.ALCHEMY_FSTAB, cloudLine);
      writeFileSync(host.env.FAKE_MOUNTS, `${device} ${auto}\n`);
      const ours = `${device} ${path} ext4 defaults,nofail 0 2\n`;

      const first = host.run(mountScript({ unitName: "api", device, path, fsType: "ext4" }));
      expect(first).toEqual({ code: 0, stderr: "" });
      expect(host.mounts()).toEqual(`${device} ${path}\n`);
      expect(host.fstab()).toEqual(cloudLine + ours);
      // A second Service on the same path: no second mount, no second line.
      expect(
        host.run(mountScript({ unitName: "worker", device, path, fsType: "ext4" })).code,
      ).toEqual(0);
      expect(host.mounts()).toEqual(`${device} ${path}\n`);
      expect(host.fstab()).toEqual(cloudLine + ours);

      // The first user leaves: still mounted for the second.
      expect(host.run(unmountScript({ unitName: "api", path })).code).toEqual(0);
      expect(host.mounts()).toEqual(`${device} ${path}\n`);
      expect(host.fstab()).toEqual(cloudLine + ours);
      // The last user leaves: unmounted, our line gone, the server's own line untouched.
      expect(host.run(unmountScript({ unitName: "worker", path })).code).toEqual(0);
      expect(host.mounts()).toEqual("");
      expect(host.fstab()).toEqual(cloudLine);
      rmSync(host.root, { recursive: true, force: true });
    }),
  options,
);

it.live(
  "mount scripts: without a devicePath, the source of the API's mountPath is used and fstab gets its UUID",
  () =>
    Effect.sync(() => {
      const host = scratchHost();
      const actual = join(host.root, "dev", "vdb");
      writeFileSync(actual, "");
      const auto = join(host.root, "mnt", "volume-8");
      const path = join(host.root, "data");
      writeFileSync(host.env.FAKE_MOUNTS, `${actual} ${auto}\n`);
      const result = host.run(
        mountScript({ unitName: "api", device: "", fallbackMount: auto, path, fsType: "xfs" }),
      );
      expect(result).toEqual({ code: 0, stderr: "" });
      expect(host.mounts()).toEqual(`${actual} ${path}\n`);
      expect(host.fstab()).toEqual(`UUID=1234-abcd ${path} xfs defaults,nofail 0 2\n`);
      rmSync(host.root, { recursive: true, force: true });
    }),
  options,
);

it.live(
  "mount scripts: a device that never shows up exits 44 (MountVolumeError) with what the server sees",
  () =>
    Effect.sync(() => {
      const host = scratchHost();
      const path = join(host.root, "data");
      const result = host.run(
        mountScript({ unitName: "api", device: "/dev/disk/by-id/missing", path, fsType: "ext4" }),
      );
      expect(result.code).toEqual(44);
      expect(result.stderr).toContain(
        `volume /dev/disk/by-id/missing could not be mounted at ${path}`,
      );
      expect(host.fstab()).toEqual("");
      rmSync(host.root, { recursive: true, force: true });
    }),
  options,
);

it.live(
  "MountVolume's runtime device is what the kernel mounted at the path (finding Y14)",
  () =>
    Effect.sync(() => {
      const mounts = [
        "/dev/vda1 / ext4 rw,relatime 0 0",
        "/dev/sdb /mnt/HC_auto ext4 rw 0 0",
        "/dev/sdb /data ext4 rw,relatime 0 0",
        "/dev/sdc /my\\040data xfs rw 0 0",
      ].join("\n");
      expect(BetterStack.Cloud.deviceMountedAt("/data", mounts)).toEqual("/dev/sdb");
      expect(BetterStack.Cloud.deviceMountedAt("/my data", mounts)).toEqual("/dev/sdc");
      expect(BetterStack.Cloud.deviceMountedAt("/nothing", mounts)).toEqual("");
    }),
  options,
);

/**
 * A scratch "server" for the health script: `systemctl` answers from
 * `$FAKE/active`, `ss` lists the listener pids in `$FAKE/listeners`, `curl`
 * succeeds when `$FAKE/health` exists, and `ALCHEMY_PROC` is a fake `/proc`
 * with each pid's `cgroup` and `cmdline`.
 */
const healthHost = () => {
  const root = mkdtempSync(join(tmpdir(), "alchemy-health-"));
  const bin = join(root, "bin");
  const fake = join(root, "fake");
  const proc = join(root, "proc");
  for (const dir of [bin, fake, proc]) mkdirSync(dir);
  const tools: Record<string, string> = {
    systemctl: `#!/bin/bash\n[ "$1" = "is-active" ] && { [ -f "$FAKE/active" ]; exit $?; }\necho "fake systemctl $*"\n`,
    journalctl: `#!/bin/bash\necho "fake journal: listen EADDRINUSE"\n`,
    ss: `#!/bin/bash\nwhile read -r pid; do [ -n "$pid" ] && echo "LISTEN 0 511 0.0.0.0:3000 0.0.0.0:* users:((\\"node\\",pid=$pid,fd=21))"; done < "$FAKE/listeners"\n`,
    curl: `#!/bin/bash\n[ -f "$FAKE/health" ]\n`,
    sleep: `#!/bin/bash\nexit 0\n`,
  };
  for (const [tool, body] of Object.entries(tools)) {
    writeFileSync(join(bin, tool), body);
    chmodSync(join(bin, tool), 0o755);
  }
  writeFileSync(join(fake, "listeners"), "");
  const env = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    ALCHEMY_PROC: proc,
    FAKE: fake,
  };
  const process_ = (pid: number, unit: string, cmdline: string) => {
    mkdirSync(join(proc, String(pid)), { recursive: true });
    writeFileSync(join(proc, String(pid), "cgroup"), `0::/system.slice/${unit}.service\n`);
    writeFileSync(join(proc, String(pid), "cmdline"), cmdline.split(" ").join("\0"));
  };
  return {
    root,
    set: (state: { active: boolean; health: boolean; listeners: number[] }) => {
      rmSync(join(fake, "active"), { force: true });
      rmSync(join(fake, "health"), { force: true });
      if (state.active) writeFileSync(join(fake, "active"), "");
      if (state.health) writeFileSync(join(fake, "health"), "");
      writeFileSync(join(fake, "listeners"), state.listeners.map((pid) => `${pid}\n`).join(""));
    },
    process: process_,
    run: (script: string) => {
      const result = spawnSync("bash", ["-c", script], { env, encoding: "utf8", timeout: 10_000 });
      return { code: result.status, stderr: result.stderr };
    },
  };
};

it.live(
  "health script: /health answered by ANOTHER unit on the port is not this unit's health (seen live 2026-12-01)",
  () =>
    Effect.sync(() => {
      const host = healthHost();
      const script = healthScript({
        unitName: "site-b",
        port: 3000,
        attempts: 20,
        intervalSeconds: 1,
      });
      host.process(101, "site-a", "node /opt/site-a/serve-node.mjs");
      host.process(202, "site-b", "node /opt/site-b/serve-node.mjs");

      // The old site holds 3000 and answers /health; the new unit is "active" between restarts.
      host.set({ active: true, health: true, listeners: [101] });
      const conflict = host.run(script);
      expect(conflict.code).toEqual(43);
      expect(conflict.stderr).toContain(
        "unit site-b not ready: port 3000 is held by another process, not by this unit:",
      );
      expect(conflict.stderr).toContain(
        "pid 101: node /opt/site-a/serve-node.mjs [0::/system.slice/site-a.service",
      );
      expect(conflict.stderr).toContain("remove the other one first");
      expect(conflict.stderr).toContain("fake journal: listen EADDRINUSE");
      expect(FOREIGN_PORT_ATTEMPTS).toBeLessThan(20);

      // Its own process on the port, healthy: ready.
      host.set({ active: true, health: true, listeners: [202] });
      expect(host.run(script)).toEqual({ code: 0, stderr: "" });

      // Its own process, /health failing: not ready, after the whole budget.
      host.set({ active: true, health: false, listeners: [202] });
      const sick = host.run(script);
      expect(sick.code).toEqual(43);
      expect(sick.stderr).toContain("unit site-b not ready");
      expect(sick.stderr).not.toContain("held by another process");

      // `ss` names no holder of the port (an `ss` that cannot see it): only a NAMED foreign
      // holder makes the unit unhealthy, so the answer on /health decides, as before the check.
      host.set({ active: true, health: true, listeners: [] });
      expect(host.run(script)).toEqual({ code: 0, stderr: "" });
      host.set({ active: true, health: false, listeners: [] });
      const silent = host.run(script);
      expect(silent.code).toEqual(43);
      expect(silent.stderr).not.toContain("held by another process");
      rmSync(host.root, { recursive: true, force: true });
    }),
  options,
);

it.live(
  "health script: a background unit (no port) only needs to be active",
  () =>
    Effect.sync(() => {
      const host = healthHost();
      const script = healthScript({
        unitName: "worker",
        port: undefined,
        attempts: 3,
        intervalSeconds: 1,
      });
      host.set({ active: true, health: false, listeners: [] });
      expect(host.run(script)).toEqual({ code: 0, stderr: "" });
      host.set({ active: false, health: false, listeners: [] });
      const down = host.run(script);
      expect(down.code).toEqual(43);
      expect(down.stderr).toContain("unit worker not ready");
      rmSync(host.root, { recursive: true, force: true });
    }),
  options,
);
