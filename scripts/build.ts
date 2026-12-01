#!/usr/bin/env bun
// Adapted from alchemy-run/alchemy scripts/package-build.ts (Apache-2.0); modified.
// Package build, modelled on Alchemy's `scripts/package-build.ts` (the
// `exports: { generate: true, worker: true }` mode every provider package uses).
//
//   bun scripts/build.ts                  sync export maps, then compile src/ → lib/
//   bun scripts/build.ts --exports-only   rewrite the export maps in package.json (exports:sync)
//   bun scripts/build.ts --exports-check  fail if the export maps are out of date (exports:check)
//   bun scripts/build.ts --prepack        swap the published export map in (npm `prepack`)
//   bun scripts/build.ts --postpack       restore package.json (npm `postpack`)
//
// Export maps. In the repository `exports` points straight at `src/*.ts`, so
// tests, examples and Bun consumers run from source without a build. The
// published tarball swaps in `publishConfig.exports`, which resolves `types`
// and `default` to the compiled `lib/` output and keeps the `bun` and
// `worker` conditions on source. Both maps are generated from the `src/` tree:
// the root, one entry per directory `index.ts` (`./Incidents`, `./sdk`), and
// `./*` for every other module (`./sdk/services/uptime`). Everything named
// `internal` (an `internal/` directory, `internal.ts`) is blocked from the
// published map.
//
// npm (unlike pnpm) does not apply `publishConfig.exports`, so `prepack`
// writes the published map into `exports` for the duration of `npm pack` /
// `npm publish`, and `postpack` restores the repository manifest.
//
// Publish with npm only. `bun pm pack` / `bun publish` read package.json
// BEFORE running `prepack`, so they would ship the repository's source-only
// `exports`; `prepack` therefore refuses to run under any package manager
// other than npm (detected through `npm_config_user_agent`).
//
// A pack that fails after `prepack` leaves the published manifest in
// package.json and the repository one in `.package.json.prepack`. Every mode
// below refuses to run while that backup exists and prints the one command
// that restores it (`--postpack`), and `exports:check` fails on it, so a
// swapped manifest is never committed or packed twice.
//
// Whatever this script writes into package.json is passed through `oxfmt`
// (which sorts dependency maps), so `format:check` never disagrees with it.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

type ExportTarget = string | null | Record<string, string>;
type ExportMap = Record<string, ExportTarget>;

const root = resolve(import.meta.dirname, "..");
const src = join(root, "src");
const outDir = "./lib/";
const packageJsonPath = join(root, "package.json");

const toPosix = (path: string) => path.split(sep).join("/");

/** Every directory under `src/`, relative to it, sorted. */
const sourceDirectories = (): Array<string> => {
  const found: Array<string> = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory).sort()) {
      const full = join(directory, entry);
      if (statSync(full).isDirectory()) {
        found.push(toPosix(relative(src, full)));
        walk(full);
      }
    }
  };
  walk(src);
  return found;
};

/** Every file under `src/`, relative to it. */
const sourceFiles = (): Array<string> =>
  (readdirSync(src, { recursive: true }) as Array<string>)
    .map(toPosix)
    .filter((file) => statSync(join(src, file)).isFile());

const isInternal = (directory: string) => directory.split("/").includes("internal");

/**
 * Process-entry modules a deploy's generated bundle entry imports
 * (`betterstack-alchemy/Cloud/Bootstrap`), published SOURCE-ONLY like
 * `@alchemy.run/hetzner/Bootstrap`: every condition resolves to the `.ts`
 * source, so the deploying machine's Rolldown compiles it into the bundle
 * (and an optional peer it imports, `@effect/platform-node`, is resolved
 * from the consumer's project, never from `lib/`).
 */
const SOURCE_ONLY = ["Cloud/Bootstrap", "Cloud/ServiceHandler"];

const generateExports = (): ExportMap => {
  const indexes = sourceDirectories()
    .filter((directory) => !isInternal(directory))
    .filter((directory) => existsSync(join(src, directory, "index.ts")))
    .sort((a, b) => a.localeCompare(b));
  return {
    ...(existsSync(join(src, "index.ts")) ? { ".": "./src/index.ts" } : {}),
    ...Object.fromEntries(
      indexes.map((directory) => [`./${directory}`, `./src/${directory}/index.ts`]),
    ),
    ...Object.fromEntries(
      SOURCE_ONLY.filter((module) => existsSync(join(src, `${module}.ts`))).map((module) => [
        `./${module}`,
        `./src/${module}.ts`,
      ]),
    ),
    "./*": "./src/*.ts",
    "./package.json": "./package.json",
  };
};

/** `null` entries blocking everything named `internal` from the published package. */
const internalBlocks = (): ExportMap => {
  const files = sourceFiles();
  return {
    ...Object.fromEntries(
      sourceDirectories()
        .filter((directory) => directory.split("/").at(-1) === "internal")
        .filter((directory) => !isInternal(directory.split("/").slice(0, -1).join("/")))
        .map((directory) => [`./${directory}/*`, null]),
    ),
    ...(files.includes("internal.ts") ? { "./internal": null } : {}),
    ...(files.some(
      (file) => file.endsWith("/internal.ts") && !isInternal(file.slice(0, file.lastIndexOf("/"))),
    )
      ? { "./*/internal": null }
      : {}),
  };
};

const publishExports = (exports: ExportMap): ExportMap => {
  const conditions = Object.entries(exports).map(([subpath, source]): [string, ExportTarget] => {
    // Non-source entries (package.json) publish as-is.
    if (typeof source !== "string" || !source.startsWith("./src/")) return [subpath, source];
    if (SOURCE_ONLY.includes(subpath.slice(2))) {
      return [subpath, { types: source, bun: source, default: source }];
    }
    const output = source.replace(/^\.\/src\//, outDir);
    return [
      subpath,
      {
        types: output.replace(/\.ts$/, ".d.ts"),
        bun: source,
        worker: source,
        default: output.replace(/\.ts$/, ".js"),
      },
    ];
  });
  // Blocks go just before `./*` so the published map reads top to bottom.
  const blocks = Object.entries(internalBlocks());
  return Object.fromEntries(
    conditions.flatMap((entry) => (entry[0] === "./*" ? [...blocks, entry] : [entry])),
  );
};

interface PackageJson {
  exports?: ExportMap;
  publishConfig?: Record<string, unknown>;
  [key: string]: unknown;
}

const readPackageJson = (): { text: string; json: PackageJson } => {
  const text = readFileSync(packageJsonPath, "utf8");
  return { text, json: JSON.parse(text) as PackageJson };
};

/** package.json with freshly generated `exports` and `publishConfig.exports`. */
const withSyncedExports = (json: PackageJson): string => {
  const exports = generateExports();
  const next: PackageJson = {
    ...json,
    exports,
    publishConfig: { ...json.publishConfig, exports: publishExports(exports) },
  };
  return `${JSON.stringify(next, null, 2)}\n`;
};

const run = (command: string, args: Array<string>) => {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.status !== 0) {
    console.error(`${command} ${args.join(" ")} exited with ${result.status ?? result.signal}`);
    process.exit(result.status ?? 1);
  }
};

/** Rewrite package.json in the form `oxfmt` (and so `format:check`) wants. */
const formatPackageJson = () =>
  run(join(root, "node_modules", ".bin", "oxfmt"), [
    "--config",
    join(root, ".oxfmtrc.json"),
    packageJsonPath,
  ]);

/** Write package.json, formatted; returns whether its bytes changed. */
const writePackageJson = (next: string): boolean => {
  const before = readFileSync(packageJsonPath, "utf8");
  writeFileSync(packageJsonPath, next);
  formatPackageJson();
  return readFileSync(packageJsonPath, "utf8") !== before;
};

const syncExports = () => {
  const { text, json } = readPackageJson();
  const next = withSyncedExports(json);
  if (next !== text) writePackageJson(next);
};

const backupName = ".package.json.prepack";
const backupPath = join(root, backupName);
const restoreCommand = `cd ${JSON.stringify(root)} && bun scripts/build.ts --postpack`;

/** Refuse to touch package.json while a previous pack's backup is still there. */
const refuseLeftoverBackup = (action: string) => {
  if (!existsSync(backupPath)) return;
  console.error(
    [
      `${backupName} exists: a previous \`npm pack\` / \`npm publish\` did not finish, and`,
      "package.json still holds the PUBLISHED manifest (exports → lib/). Not " + action + ".",
      "Restore the repository manifest with:",
      "",
      `  ${restoreCommand}`,
      "",
      `(equivalent: cp ${backupName} package.json && rm ${backupName})`,
    ].join("\n"),
  );
  process.exit(1);
};

/**
 * The package manager running a lifecycle script, from `npm_config_user_agent`
 * (`npm/11.6.2 node/v24…`, `bun/1.3.1 npm/? node/v24…`, `pnpm/10…`, `yarn/…`).
 */
const packageManager = (): string | undefined =>
  process.env.npm_config_user_agent?.split(" ")[0]?.split("/")[0];

const mode = process.argv[2];

if (mode !== "--postpack") {
  refuseLeftoverBackup(
    mode === "--exports-check"
      ? "checking the export maps"
      : mode === "--prepack"
        ? "packing"
        : "rewriting package.json",
  );
}

if (mode === "--exports-check") {
  const { json } = readPackageJson();
  const expected = JSON.parse(withSyncedExports(json)) as PackageJson;
  const same =
    JSON.stringify(expected.exports) === JSON.stringify(json.exports) &&
    JSON.stringify(expected.publishConfig?.exports) === JSON.stringify(json.publishConfig?.exports);
  if (!same) {
    console.error("package.json exports are out of date. Run `bun run exports:sync`.");
    process.exit(1);
  }
  console.log("Package exports are up to date.");
} else if (mode === "--exports-only") {
  syncExports();
} else if (mode === "--prepack") {
  const manager = packageManager();
  if (manager !== undefined && manager !== "npm") {
    console.error(
      [
        `Refusing to pack with ${manager}: publish this package with npm (\`npm pack\`, \`npm publish\`).`,
        manager === "bun"
          ? "bun reads package.json before `prepack` runs, so its tarball would carry the\n" +
            "repository's source-only `exports` instead of the published map (lib/ + types)."
          : "The prepack/postpack export-map swap is built and verified for npm only.",
      ].join("\n"),
    );
    process.exit(1);
  }
  syncExports();
  const { text, json } = readPackageJson();
  if (!existsSync(join(root, "lib", "index.js"))) {
    console.error("lib/ is missing. Run `bun run build` before packing.");
    process.exit(1);
  }
  writeFileSync(backupPath, text);
  const { exports: published, ...publishConfig } = (json.publishConfig ?? {}) as {
    exports?: ExportMap;
  } & Record<string, unknown>;
  writePackageJson(`${JSON.stringify({ ...json, exports: published, publishConfig }, null, 2)}\n`);
} else if (mode === "--postpack") {
  if (existsSync(backupPath)) {
    writeFileSync(packageJsonPath, readFileSync(backupPath, "utf8"));
    rmSync(backupPath);
  }
} else if (mode === undefined) {
  const started = performance.now();
  syncExports();
  rmSync(join(root, "lib"), { recursive: true, force: true });
  run(join(root, "node_modules", ".bin", "tsc"), ["-p", "tsconfig.build.json"]);
  console.log(`[build] lib/ written in ${((performance.now() - started) / 1000).toFixed(2)}s`);
} else {
  console.error(`Unknown option: ${mode}`);
  process.exit(2);
}
