// Adapted from @alchemy.run/hetzner@2.0.0-beta.87 (Apache-2.0), src/hosted.ts; modified.
/**
 * The machinery behind `Cloud.Service`, ported from `@alchemy.run/hetzner`'s
 * `hosted.ts` (published 2.0.0-beta.87): bundle the program with Rolldown,
 * then — over one SSH session to a `Cloud.Server` — attach and mount bound
 * volumes, prepare the host (cloud-init, Node.js), copy the archive, env file
 * and systemd unit, start it, and gate the deploy on `/health`.
 *
 * Differences from the Hetzner original, each for a reason:
 * - Volumes are attached through the Better Stack Cloud API
 *   (`attach_volume`, no `automount` flag) and mounted at the device path the
 *   API reports (`devicePath`).
 * - The env file is written in systemd's double-quoted form (ported from
 *   `../refs/alchemy`'s `alchemy/Util/envFile`, not yet published): the
 *   published single-quote form loses `'` and `Redacted` values.
 * - Every remote step that can fail for a known reason exits with its own
 *   code, which maps to a typed error (`ServiceHostSetupFailed`,
 *   `ServiceNotHealthy`, `MountVolumeError`).
 * - Mounts are reference-counted per unit (a marker file per unit under
 *   `/etc/alchemy/mounts/`), so a mount is removed when its last Service
 *   stops binding it.
 * - The unit stops gracefully: `ALCHEMY_SHUTDOWN_TIMEOUT_MS` + a matching
 *   `TimeoutStopSec` (Hetzner's process has no SIGTERM handling).
 * - `RuntimeContext.set` keeps a bound secret `Redacted` in the `env` prop
 *   ({@link createCloudHostRuntimeContext}).
 * - A no-impl (async) Service is bundled with a small `node:http` adapter
 *   (`ServiceHandler.ts`) instead of being copied as-is; `prebuilt: true`
 *   keeps the copy-as-is path for framework server output.
 */
import * as Bundle from "alchemy/Bundle/Bundle";
import {
  matchesPackageRoot,
  normalizeInstallTargets,
  resolvePackageInstallIdentity,
  type PackageInstall,
} from "alchemy/Bundle/InstalledPackages";
import { findCwdForBundle, resolveMainPath } from "alchemy/Bundle/TempRoot";
import * as Output from "alchemy/Output";
import type { ResourceBinding } from "alchemy/Resource";
import { createHostRuntimeContext, type HostRuntimeContext } from "alchemy/Runtime/Process";
import { packEnvValueKeepRedacted } from "alchemy/RuntimeContext";
import {
  contextRootOf,
  extraFileDestination,
  hashExtraFiles,
  isContextRootDest,
  posixRelUnder,
  resolveExtraSource,
} from "alchemy/Util/extraFiles";
import { sha256, sha256Object } from "alchemy/Util/sha256";
import { zipCode, zipFiles, type ZipFile } from "alchemy/Util/zip";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import type * as rolldown from "rolldown";
import type { WaitBudget } from "../internal/budget.ts";
import { waitFor } from "../internal/wait.ts";
import * as Cloud from "../sdk/services/cloud.ts";
import type { ServerBinding } from "./Server.ts";
import { shellQuote, type SshClient, type SshError } from "./Ssh.ts";

export type CloudHostRuntimeContext = HostRuntimeContext;

/**
 * Alchemy's process host context (`createHostRuntimeContext`), except that a
 * value bound through `RuntimeContext.set` (a binding's token, a `Config`
 * read at deploy) keeps its `Redacted` wrapper in the Service's `env` prop
 * (`packEnvValueKeepRedacted` instead of the core host's `packEnvValue`,
 * `alchemy/src/Runtime/Process.ts` `set`). The core host stores the packed
 * secret as a plain string, so the state file and a detailed plan showed it
 * in clear text; kept `Redacted`, state writes it inside the store's
 * redacted marker and the plan renders it redacted. The env file on the
 * server still gets the packed string (the runtime `get` unpacks it), so
 * nothing changes at runtime.
 */
export const createCloudHostRuntimeContext =
  (type: string) =>
  (id: string): HostRuntimeContext => {
    const base = createHostRuntimeContext(type)(id);
    return Object.assign(base, {
      set: (bindingId: string, output: Output.Output) =>
        Effect.sync(() => {
          const key = bindingId.replaceAll(/[^a-zA-Z0-9]/g, "_");
          base.env[key] = output.pipe(Output.map(packEnvValueKeepRedacted));
          return key;
        }),
    });
  };

/** Bundler options for a Service's `main` (rolldown overrides, `pure`, and `install`). */
export interface CloudBuildOptions extends Bundle.BundleConfig {
  /**
   * Native or Node-only packages to `npm install` into the unit instead of
   * bundling them (same shape as Hetzner/Fly/Lambda `build.install`).
   */
  readonly install?: PackageInstall;
}

/** A host file or directory packed into the unit archive. */
export interface ExtraFile {
  readonly source: string;
  readonly destination: string;
}

export interface HostedProgramProps {
  main: string;
  handler?: string;
  isExternal?: boolean;
  /** Copy `main` and `extraFiles` as-is instead of bundling (framework server output). */
  prebuilt?: boolean;
  build?: CloudBuildOptions;
  extraFiles?: ReadonlyArray<ExtraFile>;
}

// ---------------------------------------------------------------------------
// Typed errors
// ---------------------------------------------------------------------------

/** Preparing the server failed: installing the tools the deploy needs, Node.js or Docker. */
export class ServiceHostSetupFailed extends Data.TaggedError("ServiceHostSetupFailed")<{
  readonly message: string;
  /** What failed to install. */
  readonly step: "tools" | "node" | "docker";
  readonly host: string | undefined;
  /** The remote output. */
  readonly output: string;
}> {}

/**
 * The unit did not become active (and, with a `port`, did not answer
 * `GET /health`) within the health budget. `journal` holds the unit's
 * `systemctl status` and its last 80 journal lines.
 */
export class ServiceNotHealthy extends Data.TaggedError("ServiceNotHealthy")<{
  readonly message: string;
  readonly unitName: string;
  readonly journal: string;
}> {}

/**
 * A remote step (waiting for cloud-init and installing tools, installing
 * Node.js or Docker, mounting, starting the unit, the health gate) did not
 * finish within its budget: the SSH command was stopped. `step` names it;
 * budgets are `WaitBudgets` keys `BetterStack.Cloud.Service:step-<step>`.
 */
export class ServiceStepTimeout extends Data.TaggedError("ServiceStepTimeout")<{
  readonly message: string;
  readonly step: string;
  readonly unitName: string;
  readonly host: string | undefined;
}> {}

/** A bound volume could not be attached to the server or mounted at its path. */
export class MountVolumeError extends Data.TaggedError("MountVolumeError")<{
  readonly message: string;
  readonly volumeId: string;
  readonly path: string;
  readonly reason: "missing" | "unformatted" | "attach" | "device" | "mount";
}> {}

/** An `env` key a systemd `EnvironmentFile=` can't hold. */
export class InvalidEnvKey extends Data.TaggedError("InvalidEnvKey")<{
  readonly message: string;
  readonly key: string;
}> {}

/** Exit codes of the remote scripts; each maps to one typed error. */
export const EXIT = {
  tools: 41,
  node: 42,
  unhealthy: 43,
  mount: 44,
  docker: 45,
} as const;

// ---------------------------------------------------------------------------
// Env files (ported from ../refs/alchemy alchemy/Util/envFile.ts)
// ---------------------------------------------------------------------------

/** The variable a container unit lists `-e NAME` for each key in. */
export const DOCKER_ENV = "ALCHEMY_DOCKER_ENV";

/** The string a process reads for an `env` value: strings as-is, `Redacted` unwrapped, the rest JSON. */
export const envString = (value: unknown): string | undefined => {
  const plain = Redacted.isRedacted(value) ? Redacted.value(value) : value;
  if (plain === undefined || plain === null) return undefined;
  return typeof plain === "string" ? plain : JSON.stringify(plain);
};

const validName = /^[A-Za-z_][A-Za-z0-9_]*$/;

const sortedEnv = (env: Record<string, unknown>, reserved?: string) =>
  Effect.gen(function* () {
    const entries = Object.entries(env)
      .flatMap(([key, value]) => {
        const text = envString(value);
        return text === undefined ? [] : [[key, text] as const];
      })
      .sort(([a], [b]) => a.localeCompare(b));
    const invalid = entries.find(([key]) => !validName.test(key) || key === reserved);
    if (invalid) {
      return yield* new InvalidEnvKey({
        key: invalid[0],
        message:
          invalid[0] === DOCKER_ENV
            ? `env key ${DOCKER_ENV} is reserved for the container's docker run arguments`
            : `env key ${JSON.stringify(invalid[0])} isn't a shell-style name ([A-Za-z_][A-Za-z0-9_]*), which systemd needs to set it`,
      });
    }
    return entries;
  });

const envLine = (key: string, text: string) => `${key}="${text.replaceAll(/["\\`$]/g, "\\$&")}"`;

/**
 * A systemd `EnvironmentFile=`, sorted so its hash is stable. Each value is
 * double-quoted: systemd keeps everything inside, newlines included, and
 * unescapes `\"`, `\\`, `\$` and `` \` ``.
 */
export const systemdEnvFile = (env: Record<string, unknown>) =>
  sortedEnv(env).pipe(
    Effect.map((entries) => `${entries.map(([key, text]) => envLine(key, text)).join("\n")}\n`),
  );

/** {@link systemdEnvFile} plus {@link DOCKER_ENV} = `-e NAME …`, so `docker run` copies every value. */
export const containerEnvFile = (env: Record<string, unknown>) =>
  Effect.gen(function* () {
    const entries = yield* sortedEnv(env, DOCKER_ENV);
    return `${[
      ...entries.map(([key, text]) => envLine(key, text)),
      envLine(DOCKER_ENV, entries.map(([key]) => `-e ${key}`).join(" ")),
    ].join("\n")}\n`;
  });

/**
 * The process environment of a unit, in precedence order: binding-injected
 * env, Alchemy's own (`ALCHEMY_STACK_NAME`, `ALCHEMY_STAGE`,
 * `ALCHEMY_PHASE`, `HOST`), `PORT` when a port is declared, then the
 * Service's `env`.
 */
export const composeEnv = (input: {
  readonly bindingEnv: Record<string, unknown>;
  readonly alchemyEnv: Record<string, string>;
  readonly port: number | undefined;
  readonly env: Record<string, unknown> | undefined;
}): Record<string, unknown> => ({
  ...input.bindingEnv,
  ...input.alchemyEnv,
  ...(input.port !== undefined ? { PORT: String(input.port) } : {}),
  ...input.env,
});

// ---------------------------------------------------------------------------
// Bindings
// ---------------------------------------------------------------------------

/** A volume bound with `Cloud.MountVolume`. */
export interface BoundVolume {
  readonly volumeId: string;
  readonly path: string;
}

/** Merge the env and (deduplicated) volumes of every active binding. */
export const collectBindingState = (bindings: ReadonlyArray<ResourceBinding<ServerBinding>>) => {
  const active = bindings.filter((binding) => (binding as { action?: string }).action !== "delete");
  const env = active
    .map((binding) => binding?.data?.env)
    .reduce<Record<string, any>>((acc, value) => ({ ...acc, ...value }), {});
  const volumes: Array<BoundVolume> = [];
  const seen = new Set<string>();
  for (const binding of active) {
    for (const volume of binding?.data?.volumes ?? []) {
      const key = `${volume.volumeId}:${volume.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      volumes.push({ volumeId: String(volume.volumeId), path: volume.path });
    }
  }
  return { env, volumes };
};

// ---------------------------------------------------------------------------
// Bundling
// ---------------------------------------------------------------------------

const matchesConfiguredExternal = (
  external: rolldown.InputOptions["external"],
  moduleId: string,
  parentId: string | undefined,
  isResolved: boolean,
): boolean => {
  if (external === undefined) return false;
  if (typeof external === "function") {
    return external(moduleId, parentId, isResolved) === true;
  }
  const matchers = Array.isArray(external) ? external : [external];
  return matchers.some((matcher) =>
    typeof matcher === "string" ? matcher === moduleId : matcher.test(moduleId),
  );
};

export { extraFileDestination };

const skipExtraPath = (relative: string) =>
  relative
    .replaceAll("\\", "/")
    .split("/")
    .some(
      (segment) =>
        segment === "node_modules" || segment === ".git" || segment.startsWith(".alchemy"),
    );

const toSharedExtraFiles = (extraFiles: ReadonlyArray<ExtraFile> | undefined) =>
  extraFiles?.map((file) => ({ source: file.source, dest: file.destination }));

const collectExtraFiles = Effect.fn(function* (extraFiles: ReadonlyArray<ExtraFile> | undefined) {
  if (extraFiles === undefined || extraFiles.length === 0) return [] as ZipFile[];
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: ZipFile[] = [];
  for (const extra of extraFiles) {
    const dest = extraFileDestination(extra.destination);
    const source = resolveExtraSource(extra.source, path);
    if (!(yield* fs.exists(source))) continue;
    const rootStat = yield* fs.stat(source);
    const skip = isContextRootDest(dest)
      ? (relative: string) =>
          relative
            .replaceAll("\\", "/")
            .split("/")
            .some((segment) => segment === ".git" || segment.startsWith(".alchemy"))
      : skipExtraPath;
    if (rootStat.type === "File") {
      files.push({
        path: isContextRootDest(dest) ? path.basename(source) : dest,
        content: yield* fs.readFile(source),
      });
      continue;
    }
    const names = yield* fs.readDirectory(source, { recursive: true });
    for (const name of names) {
      if (skip(name)) continue;
      const full = path.join(source, name);
      const stat = yield* fs.stat(full);
      if (stat.type !== "File") continue;
      const posixName = name.replaceAll("\\", "/");
      files.push({
        path: isContextRootDest(dest) ? posixName : `${dest}/${posixName}`.replaceAll(/\/+/g, "/"),
        content: yield* fs.readFile(full),
      });
    }
  }
  return files;
});

/** The module the generated entry of an Effect Service imports (source-only export). */
export const BOOTSTRAP_MODULE = "betterstack-alchemy/Cloud/Bootstrap";
/** The module the generated entry of an async Service imports (no Effect runtime). */
export const HANDLER_MODULE = "betterstack-alchemy/Cloud/ServiceHandler";

/**
 * The generated entry of an Effect Service: imports only
 * `betterstack-alchemy/Cloud/Bootstrap` and the user's `main` (see
 * `alchemy/Runtime/Bootstrap` for why the entry imports nothing else).
 */
export const effectEntry =
  (handler: string) =>
  (importPath: string): string =>
    `
import { bootstrap } from "${BOOTSTRAP_MODULE}";
import { ${handler} as entrypoint } from ${JSON.stringify(importPath)};

await bootstrap(entrypoint);
`;

/**
 * The generated entry of an async Service: a `node:http` adapter for a
 * `{ fetch(request, env) }` default export, or nothing more for a plain
 * Node program (importing it runs it).
 */
export const asyncEntry =
  (handler: string) =>
  (importPath: string): string =>
    `
import { serveHandler } from "${HANDLER_MODULE}";
import * as entry from ${JSON.stringify(importPath)};

await serveHandler(entry, ${JSON.stringify(handler)});
`;

/** A bundled program: the zip archive, its content hash and the entry's path inside it. */
export interface BundledProgram {
  readonly archive: Uint8Array<ArrayBufferLike>;
  readonly hash: string;
  readonly entryRel: string;
}

export const createCloudHostedSupport = ({
  stackName,
  stage,
  virtualEntryPlugin,
}: {
  stackName: string;
  stage: string;
  virtualEntryPlugin: (content: (importPath: string) => string) => rolldown.Plugin;
}) => {
  const alchemyEnv = {
    ALCHEMY_STACK_NAME: stackName,
    ALCHEMY_STAGE: stage,
    ALCHEMY_PHASE: "runtime",
    HOST: "0.0.0.0",
  };

  const bundleProgram = Effect.fn(function* (props: HostedProgramProps) {
    const handler = props.handler ?? "default";
    const realMain = yield* resolveMainPath(props.main);
    const cwd = yield* findCwdForBundle(realMain);

    const requested = yield* normalizeInstallTargets(props.build?.install);
    const installRoots = new Set(Object.keys(requested));
    const configuredExternal = props.build?.input?.external;

    const toBytes = (content: string | Uint8Array<ArrayBufferLike>) =>
      typeof content === "string" ? new TextEncoder().encode(content) : content;
    const extraFiles = yield* collectExtraFiles(props.extraFiles);
    const identity =
      Object.keys(requested).length > 0
        ? yield* resolvePackageInstallIdentity({ cwd, requested })
        : undefined;
    const install =
      identity !== undefined && Object.keys(identity.resolved).length > 0
        ? identity.resolved
        : undefined;
    const packageJson =
      install === undefined
        ? undefined
        : `${JSON.stringify({ private: true, type: "module", dependencies: install }, null, 2)}\n`;
    const installFiles =
      packageJson !== undefined
        ? [{ path: "package.json", content: new TextEncoder().encode(packageJson) }]
        : [];

    // Framework server output: already a complete Node program. Pack the
    // tree as built so relative imports survive.
    if (props.prebuilt) {
      const fs = yield* FileSystem.FileSystem;
      const pathMod = yield* Path.Path;
      const extras = toSharedExtraFiles(props.extraFiles) ?? [];
      const contextRoot = contextRootOf(realMain, extras, pathMod, (source) =>
        resolveExtraSource(source, pathMod),
      );
      // `realMain` is a real path (`resolveMainPath`); compare like with like,
      // or a root reached through a symlink (macOS `/var` → `/private/var`)
      // puts the entry at the archive root, away from the assets it serves.
      const root = yield* fs.realPath(contextRoot).pipe(Effect.orElseSucceed(() => contextRoot));
      const entryRel = posixRelUnder(root, realMain, pathMod) ?? pathMod.basename(realMain);
      const entryBytes = yield* fs.readFile(realMain);
      const zipEntries: ZipFile[] = [
        ...extraFiles.filter(
          (file) => !(file.path === "package.json" && packageJson !== undefined),
        ),
        ...installFiles,
      ];
      if (!zipEntries.some((file) => file.path === entryRel)) {
        zipEntries.push({ path: entryRel, content: entryBytes });
      }
      const archive = yield* zipFiles(zipEntries);
      const hash = yield* sha256Object({
        bundle: yield* sha256(entryBytes),
        extra: yield* hashExtraFiles(toSharedExtraFiles(props.extraFiles)),
        packageJson: packageJson ?? "",
        entryRel,
      });
      return { archive, hash, entryRel } satisfies BundledProgram;
    }

    const entry = props.isExternal ? asyncEntry(handler) : effectEntry(handler);
    const bundleOutput = yield* Bundle.build(
      {
        ...props.build?.input,
        input: realMain,
        cwd,
        platform: "node",
        external: (moduleId, parentId, isResolved) => {
          if (moduleId === "bun" || moduleId.startsWith("bun:")) return true;
          for (const root of installRoots) {
            if (matchesPackageRoot(moduleId, root)) return true;
          }
          return matchesConfiguredExternal(configuredExternal, moduleId, parentId, isResolved);
        },
        resolve: {
          conditionNames: [...Bundle.NODE_CONDITION_NAMES],
          ...props.build?.input?.resolve,
        },
        plugins: [props.build?.input?.plugins, virtualEntryPlugin(entry)],
      },
      {
        ...props.build?.output,
        format: "esm",
        sourcemap: props.build?.output?.sourcemap ?? false,
        minify: props.build?.output?.minify ?? false,
        entryFileNames: "index.mjs",
        // Preserve init order for framework SSR bundles.
        strictExecutionOrder: true,
        keepNames: true,
      },
      props.build,
    );
    const [entryFile, ...chunkFiles] = bundleOutput.files;
    const archive = yield* zipCode(toBytes(entryFile.content), [
      ...chunkFiles.map((file) => ({ path: file.path, content: toBytes(file.content) })),
      ...extraFiles,
      ...installFiles,
    ]);
    const hash = yield* sha256Object({
      bundle: bundleOutput.hash,
      extra: yield* hashExtraFiles(toSharedExtraFiles(props.extraFiles)),
      packageJson: packageJson ?? "",
    });
    return { archive, hash, entryRel: "index.mjs" } satisfies BundledProgram;
  });

  return { alchemyEnv, bundleProgram };
};

// ---------------------------------------------------------------------------
// Unit files
// ---------------------------------------------------------------------------

/**
 * How long a unit has to stop (SIGTERM → exit): the process drains HTTP and
 * flushes finalizers within it (`ALCHEMY_SHUTDOWN_TIMEOUT_MS`, read by
 * `Cloud/Bootstrap` and `Cloud/ServiceHandler`), and systemd's
 * `TimeoutStopSec` matches it before SIGKILL.
 */
export const SHUTDOWN_TIMEOUT_MS = 30_000;

/** Where a unit's files live on the server. */
export const appDirOf = (unitName: string) => `/opt/${unitName}`;

/** The systemd unit of a program Service. */
export const renderUnit = (input: {
  unitName: string;
  entryRel: string;
  mounts?: ReadonlyArray<string>;
}) => {
  const appDir = appDirOf(input.unitName);
  const mounts =
    input.mounts !== undefined && input.mounts.length > 0
      ? `RequiresMountsFor=${input.mounts.join(" ")}\n`
      : "";
  return `[Unit]
Description=Alchemy Better Stack Cloud Service ${input.unitName}
After=network-online.target
Wants=network-online.target
${mounts}
[Service]
Type=simple
WorkingDirectory=${appDir}
EnvironmentFile=-${appDir}/env
Environment=HOST=0.0.0.0
Environment=ALCHEMY_SHUTDOWN_TIMEOUT_MS=${SHUTDOWN_TIMEOUT_MS}
ExecStart=/usr/bin/env node ${appDir}/${input.entryRel}
KillSignal=SIGTERM
TimeoutStopSec=${SHUTDOWN_TIMEOUT_MS / 1000}
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`;
};

/** The systemd unit of a container Service: `docker run` on the host network. */
export const renderImageUnit = (input: { unitName: string; mounts?: ReadonlyArray<string> }) => {
  const appDir = appDirOf(input.unitName);
  const volumes = (input.mounts ?? []).map((path) => ` -v ${path}:${path}`).join("");
  const mounts =
    input.mounts !== undefined && input.mounts.length > 0
      ? `RequiresMountsFor=${input.mounts.join(" ")}\n`
      : "";
  return `[Unit]
Description=Alchemy Better Stack Cloud Service ${input.unitName}
After=network-online.target docker.service
Wants=network-online.target
Requires=docker.service
${mounts}
[Service]
Type=simple
EnvironmentFile=${appDir}/env
ExecStartPre=-/usr/bin/docker rm -f ${input.unitName}
ExecStart=/bin/sh -c 'exec docker run --rm --name ${input.unitName} --network host${volumes} $${DOCKER_ENV} "$(cat ${appDir}/image)"'
ExecStop=/usr/bin/docker stop -t ${SHUTDOWN_TIMEOUT_MS / 1000 - 5} ${input.unitName}
TimeoutStopSec=${SHUTDOWN_TIMEOUT_MS / 1000}
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`;
};

// ---------------------------------------------------------------------------
// Remote steps
// ---------------------------------------------------------------------------

/** One shell word, single-quoted: nothing inside expands (finding Y10). */
const q = shellQuote;

/** Retry `true` until SSH answers, within `budget`. */
export const waitForSsh = (ssh: SshClient, budget: WaitBudget) => {
  const interval = Duration.fromInputUnsafe(budget.interval);
  const times = Math.max(
    1,
    Math.ceil(
      Duration.toMillis(Duration.fromInputUnsafe(budget.timeout)) /
        Math.max(1, Duration.toMillis(interval)),
    ),
  );
  return ssh.exec("true").pipe(
    Effect.retry({
      // A host key mismatch won't fix itself (the server was already proven): fail at once.
      while: (e) => e._tag === "SshError" && e.reason !== "host-key-mismatch",
      times,
      schedule: Schedule.spaced(interval),
    }),
  );
};

/** Let cloud-init finish (it holds the dpkg lock), then make sure the tools the deploy uses exist. */
export const toolsScript = (appDir: string) =>
  [
    `set -uo pipefail`,
    `export HOME=/root`,
    `mkdir -p ${q(appDir)}`,
    // A fresh server's bootstrap (`DEPLOY_BOOTSTRAP` in `Server.ts`) installs
    // these same packages from cloud-init and holds the dpkg lock while it
    // runs; let it finish instead of racing it.
    `if command -v cloud-init >/dev/null 2>&1; then cloud-init status --wait >/dev/null 2>&1 || true; fi`,
    `if ! command -v curl >/dev/null 2>&1 || ! command -v unzip >/dev/null 2>&1 || [ ! -f /etc/ssl/certs/ca-certificates.crt ]; then`,
    `  apt-get -o DPkg::Lock::Timeout=300 update`,
    `  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y curl unzip ca-certificates`,
    `fi`,
    `for tool in curl unzip; do`,
    `  if ! command -v "$tool" >/dev/null 2>&1; then echo "$tool install failed" >&2; exit ${EXIT.tools}; fi`,
    `done`,
  ].join("\n");

/** Install Node.js 26 from NodeSource when missing or older (a server with its own `userData`, or a failed bootstrap). */
export const nodeScript = [
  `set -uo pipefail`,
  `export HOME=/root`,
  `if ! command -v node >/dev/null 2>&1 || ! node -e 'process.exit(Number(process.versions.node.split(".")[0])<26?1:0)'; then`,
  `  for attempt in 1 2 3 4 5; do`,
  `    curl -fsSL https://deb.nodesource.com/setup_26.x | bash - && DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y nodejs && break`,
  `    sleep 5`,
  `  done`,
  `fi`,
  `if ! command -v node >/dev/null 2>&1; then echo "node install failed" >&2; exit ${EXIT.node}; fi`,
].join("\n");

/** Install Docker when missing (container Services). */
export const dockerScript = [
  `set -uo pipefail`,
  `export HOME=/root`,
  `if ! command -v docker >/dev/null 2>&1; then`,
  `  for attempt in 1 2 3 4 5; do`,
  `    apt-get -o DPkg::Lock::Timeout=300 update && DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y docker.io && break`,
  `    sleep 5`,
  `  done`,
  `fi`,
  `if ! command -v docker >/dev/null 2>&1; then echo "docker install failed" >&2; exit ${EXIT.docker}; fi`,
  `systemctl enable --now docker`,
].join("\n");

/** Unpack the archive over a clean app dir (keeping `env` and the archive), install, (re)start. */
export const startScript = (unitName: string) => {
  const appDir = appDirOf(unitName);
  return [
    `set -euo pipefail`,
    `export HOME=/root`,
    `if ! command -v node >/dev/null 2>&1; then echo "node missing at start" >&2; exit ${EXIT.node}; fi`,
    `find ${q(appDir)} -mindepth 1 -maxdepth 1 ! -name env ! -name bundle.zip -exec rm -rf {} +`,
    `unzip -o -q ${q(`${appDir}/bundle.zip`)} -d ${q(appDir)}`,
    `if [ -f ${q(`${appDir}/package.json`)} ]; then`,
    `  (cd ${q(appDir)} && npm install --omit=dev --no-fund --no-audit)`,
    `fi`,
    `systemctl daemon-reload`,
    `systemctl enable --now ${unitName}.service`,
    `systemctl restart ${unitName}.service`,
  ].join("\n");
};

/** Load the image archive into Docker and (re)start the container unit. */
export const startImageScript = (unitName: string) => {
  const appDir = appDirOf(unitName);
  return [
    `set -euo pipefail`,
    `IMAGE="$(docker load -i ${appDir}/image.tar | sed -n 's/^Loaded image: //p' | tail -1)"`,
    `echo "$IMAGE" > ${q(`${appDir}/image`)}`,
    `systemctl daemon-reload`,
    `systemctl enable ${unitName}.service`,
    `systemctl restart ${unitName}.service`,
  ].join("\n");
};

/**
 * How many consecutive health attempts may find the port held by a process
 * outside the unit before the deploy fails (instead of waiting out the whole
 * health budget for a port that will not come free).
 */
export const FOREIGN_PORT_ATTEMPTS = 5;

/**
 * Wait until the unit is active and, with a `port`, the unit's OWN process
 * listens on it and `GET /health` answers 2xx — `attempts` tries
 * `intervalSeconds` apart. Otherwise print the unit's status and journal and
 * exit {@link EXIT.unhealthy}.
 *
 * "Its own process": every listener on the port (`ss -ltnp`) runs in the
 * unit's cgroup (`/proc/<pid>/cgroup` names `/<unit>.service`). Without
 * that, another unit already on the port (a second Service or website on the
 * same port, or the site a renamed one replaces, which the engine deletes
 * only after creating the new one) answers `/health` while the new unit
 * crash-loops on `EADDRINUSE`, and the deploy reports success (seen live on
 * 2026-12-01). A port held by another process for
 * {@link FOREIGN_PORT_ATTEMPTS} attempts in a row fails the deploy with the
 * holder's pid, command line and cgroup. Servers without `ss` (iproute2)
 * skip the ownership check, and so does an attempt where `ss` names no
 * holder of the port: only a named foreign holder makes the unit unhealthy. `ALCHEMY_PROC` overrides `/proc` (tests only).
 */
export const healthScript = (input: {
  unitName: string;
  port: number | undefined;
  attempts: number;
  intervalSeconds: number;
}) => {
  const unit = `${input.unitName}.service`;
  const report = [
    `systemctl status ${unit} --no-pager >&2 || true`,
    `journalctl -u ${unit} -n 80 --no-pager >&2 || true`,
    `exit ${EXIT.unhealthy}`,
  ];
  if (input.port === undefined) {
    return [
      `set -uo pipefail`,
      `for attempt in $(seq 1 ${input.attempts}); do`,
      `  if systemctl is-active --quiet ${unit} && true; then exit 0; fi`,
      `  sleep ${input.intervalSeconds}`,
      `done`,
      `echo "unit ${input.unitName} not ready" >&2`,
      ...report,
    ].join("\n");
  }
  const port = String(input.port);
  return [
    `set -uo pipefail`,
    `PROC="\${ALCHEMY_PROC:-/proc}"`,
    `foreign=0`,
    `for attempt in $(seq 1 ${input.attempts}); do`,
    `  ours=""; holders=""`,
    `  if command -v ss >/dev/null 2>&1; then`,
    `    for pid in $(ss -Hltnp "sport = :${port}" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u); do`,
    `      if grep -qF "/${unit}" "$PROC/$pid/cgroup" 2>/dev/null; then ours=1; else holders="$holders $pid"; fi`,
    `    done`,
    `  else`,
    `    ours=1`,
    `  fi`,
    `  if [ -n "$holders" ] && [ -z "$ours" ]; then foreign=$((foreign + 1)); else foreign=0; fi`,
    `  if [ "$foreign" -ge ${FOREIGN_PORT_ATTEMPTS} ]; then`,
    `    echo "unit ${input.unitName} not ready: port ${port} is held by another process, not by this unit:" >&2`,
    `    for pid in $holders; do echo "  pid $pid: $(tr '\\0' ' ' < "$PROC/$pid/cmdline" 2>/dev/null) [$(cat "$PROC/$pid/cgroup" 2>/dev/null)]" >&2; done`,
    `    echo "Two Services cannot listen on one port on a server: remove the other one first (a deploy without it), or give this one another port." >&2`,
    ...report.map((line) => `    ${line}`),
    `  fi`,
    // Unhealthy only on evidence: another process holds the port and the unit does not. When
    // `ss` names no holder at all, the answer on /health decides, as it did before this check.
    `  if systemctl is-active --quiet ${unit} && { [ -z "$holders" ] || [ -n "$ours" ]; } && curl -sf -o /dev/null --max-time 5 http://127.0.0.1:${port}/health; then exit 0; fi`,
    `  sleep ${input.intervalSeconds}`,
    `done`,
    `echo "unit ${input.unitName} not ready" >&2`,
    ...report,
  ].join("\n");
};

/** The marker directory (under `$MARKERS`) reference-counting the units that mount `path`. */
export const mountMarkerDir = (path: string) =>
  `$MARKERS/${path.replaceAll(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "root"}`;

/**
 * The files the mount scripts edit. Overridable through the environment
 * only so tests can run the scripts against a scratch fstab.
 */
const mountPrelude = [
  `FSTAB="\${ALCHEMY_FSTAB:-/etc/fstab}"`,
  `MARKERS="\${ALCHEMY_MOUNTS:-/etc/alchemy/mounts}"`,
];

/**
 * Mount the volume at `path` (`mkdir`, `mount`, an `/etc/fstab` line with
 * `defaults,nofail`) unless something is mounted there already, and record
 * that `unitName` uses the mount.
 *
 * The device is the API's `devicePath`; when it is empty or does not exist
 * on the server, the source of `fallbackMount` (the API's `mountPath`, where
 * the volume's own `autoMount` put it) is used. A device mounted somewhere
 * else is unmounted from there first. Only OUR fstab line (second field ==
 * `path`) is ever added or removed; a line the server's `autoMount` wrote for
 * its own mount point is left alone (at worst the device is mounted at both
 * after a reboot, which ext4/xfs allow).
 */
export const mountScript = (input: {
  unitName: string;
  device: string;
  path: string;
  fsType: string;
  fallbackMount?: string | undefined;
}) => {
  const path = q(input.path);
  const fs = q(input.fsType);
  const marker = mountMarkerDir(input.path);
  const fallback = q(input.fallbackMount ?? "");
  return [
    `set -uo pipefail`,
    ...mountPrelude,
    `mkdir -p ${path}`,
    `DEV=${q(input.device)}`,
    `resolve_dev() {`,
    `  if [ -n "$DEV" ] && [ -e "$DEV" ]; then return 0; fi`,
    `  if [ -n ${fallback} ]; then`,
    `    src="$(findmnt -n -o SOURCE ${fallback} 2>/dev/null | head -1 || true)"`,
    `    if [ -n "$src" ]; then DEV="$src"; return 0; fi`,
    `  fi`,
    `  return 1`,
    `}`,
    `if ! findmnt -n ${path} >/dev/null 2>&1; then`,
    `  udevadm settle --timeout=10 2>/dev/null || true`,
    `  mounted=0`,
    `  for i in 1 2 3 4 5 6 7 8 9 10; do`,
    // A sibling Service sharing the same (volume, path) may have mounted it
    // between iterations: that IS the desired state.
    `    if findmnt -n ${path} >/dev/null 2>&1; then mounted=1; break; fi`,
    `    if resolve_dev; then`,
    `      current="$(findmnt -n -o TARGET --source "$DEV" 2>/dev/null | head -1 || true)"`,
    `      if [ -n "$current" ] && [ "$current" != ${path} ]; then umount "$current" 2>/dev/null || true; fi`,
    `      if mount -t ${fs} "$DEV" ${path}; then mounted=1; break; fi`,
    `    fi`,
    `    sleep "\${ALCHEMY_MOUNT_RETRY_SECONDS:-2}"`,
    `  done`,
    `  if [ "$mounted" != 1 ]; then`,
    `    printf 'volume %s could not be mounted at %s\\n' ${q(input.device || input.fallbackMount || "(no device)")} ${path} >&2`,
    `    ls -l /dev/disk/by-id >&2 2>/dev/null || true`,
    `    findmnt >&2 2>/dev/null || true`,
    `    exit ${EXIT.mount}`,
    `  fi`,
    `fi`,
    // The fstab source: the stable by-id path when the API gave one, else the filesystem UUID.
    `if [ -n ${q(input.device)} ]; then SRC=${q(input.device)}; else SRC="UUID=$(blkid -s UUID -o value "$(findmnt -n -o SOURCE ${path} | head -1)")"; fi`,
    `if ! awk -v p=${path} '$2 == p { found = 1 } END { exit !found }' "$FSTAB"; then`,
    `  printf '%s %s %s defaults,nofail 0 2\\n' "$SRC" ${path} ${fs} >> "$FSTAB"`,
    `fi`,
    `mkdir -p "${marker}" && touch "${marker}/${input.unitName}"`,
  ].join("\n");
};

/**
 * Stop `unitName` using the mount at `path`; when no other unit uses it,
 * unmount it and drop the `/etc/fstab` line this Service wrote (second field
 * `path`, options `defaults,nofail`), leaving every other line alone.
 */
export const unmountScript = (input: { unitName: string; path: string }) => {
  const marker = mountMarkerDir(input.path);
  const path = q(input.path);
  return [
    `set -uo pipefail`,
    ...mountPrelude,
    `rm -f "${marker}/${input.unitName}"`,
    `if [ -z "$(ls -A "${marker}" 2>/dev/null)" ]; then`,
    `  if findmnt -n ${path} >/dev/null 2>&1; then umount ${path} || umount -l ${path} || true; fi`,
    `  awk -v p=${path} '!($2 == p && $4 == "defaults,nofail")' "$FSTAB" > "$FSTAB.alchemy" && cat "$FSTAB.alchemy" > "$FSTAB" && rm -f "$FSTAB.alchemy"`,
    `  rmdir "${marker}" 2>/dev/null || true`,
    `fi`,
  ].join("\n");
};

/** Stop, disable and remove a unit and its files. Never fails. */
export const removeScript = (unitName: string) =>
  [
    `systemctl disable --now ${unitName}.service || true`,
    `docker rm -f ${unitName} >/dev/null 2>&1 || true`,
    `rm -f /etc/systemd/system/${unitName}.service`,
    `rm -rf ${q(appDirOf(unitName))}`,
    `systemctl daemon-reload || true`,
  ].join("\n");

/** Map a remote script's exit code to its typed error; anything else stays an `SshError`. */
export const classifyExit =
  (context: { unitName: string; host: string | undefined; volume?: BoundVolume }) =>
  (
    error: SshError,
  ): Effect.Effect<
    never,
    ServiceHostSetupFailed | ServiceNotHealthy | MountVolumeError | SshError
  > => {
    const output = [error.stderr ?? "", error.message].filter(Boolean).join("\n").trim();
    switch (error.code) {
      case EXIT.tools:
        return Effect.fail(
          new ServiceHostSetupFailed({
            step: "tools",
            host: context.host,
            output,
            message: `installing curl/unzip on ${context.host} failed:\n${output}`,
          }),
        );
      case EXIT.node:
        return Effect.fail(
          new ServiceHostSetupFailed({
            step: "node",
            host: context.host,
            output,
            message: `Node.js is not installed on ${context.host} and installing it (NodeSource 26.x) failed. A server created with its own userData does not get Alchemy's bootstrap; preinstall Node.js >= 26 there or let the deploy reach deb.nodesource.com:\n${output}`,
          }),
        );
      case EXIT.docker:
        return Effect.fail(
          new ServiceHostSetupFailed({
            step: "docker",
            host: context.host,
            output,
            message: `installing Docker on ${context.host} failed:\n${output}`,
          }),
        );
      case EXIT.unhealthy:
        return Effect.fail(
          new ServiceNotHealthy({
            unitName: context.unitName,
            journal: error.stderr ?? "",
            message: `unit ${context.unitName} did not become healthy. Its status and journal:\n${error.stderr ?? output}`,
          }),
        );
      case EXIT.mount:
        return Effect.fail(
          new MountVolumeError({
            volumeId: context.volume?.volumeId ?? "",
            path: context.volume?.path ?? "",
            reason: "mount",
            message: `mounting volume ${context.volume?.volumeId} at ${context.volume?.path} failed:\n${output}`,
          }),
        );
      default:
        return Effect.fail(error);
    }
  };

// ---------------------------------------------------------------------------
// Volume attachment (Cloud API)
// ---------------------------------------------------------------------------

/**
 * Attach `volumeId` to `serverId` unless it is attached there already
 * (detaching it from another server first) and wait until the API reports it
 * attached (`attach` budget); then wait, within the much shorter `device`
 * budget, until it reports where the volume is on the server (`devicePath`,
 * or `mountPath` when the server mounted it itself). Returns the device, the
 * server's own mount point, and the filesystem.
 */
export const ensureAttached = Effect.fn(function* (input: {
  volume: BoundVolume;
  serverId: string;
  availabilityZone: string | undefined;
  attach: WaitBudget;
  device: WaitBudget;
}) {
  const az = input.availabilityZone;
  const id = input.volume.volumeId;
  const fail = (reason: MountVolumeError["reason"], message: string) =>
    new MountVolumeError({ volumeId: id, path: input.volume.path, reason, message });
  const observe = Cloud.getVolume({ id, availabilityZone: az }).pipe(
    Effect.map((volume) => (volume.status === "destroyed" ? undefined : volume)),
    Effect.catchTag("NotFound", () => Effect.succeed(undefined)),
  );
  let volume = yield* observe;
  if (volume === undefined) {
    return yield* fail("missing", `volume ${id} does not exist`);
  }
  if ((volume.format ?? null) === null) {
    return yield* fail(
      "unformatted",
      `volume ${id} has no filesystem: create it with format "ext4" or "xfs" to mount it`,
    );
  }
  const attachedHere = (v: Cloud.Volume | undefined) =>
    v !== undefined && v.status === "attached" && v.serverId === input.serverId;
  const located = (v: Cloud.Volume) =>
    (typeof v.devicePath === "string" && v.devicePath.length > 0) ||
    (typeof v.mountPath === "string" && v.mountPath.length > 0);
  if (!attachedHere(volume)) {
    const settled = (v: Cloud.Volume | undefined) =>
      v === undefined ||
      v.status === "attached" ||
      v.status === "available" ||
      v.status === "failed";
    // Something else is in progress (a create, a resize): let it settle.
    volume = yield* waitFor(
      observe,
      { until: settled, ...input.attach },
      { resourceType: "BetterStack.Cloud.Service", phase: "volume settle" },
    );
    if (
      volume !== undefined &&
      volume.status === "attached" &&
      volume.serverId !== input.serverId
    ) {
      yield* Cloud.detachVolume({ id, availabilityZone: az });
      volume = yield* waitFor(
        observe,
        { until: (v) => v === undefined || v.status === "available", ...input.attach },
        { resourceType: "BetterStack.Cloud.Service", phase: "volume detach" },
      );
    }
    if (volume !== undefined && volume.status === "available") {
      yield* Cloud.attachVolume({ id, availabilityZone: az, serverId: input.serverId });
    }
    // Not `available` as a failure: right after the attach call the API may
    // still answer the old state for a read or two.
    volume = yield* waitFor(
      observe,
      {
        until: (v) => v === undefined || attachedHere(v),
        failWhen: (v) => v.status === "failed",
        ...input.attach,
      },
      { resourceType: "BetterStack.Cloud.Service", phase: "volume attach" },
    ).pipe(
      Effect.catchTag(["WaitTimeout", "WaitFailed"], (error) =>
        Effect.fail(
          fail("attach", `attaching volume ${id} to server ${input.serverId}: ${error.message}`),
        ),
      ),
    );
    if (volume === undefined) return yield* fail("missing", `volume ${id} disappeared`);
  }
  if (!located(volume)) {
    volume = yield* waitFor(
      observe,
      { until: (v) => v === undefined || located(v), ...input.device },
      { resourceType: "BetterStack.Cloud.Service", phase: "volume device" },
    ).pipe(
      Effect.catchTag(["WaitTimeout", "WaitFailed"], () =>
        Effect.fail(
          fail(
            "device",
            `volume ${id} is attached to server ${input.serverId}, but the API reported neither its devicePath nor a mountPath within ${Duration.format(Duration.fromInputUnsafe(input.device.timeout))}; check \`ls -l /dev/disk/by-id\` on the server and deploy again`,
          ),
        ),
      ),
    );
    if (volume === undefined) return yield* fail("missing", `volume ${id} disappeared`);
  }
  return {
    device: typeof volume.devicePath === "string" ? volume.devicePath : "",
    fallbackMount:
      typeof volume.mountPath === "string" && volume.mountPath.length > 0
        ? volume.mountPath
        : undefined,
    fsType: volume.format === "xfs" ? "xfs" : "ext4",
  };
});
