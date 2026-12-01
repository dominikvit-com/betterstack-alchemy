#!/usr/bin/env bun
/**
 * check -- sanity checks on spec/catalog.json and the manual OpenAPI documents, then an OpenAPI 3.1
 * lint of spec/manual/*.json with Redocly (`bunx @redocly/cli`; set SKIP_LINT=1 to skip offline).
 *
 *   bun scripts/spec/check.ts
 *
 * Fails (exit 1) on any of:
 * - resource counts per namespace differ from the Terraform README (Cloud 36, Incidents 32,
 *   Telemetry 16, Errors 7, Teams and account 2 = 93), or data sources != 113
 * - an operationId in the catalog does not exist in the catalog entry's `spec` document
 * - a duplicate typeId, or a duplicate operationId inside a manual document
 * - a $ref in a manual document that does not resolve
 * - a manual operation without exactly one tag, x-api, x-access or x-response-envelope
 * - generated files out of date (`generate.ts --check`)
 * - Redocly lint errors
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { deriveStatus, HTTP_METHODS, readJson, root } from "./lib.ts";

const errors: string[] = [];
const fail = (m: string) => errors.push(m);

const catalog = readJson(path.join(root, "spec/catalog.json"));
const docCache = new Map<string, any>();
const doc = (rel: string) => {
  if (!docCache.has(rel)) docCache.set(rel, readJson(path.join(root, rel)));
  return docCache.get(rel);
};
const opIds = (rel: string) => {
  const ids = new Set<string>();
  for (const item of Object.values<any>(doc(rel).paths))
    for (const m of HTTP_METHODS) if (item[m]) ids.add(item[m].operationId);
  return ids;
};

// 1. Counts
const readme = catalog.counts.readme as Record<string, number>;
// Terraform rows only: the catalog also carries rows the Terraform provider has no resource for.
const per = catalog.counts.terraformPerNamespace as Record<string, number>;
const expected: Record<string, number> = {
  Cloud: 36,
  Incidents: 32,
  Telemetry: 16,
  Errors: 7,
  Account: 2,
};
for (const [ns, n] of Object.entries(expected)) {
  if (readme[ns] !== n) fail(`README count for ${ns} is ${readme[ns]}, expected ${n}`);
  if (per[ns] !== n) fail(`catalog has ${per[ns]} ${ns} resources, README says ${n}`);
}
const tfRows = catalog.resources.filter((r: any) => r.tfName);
if (tfRows.length !== 93) fail(`catalog has ${tfRows.length} Terraform resources, expected 93`);
if (catalog.resources.length !== 93 + catalog.counts.extraResources)
  fail(
    `catalog has ${catalog.resources.length} rows, expected 93 + ${catalog.counts.extraResources}`,
  );
if (catalog.dataSources.length !== 113)
  fail(`catalog has ${catalog.dataSources.length} data sources, expected 113`);

// 2. Operation ids resolve
let checkedOps = 0;
const checkOp = (entry: any, id: string | null | undefined, what: string) => {
  if (!id) return;
  checkedOps++;
  if (!opIds(entry.spec).has(id)) fail(`${entry.tfName}: ${what} ${id} not in ${entry.spec}`);
};
for (const r of catalog.resources) {
  for (const [slot, id] of Object.entries<string | null>(r.operations)) checkOp(r, id, slot);
  for (const x of r.extraOperations ?? []) checkOp(r, x.operationId, "extra operation");
  for (const ip of r.inPlaceOperations) {
    checkOp(r, ip.set, `in-place set ${ip.field}`);
    checkOp(r, ip.unset, `in-place unset ${ip.field}`);
  }
  if (!r.operations.read && !r.operations.list) fail(`${r.typeId}: neither read nor list`);
  if (r.namespace === "Cloud" || r.namespace === "Account")
    if (!r.docsUrl) fail(`${r.typeId}: no docsUrl`);
}
for (const d of catalog.dataSources) {
  for (const [slot, id] of Object.entries<string | null>(d.operations)) checkOp(d, id, slot);
  for (const id of d.extraReads) checkOp(d, id, "extra read");
}

// 3. Unique type ids
const typeIds = new Map<string, string>();
for (const r of catalog.resources) {
  if (typeIds.has(r.typeId))
    fail(`duplicate typeId ${r.typeId}: ${typeIds.get(r.typeId)} and ${r.tfName}`);
  typeIds.set(r.typeId, r.tfName);
  if (r.typeId !== `BetterStack.${r.namespace}.${r.name}`)
    fail(`${r.tfName}: typeId ${r.typeId} != namespace.name`);
}

// 3a. Status agrees with the tree
for (const r of catalog.resources) {
  const now = deriveStatus(r.namespace, r.name);
  if (r.status !== now)
    fail(
      `${r.typeId}: catalog status "${r.status}" but the tree says "${now}" -- run bun scripts/spec/generate.ts`,
    );
}

// 3b. Brand casing, cloudCore, Cloud error codes
for (const e of [...catalog.resources, ...catalog.dataSources]) {
  if (/Clickhouse|Mysql|Cloudwatch|Pagerduty|Github|Newrelic/.test(e.name))
    fail(`${e.tfName}: name ${e.name} loses brand casing`);
  if (e.name.toLowerCase() !== e.mechanicalName.toLowerCase())
    fail(`${e.tfName}: name ${e.name} vs mechanicalName ${e.mechanicalName} differ beyond casing`);
}
const cloudTypeIds = new Set(
  catalog.resources.filter((r: any) => r.namespace === "Cloud").map((r: any) => r.typeId),
);
const seenCore: string[] = [];
for (const c of catalog.cloudCore ?? []) {
  if (!cloudTypeIds.has(c.typeId)) fail(`cloudCore: ${c.typeId} is not a Cloud resource`);
  for (const d of c.dependsOn)
    if (!seenCore.includes(d)) fail(`cloudCore: ${c.typeId} listed before its dependency ${d}`);
  seenCore.push(c.typeId);
}
if ((catalog.cloudCore ?? []).length !== 14)
  fail(`cloudCore has ${(catalog.cloudCore ?? []).length} entries, expected 14`);
const codes = doc("spec/manual/cloud.json")["x-error-codes"];
if (!Array.isArray(codes) || !codes.length) fail("cloud.json has no x-error-codes");
else
  for (const c of codes)
    if (!c.code || !c.meaning || typeof c.retryable !== "boolean" || !c.source?.length)
      fail(`x-error-codes entry ${JSON.stringify(c)} incomplete`);

let manualOps = 0;
for (const rel of ["spec/manual/cloud.json", "spec/manual/account.json"]) {
  const d = doc(rel);
  if (d.openapi !== "3.1.0") fail(`${rel}: openapi ${d.openapi}`);
  const ids = new Set<string>();
  const tags = new Set<string>((d.tags ?? []).map((t: any) => t.name));
  for (const [p, item] of Object.entries<any>(d.paths)) {
    for (const m of HTTP_METHODS) {
      const op = item[m];
      if (!op) continue;
      manualOps++;
      const where = `${rel} ${m.toUpperCase()} ${p}`;
      if (ids.has(op.operationId)) fail(`${where}: duplicate operationId ${op.operationId}`);
      ids.add(op.operationId);
      if (!/^[a-z]+_[a-z0-9_]+$/.test(op.operationId))
        fail(`${where}: operationId ${op.operationId} is not verb_resource`);
      if (op.tags?.length !== 1) fail(`${where}: ${op.tags?.length ?? 0} tags`);
      else if (!tags.has(op.tags[0])) fail(`${where}: tag ${op.tags[0]} not declared`);
      for (const ext of ["x-api", "x-access", "x-endpoint", "x-response-envelope"])
        if (op[ext] === undefined) fail(`${where}: no ${ext}`);
      const vars = [...p.matchAll(/\{([^}]+)\}/g)].map((x) => x[1]);
      for (const v of vars)
        if (!(op.parameters ?? []).some((q: any) => q.in === "path" && q.name === v))
          fail(`${where}: path variable ${v} undeclared`);
    }
  }
  const walk = (node: any) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    if (typeof node.$ref === "string") {
      const target = node.$ref
        .replace(/^#\//, "")
        .split("/")
        .reduce((acc: any, k: string) => acc?.[k], d);
      if (target === undefined) fail(`${rel}: unresolved ${node.$ref}`);
    }
    for (const v of Object.values(node)) walk(v);
  };
  walk(d);
}

// 5b. Every operation of every spec document is classified (scripts/spec/operations.ts)
{
  const classified = new Map<string, any>(
    (catalog.operations ?? []).map((o: any) => [`${o.spec} ${o.operationId}`, o]),
  );
  for (const dir of ["spec/openapi", "spec/manual"])
    for (const file of fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith(".json"))) {
      const rel = `${dir}/${file}`;
      for (const id of opIds(rel)) {
        const entry = classified.get(`${rel} ${id}`);
        if (entry === undefined) fail(`${rel} ${id}: not in catalog.operations (regenerate)`);
        else if (!entry.class)
          fail(`${rel} ${id}: unclassified operation: add a rule in scripts/spec/operations.ts`);
      }
    }
}

// 6. Up to date
const gen = Bun.spawnSync(["bun", path.join(import.meta.dirname, "generate.ts"), "--check"], {
  cwd: root,
  env: process.env,
  stderr: "pipe",
});
if (gen.exitCode !== 0) fail(`generate.ts --check: ${gen.stderr.toString().trim()}`);

// 7. Lint
if (!process.env.SKIP_LINT) {
  const lint = Bun.spawnSync(
    [
      "bunx",
      "@redocly/cli@1.34.5",
      "lint",
      "--format=summary",
      path.join(root, "spec/manual/cloud.json"),
      path.join(root, "spec/manual/account.json"),
    ],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  const out = lint.stdout.toString() + lint.stderr.toString();
  if (lint.exitCode !== 0) fail(`redocly lint failed:\n${out}`);
  else
    console.log(
      out
        .split("\n")
        .filter((l) => /warning|error|valid/i.test(l))
        .join("\n"),
    );
}

console.log(
  `checked ${catalog.resources.length} resources, ${catalog.dataSources.length} data sources, ${checkedOps} catalog operation references, ${manualOps} manual operations`,
);
if (errors.length) {
  for (const e of errors) console.error(`FAIL ${e}`);
  process.exit(1);
}
console.log("OK");
