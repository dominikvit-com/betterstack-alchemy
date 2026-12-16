/**
 * Shared loaders and helpers for scripts/spec/*.ts.
 *
 * Inputs:
 * - `spec/manual/source/terraform-dump.json` -- exact bindings + schemas of the Terraform provider
 *   (written by dump-terraform.ts, committed).
 * - `spec/openapi/*.json` -- Better Stack's OpenAPI documents, as published.
 * - `$REFS_DIR` (default `../refs`): the Terraform README (namespace grouping), docs/resources, and the
 *   Pulumi schema (cross-check only).
 */
import * as fs from "node:fs";
import * as path from "node:path";

export const root = path.resolve(import.meta.dirname, "../..");
export const refsDir = path.resolve(root, process.env.REFS_DIR ?? "../refs");
export const tfDir = path.join(refsDir, "terraform-provider-betterstack");
export const pulumiSchemaPath = path.join(
  refsDir,
  "pulumi-betterstack/provider/cmd/pulumi-resource-betterstack/schema.json",
);
export const dumpPath = path.join(root, "spec/manual/source/terraform-dump.json");

// ---------------------------------------------------------------------------
// Dump types (mirror scripts/spec/terraform-dump/zz_alchemy_dump_test.go)
// ---------------------------------------------------------------------------

export interface Envelope {
  ItemPath: string[] | null;
  ListPath: string[] | null;
  AttributesPath: string[] | null;
  IDPath: string[] | null;
  TypePath: string[] | null;
  RequestPath: string[] | null;
  RelationshipsPath: string[] | null;
  IncludedPath: string[] | null;
}

export interface Endpoint {
  Method: string;
  Path: string;
  ListResponse: boolean;
  Envelope: Envelope | null;
  Query: Record<string, string> | null;
  QueryVars: Record<string, string> | null;
  KeyField: string;
  PathFields: string[] | null;
  NoSelector: boolean;
}

export interface InPlaceChange {
  Field: string;
  Set: Endpoint | null;
  Unset: Endpoint | null;
  Items: boolean;
  Param: string;
  ItemList: boolean;
  ItemVar: string;
  SelfParam: string;
  SelfList: boolean;
  SelfVar: string;
  Wait: string;
  UnsetWait: string;
}

export interface Binding {
  Resource: string;
  TypeName: string;
  IDKey: string;
  BaseURL: string;
  Auth: { Scheme: string; Location: string; Name: string };
  Selector: { In: string; Name: string } | null;
  Envelope: Envelope;
  Relationships: string[] | null;
  Pagination: { Via: string; Path: string[] | null; Param: string; Size: string; Max: number };
  Errors: {
    MessagePath: string[];
    DetailPaths: Record<string, string[]>;
    RecordKeys: string[] | null;
  };
  TeamToken: string;
  Create: Endpoint | null;
  Read: Endpoint | null;
  List: Endpoint | null;
  Update: Endpoint | null;
  Delete: Endpoint | null;
  SingletonFields: Record<string, string> | null;
  ResponseFields: Record<string, string> | null;
  QueryID: string;
  MapList: { Filter: string; Keys: string; Values: string; Sort: string } | null;
  Reads: { Endpoint: Endpoint; Fields: string[] }[] | null;
  DataSourceReads: { Endpoint: Endpoint; Fields: string[] }[] | null;
  Waits: Record<string, string> | null;
  InPlace: InPlaceChange[] | null;
  ReleaseItems: string[] | null;
  DeleteRetryCodes: string[] | null;
  GoneField: string;
  GoneValues: string[] | null;
  GoneParent: string;
  GoneParentVar: string;
  ReservedField: string;
  ReservedMessage: string;
}

export interface DumpBinding {
  var: string;
  binding: Binding;
  waitsParsed?: Record<string, unknown>;
  inPlaceParsed?: { field: string; wait: unknown; unsetWait: unknown }[];
}

export interface Modifier {
  type: string;
  inner?: string;
  description: string;
}

export type TfType = string | [string, unknown];

export interface Attr {
  kind: string;
  goType: string;
  tfType: TfType;
  required?: boolean;
  optional?: boolean;
  computed?: boolean;
  sensitive?: boolean;
  writeOnly?: boolean;
  description?: string;
  markdownDescription?: string;
  deprecationMessage?: string;
  default?: unknown;
  hasDefault?: boolean;
  planModifiers?: Modifier[];
  validators?: Modifier[];
  enum?: (string | number)[];
  nesting?: string;
  attributes?: Record<string, Attr>;
}

export interface TfSchema {
  typeName: string;
  description: string;
  markdownDescription?: string;
  attributes: Record<string, Attr>;
  configValidators?: string[];
  file: string;
  bindings: string[];
  bodyKeys: Record<string, string[]>;
  readWriteOnly?: string[];
  usesTeam: boolean;
  keptOnRemoval?: string[];
  clientCalls: string[];
  statusChecks?: string[];
  methods: string[];
  errorMessages?: string[];
  pathVars?: Record<string, string[]>;
  readKeys?: string[];
  readHelpers?: Record<string, string[]>;
}

export interface Dump {
  source: {
    repository: string;
    commit: string | null;
    sourceRevision: string | null;
    generator: string;
  };
  bindings: DumpBinding[];
  resources: TfSchema[];
  dataSources: TfSchema[];
}

export const readJson = (file: string): any => JSON.parse(fs.readFileSync(file, "utf8"));

export const loadDump = (): Dump => {
  if (!fs.existsSync(dumpPath)) {
    throw new Error(`${dumpPath} missing -- run: bun scripts/spec/dump-terraform.ts`);
  }
  return readJson(dumpPath) as Dump;
};

// ---------------------------------------------------------------------------
// Official documents
// ---------------------------------------------------------------------------

export type ApiName = "incidents" | "telemetry" | "errors" | "cloud" | "account";
export const OFFICIAL: readonly ApiName[] = [
  "incidents",
  "telemetry",
  "errors",
  "cloud",
  "account",
];
export const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;

export const officialSpecPath = (api: ApiName) => `spec/openapi/${api}.json`;

/** Path template with variable names erased: `/v1/servers/{id}` -> `/v1/servers/{}`. */
export const normPath = (p: string) => p.replace(/\{[^}]+\}/g, "{}");
export const opKey = (host: string, method: string, p: string) =>
  `${host.replace(/\/+$/, "")} ${method.toUpperCase()} ${normPath(p)}`;

export interface OfficialOp {
  api: ApiName;
  operationId: string;
  method: string;
  path: string;
}

/** Index of every official operation by host + method + path template (aliases included). */
export const indexOfficial = (docs: Record<string, any>) => {
  const byKey = new Map<string, OfficialOp>();
  const byId = new Map<string, OfficialOp>();
  for (const api of OFFICIAL) {
    const doc = docs[api];
    const hosts: string[] = (doc.servers ?? []).map((s: any) => s.url);
    for (const [p, item] of Object.entries<any>(doc.paths)) {
      for (const m of HTTP_METHODS) {
        const op = item[m];
        if (!op) continue;
        const entry: OfficialOp = {
          api,
          operationId: op.operationId,
          method: m.toUpperCase(),
          path: p,
        };
        for (const h of hosts) byKey.set(opKey(h, m, p), entry);
        byId.set(`${api}:${op.operationId}`, entry);
      }
    }
  }
  return { byKey, byId };
};

// ---------------------------------------------------------------------------
// Wire endpoints of a binding
// ---------------------------------------------------------------------------

export interface Wire {
  slot: string; // create | read | list | update | delete | set:<field> | unset:<field> | read:<n> | dsread:<n>
  ep: Endpoint;
  change?: InPlaceChange;
}

export const wiresOf = (b: Binding): Wire[] => {
  const out: Wire[] = [];
  for (const slot of ["list", "create", "read", "update", "delete"] as const) {
    const key = (slot[0]!.toUpperCase() + slot.slice(1)) as
      | "List"
      | "Create"
      | "Read"
      | "Update"
      | "Delete";
    const ep = b[key];
    if (ep) out.push({ slot, ep });
  }
  for (const c of b.InPlace ?? []) {
    if (c.Set) out.push({ slot: `set:${c.Field}`, ep: c.Set, change: c });
    if (c.Unset) out.push({ slot: `unset:${c.Field}`, ep: c.Unset, change: c });
  }
  (b.Reads ?? []).forEach((r, i) => out.push({ slot: `read:${i}`, ep: r.Endpoint }));
  (b.DataSourceReads ?? []).forEach((r, i) => out.push({ slot: `dsread:${i}`, ep: r.Endpoint }));
  return out;
};

// ---------------------------------------------------------------------------
// Naming
// ---------------------------------------------------------------------------

export const pascal = (snake: string) =>
  snake
    .split(/[_-]/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join("");

export const camel = (snake: string) => {
  const p = pascal(snake);
  return p[0]!.toLowerCase() + p.slice(1);
};

/** Stable JSON: object keys sorted recursively? No -- insertion order is kept, callers build in order. */
export const stableStringify = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

export const sortObject = <T>(obj: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(obj).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

export const uniqSorted = (xs: Iterable<string>) => [...new Set(xs)].sort();

// ---------------------------------------------------------------------------
// Catalog status, derived from the tree
// ---------------------------------------------------------------------------

export const CATALOG_STATUSES = [
  "missing",
  "implemented",
  "tested-offline",
  "tested-live",
  "blocked: plan",
  "blocked: notifies",
  "blocked: cost",
] as const;
export type CatalogStatus = (typeof CATALOG_STATUSES)[number];

/** Env flags that gate live cases on a plan/entitlement the free plan lacks. */
const PLAN_GATES =
  /BETTERSTACK_TEST_(PAID_INTEGRATIONS|ESCALATION_POLICIES|ON_CALL_SCHEDULES|CATALOG)\b/;
/** Gates of live cases that cost money (AGENTS.md "Live spend policy"). */
const COST_GATES =
  /enabled\.cloudBillable\b|enabled\.cloudServer\b|BETTERSTACK_TEST_CLOUD_(BILLABLE|SERVER)\b/;
/** The free live gates (agents may run these). */
const FREE_GATES = /enabled\.(cloud|incidents|telemetry|errors|account)\b/;

/**
 * A catalog row's status, from the tree:
 * - `missing`: no `src/<NS>/<Name>.ts`;
 * - `implemented`: the file, but no `test/<NS>/<Name>.test.ts`;
 * - `blocked: cost`: its live cases sit behind `cloudBillable` / `cloudServer` (its own test file,
 *   or the shared Cloud server suite `test/Cloud/live/*.live.test.ts` + `shared.ts`, which deploys
 *   it under `cloudServer`); a case skipped whenever the mode isn't offline is not a live case;
 * - `blocked: plan`: behind a plan flag (`BETTERSTACK_TEST_PAID_INTEGRATIONS`,
 *   `..._ESCALATION_POLICIES`, `..._ON_CALL_SCHEDULES`, `..._CATALOG`);
 * - `tested-live`: its test file has free live cases (`enabled.<api>`) -- runnable live by any
 *   agent; whether a live run happened is not recorded in the tree;
 * - `blocked: notifies`: Account rows with offline-only tests (AGENTS.md: inviting people and
 *   creating teams is not reversible);
 * - `tested-offline`: tested, no live gate.
 * Precedence: cost, plan, free live, shared server suite, notifies, offline.
 */
export const deriveStatus = (namespace: string, name: string): CatalogStatus => {
  const src = path.join(root, "src", namespace, `${name}.ts`);
  const test = path.join(root, "test", namespace, `${name}.test.ts`);
  if (!fs.existsSync(src)) return "missing";
  if (!fs.existsSync(test)) return "implemented";
  // A case whose `skipIf` holds whenever the mode isn't offline never runs live: its gates
  // (`skipIf(mode !== "offline" || !enabled.cloudBillable)`) don't make the row live-gated.
  // Comments don't gate anything either.
  const text = fs
    .readFileSync(test, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/skipIf\(\s*mode !== "offline"[^()]*\)/g, "skipIf(offlineOnly)");
  if (COST_GATES.test(text)) return "blocked: cost";
  if (PLAN_GATES.test(text)) return "blocked: plan";
  if (FREE_GATES.test(text)) return "tested-live";
  // The shared live suite (`test/<NS>/live/`): its `*.live.test.ts` files run under a cost
  // gate and deploy what they and their shared program (`shared.ts`) name.
  const liveDir = path.join(root, "test", namespace, "live");
  if (fs.existsSync(liveDir)) {
    const files = fs
      .readdirSync(liveDir)
      .filter((f) => f.endsWith(".live.test.ts") || f === "shared.ts")
      .sort()
      .map((f) => fs.readFileSync(path.join(liveDir, f), "utf8"));
    const gated = files.some((t) => COST_GATES.test(t));
    const symbol = new RegExp(`BetterStack\\.${namespace}\\.${name}\\b`);
    if (gated && files.some((t) => symbol.test(t))) return "blocked: cost";
  }
  if (namespace === "Account") return "blocked: notifies";
  return "tested-offline";
};
