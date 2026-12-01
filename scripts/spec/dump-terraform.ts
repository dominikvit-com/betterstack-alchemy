#!/usr/bin/env bun
/**
 * dump-terraform -- exact wire bindings and attribute schemas of Better Stack's Terraform provider,
 * as JSON, into `spec/manual/source/terraform-dump.json`.
 *
 * The provider's `internal/provider` package carries every fact as Go values (bindings.go) and
 * framework schemas (resource_*.go / data_source_*.go). Rather than regex them, this compiles
 * `scripts/spec/terraform-dump/zz_alchemy_dump_test.go` INTO that package with `go test -overlay`
 * (the reference checkout is never modified) and lets it marshal the values and call Schema().
 *
 * Needs Go (the checkout's go.mod pins its toolchain; GOTOOLCHAIN=auto fetches it).
 *
 *   REFS_DIR=../refs bun scripts/spec/dump-terraform.ts
 *
 * The dump is committed, so `generate.ts` runs without Go. Re-run this after bumping the
 * reference checkout; the output is deterministic (sorted keys, sorted lists).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const refsDir = path.resolve(root, process.env.REFS_DIR ?? "../refs");
const providerDir = path.join(refsDir, "terraform-provider-betterstack");
const pkgDir = path.join(providerDir, "internal/provider");
const dumper = path.join(import.meta.dirname, "terraform-dump/zz_alchemy_dump_test.go");
const out = path.join(root, "spec/manual/source/terraform-dump.json");

if (!fs.existsSync(path.join(pkgDir, "bindings.go"))) {
  throw new Error(`terraform provider checkout not found at ${providerDir} (set REFS_DIR)`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bs-tf-dump-"));
try {
  const overlay = path.join(tmp, "overlay.json");
  const raw = path.join(tmp, "dump.json");
  fs.writeFileSync(
    overlay,
    JSON.stringify({ Replace: { [path.join(pkgDir, "zz_alchemy_dump_test.go")]: dumper } }),
  );
  const proc = Bun.spawnSync(
    ["go", "test", "-count=1", `-overlay=${overlay}`, "-run", "^TestAlchemyDump$", "."],
    {
      cwd: pkgDir,
      env: {
        ...process.env,
        ALCHEMY_DUMP_OUT: raw,
        GOTOOLCHAIN: process.env.GOTOOLCHAIN ?? "auto",
      },
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  if (proc.exitCode !== 0 || !fs.existsSync(raw)) {
    throw new Error(`go test failed (exit ${proc.exitCode})`);
  }
  const dump = JSON.parse(fs.readFileSync(raw, "utf8"));
  const revisionFile = path.join(providerDir, "SOURCE_REVISION");
  const git = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: providerDir });
  const result = {
    source: {
      repository: "BetterStackHQ/terraform-provider-betterstack",
      commit: git.exitCode === 0 ? git.stdout.toString().trim() : null,
      sourceRevision: fs.existsSync(revisionFile)
        ? fs.readFileSync(revisionFile, "utf8").trim()
        : null,
      generator: "scripts/spec/dump-terraform.ts",
    },
    ...dump,
  };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  // Atomic: write a temp file next to the target, then rename over it.
  const tmpOut = `${out}.tmp-${process.pid}`;
  fs.writeFileSync(tmpOut, JSON.stringify(result, null, 2) + "\n");
  fs.renameSync(tmpOut, out);
  console.log(
    `wrote ${path.relative(root, out)}: ${dump.bindings.length} bindings, ${dump.resources.length} resources, ${dump.dataSources.length} data sources`,
  );
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
