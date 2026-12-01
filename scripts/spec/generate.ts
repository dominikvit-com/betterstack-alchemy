#!/usr/bin/env bun
/**
 * generate -- the resource catalog and the hand-maintained (machine-written) OpenAPI documents.
 *
 * Reads the Terraform provider dump (`spec/manual/source/terraform-dump.json`, see
 * dump-terraform.ts), the official OpenAPI documents in `spec/openapi/`, and from `$REFS_DIR`
 * (default `../refs`) the Terraform README (namespace grouping), its docs/, and the Pulumi schema
 * (cross-check only). Writes:
 *
 * - `spec/manual/cloud.json`, `spec/manual/account.json` -- OpenAPI 3.1 for every Terraform binding
 *   whose endpoints are not in an official document, in the official documents' dialect.
 * - `spec/catalog.json` -- every Terraform resource and data source: namespace, name, type id,
 *   operations, identity, field policy, waits, lifecycle quirks, coverage, cross-source notes.
 * - `spec/CATALOG.md` -- the same, as a table.
 *
 *   bun scripts/spec/generate.ts          # write
 *   bun scripts/spec/generate.ts --check  # fail if any output would change
 *
 * Deterministic: everything is built in sorted order; running twice gives byte-identical files.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  docsDir,
  type DocOp,
  type DocParam,
  baseTypeSchema,
  enumOf,
  errorCodesOf,
  exampleOf,
  loadDocs,
  nullableSchema,
  objectFromParams,
  successOf,
} from "./docs.ts";
import {
  type ApiName,
  type Attr,
  type Binding,
  type DumpBinding,
  type Endpoint,
  type InPlaceChange,
  type TfSchema,
  type TfType,
  camel,
  indexOfficial,
  loadDump,
  loadOfficial,
  manualSpecPath,
  normPath,
  officialSpecPath,
  opKey,
  pascal,
  pulumiSchemaPath,
  readJson,
  root,
  sortObject,
  tfDir,
  uniqSorted,
  deriveStatus,
  CATALOG_STATUSES,
  HTTP_METHODS,
} from "./lib.ts";
import { classifyOperations } from "./operations.ts";

const CHECK = process.argv.includes("--check");
const dump = loadDump();
const docs = loadOfficial();
const official = indexOfficial(docs);
const pulumi = fs.existsSync(pulumiSchemaPath) ? readJson(pulumiSchemaPath) : null;

const NAMESPACES = ["Incidents", "Telemetry", "Errors", "Cloud", "Account"] as const;
type Namespace = (typeof NAMESPACES)[number];

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

const bindingByResource = new Map<string, DumpBinding>();
for (const b of dump.bindings) bindingByResource.set(b.binding.Resource, b);
const shortName = (tfName: string) => tfName.replace(/^betterstack_/, "");
const resourceByShort = new Map(dump.resources.map((r) => [shortName(r.typeName), r]));
const dataSourceByShort = new Map(dump.dataSources.map((r) => [shortName(r.typeName), r]));

const apiOfHost = (baseURL: string): ApiName => {
  if (baseURL === "https://uptime.betterstack.com") return "incidents";
  if (baseURL === "https://telemetry.betterstack.com") return "telemetry";
  if (baseURL === "https://errors.betterstack.com") return "errors";
  if (baseURL === "https://{availability_zone}.betterstackcloud.com") return "cloud";
  if (baseURL === "https://betterstack.com") return "account";
  throw new Error(`unknown host ${baseURL}`);
};

// Namespace per Terraform README grouping ("**Cloud** (36): `betterstack_…`, …").
const readme = fs.readFileSync(path.join(tfDir, "README.md"), "utf8");
const readmeGroups = new Map<string, Namespace>();
const readmeCounts: Record<string, number> = {};
for (const line of readme.split("\n")) {
  const m = /^\*\*(.+?)\*\* \((\d+)\): (.*)$/.exec(line);
  if (!m) continue;
  const label = m[1]!;
  const ns: Namespace =
    label === "Teams and account" ? "Account" : (NAMESPACES.find((n) => n === label) as Namespace);
  if (!ns) throw new Error(`README group ${label} has no namespace`);
  readmeCounts[ns] = Number(m[2]);
  for (const name of m[3]!.matchAll(/`(betterstack_[a-z0-9_]+)`/g)) readmeGroups.set(name[1]!, ns);
}

/** Product prefix dropped from Terraform names (`betterstack_incidents_x` -> `x`), PascalCased. */
const mechanicalName = (tfName: string, ns: Namespace) => {
  let s = shortName(tfName);
  if (ns === "Incidents") s = s.replace(/^incidents_/, "");
  if (ns === "Errors") s = s.replace(/^errors_/, "");
  return pascal(s);
};

/**
 * Brand names keep their casing (AGENTS.md: ClickHouse, MySQL, CloudWatch, PagerDuty, NewRelic,
 * GitHub). An explicit table per Terraform name -- resources and data sources -- rather than a rule,
 * so a new name never changes silently. Every entry must differ from nothing but casing.
 */
const BRAND_NAMES: Record<string, string> = {
  betterstack_clickhouse: "ClickHouse",
  betterstack_clickhouse_scheduled_snapshot: "ClickHouseScheduledSnapshot",
  betterstack_clickhouse_type: "ClickHouseType",
  betterstack_clickhouse_version: "ClickHouseVersion",
  betterstack_mysql: "MySQL",
  betterstack_mysql_scheduled_snapshot: "MySQLScheduledSnapshot",
  betterstack_mysql_type: "MySQLType",
  betterstack_mysql_version: "MySQLVersion",
  betterstack_incidents_aws_cloudwatch_integration: "AwsCloudWatchIntegration",
  betterstack_incidents_outgoing_pagerduty_integration: "OutgoingPagerDutyIntegration",
  betterstack_incidents_new_relic_integration: "NewRelicIntegration",
  betterstack_errors_github_integration: "GitHubIntegration",
};

const resourceName = (tfName: string, ns: Namespace) => {
  const mechanical = mechanicalName(tfName, ns);
  const brand = BRAND_NAMES[tfName];
  if (brand === undefined) return mechanical;
  if (brand.toLowerCase() !== mechanical.toLowerCase())
    throw new Error(
      `BRAND_NAMES[${tfName}] = ${brand} differs from ${mechanical} by more than casing`,
    );
  return brand;
};

const namespaceOfApi = (api: ApiName): Namespace =>
  ({
    incidents: "Incidents",
    telemetry: "Telemetry",
    errors: "Errors",
    cloud: "Cloud",
    account: "Account",
  })[api] as Namespace;

// ---------------------------------------------------------------------------
// Wire endpoints of a binding, and their coverage by the official documents
// ---------------------------------------------------------------------------

interface Wire {
  slot: string; // create | read | list | update | delete | set:<field> | unset:<field> | read:<n> | dsread:<n>
  ep: Endpoint;
  change?: InPlaceChange;
}

const wiresOf = (b: Binding): Wire[] => {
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

interface Coverage {
  api: ApiName;
  covered: { slot: string; endpoint: string; operationId: string }[];
  uncovered: { slot: string; endpoint: string }[];
}

const coverage = new Map<string, Coverage>();
for (const db of [...dump.bindings].sort((a, b) =>
  a.binding.Resource.localeCompare(b.binding.Resource),
)) {
  const b = db.binding;
  const cov: Coverage = { api: apiOfHost(b.BaseURL), covered: [], uncovered: [] };
  for (const w of wiresOf(b)) {
    const hit = official.byKey.get(opKey(b.BaseURL, w.ep.Method, w.ep.Path));
    const endpoint = `${w.ep.Method} ${b.BaseURL}${w.ep.Path}`;
    if (hit) cov.covered.push({ slot: w.slot, endpoint, operationId: hit.operationId });
    else cov.uncovered.push({ slot: w.slot, endpoint });
  }
  coverage.set(b.Resource, cov);
}

const manualApis = new Set<ApiName>();
for (const [res, cov] of coverage) {
  if (cov.uncovered.length === 0) continue;
  if (cov.api !== "cloud" && cov.api !== "account") {
    throw new Error(
      `binding ${res} on an official host has uncovered endpoints: ${cov.uncovered.map((u) => u.endpoint).join(", ")}`,
    );
  }
  if (cov.covered.length > 0) throw new Error(`binding ${res} is partly covered -- not handled`);
  manualApis.add(cov.api);
}

// ---------------------------------------------------------------------------
// Attribute -> JSON Schema
// ---------------------------------------------------------------------------

const descOf = (a: Attr) => (a.markdownDescription ?? a.description ?? "").trim();
const isReplace = (a: Attr) =>
  (a.planModifiers ?? []).some((m) =>
    /requiresReplace|keyReplaceString/.test(`${m.type} ${m.inner ?? ""}`),
  );
const isComputedOnly = (a: Attr) => !!a.computed && !a.optional && !a.required;
const mentionsNull = (a: Attr) => /(^|[^A-Za-z_])null([^A-Za-z_]|$)/.test(descOf(a));

const scalarFromGoType = (goType: string): any => {
  if (/Int64Type|Int32Type/.test(goType)) return { type: "integer", format: "int64" };
  if (/Float64Type|Float32Type|NumberType/.test(goType)) return { type: "number" };
  if (/BoolType/.test(goType)) return { type: "boolean" };
  if (/StringType/.test(goType)) return { type: "string" };
  return {};
};

/** JSON Schema for a bare Terraform type (no nested attribute metadata). */
const typeSchema = (t: TfType, goType: string, kind?: string): any => {
  if (typeof t === "string") {
    switch (t) {
      case "string":
        return { type: "string" };
      case "bool":
        return { type: "boolean" };
      case "number":
        if (kind === "Int64Attribute" || kind === "Int32Attribute")
          return { type: "integer", format: "int64" };
        if (
          kind === "Float64Attribute" ||
          kind === "Float32Attribute" ||
          kind === "NumberAttribute"
        )
          return { type: "number" };
        return scalarFromGoType(goType);
      case "dynamic":
        return {};
    }
    throw new Error(`tf type ${t}`);
  }
  const [k, inner] = t;
  // Element Go type: the text inside the outer brackets.
  const innerGo = goType.replace(/^[^[]*\[/, "").replace(/\]$/, "");
  if (k === "list" || k === "set") {
    const items = typeSchema(inner as TfType, innerGo);
    return k === "set" ? { type: "array", items, uniqueItems: true } : { type: "array", items };
  }
  if (k === "map")
    return { type: "object", additionalProperties: typeSchema(inner as TfType, innerGo) };
  if (k === "object") {
    const props: Record<string, any> = {};
    for (const [name, sub] of Object.entries(inner as Record<string, TfType>).sort(([a], [b]) =>
      a.localeCompare(b),
    ))
      props[name] = typeSchema(sub, "");
    return { type: "object", properties: props };
  }
  throw new Error(`tf type ${JSON.stringify(t)}`);
};

const withNull = (s: any): any => {
  if (s.type === undefined) return s; // any JSON already admits null
  const types = Array.isArray(s.type) ? s.type : [s.type];
  const out = { ...s, type: types.includes("null") ? types : [...types, "null"] };
  if (out.enum && !out.enum.includes(null)) out.enum = [...out.enum, null];
  return out;
};

type Mode = "input" | "output";

interface PropOpts {
  /** A Terraform `dynamic` the description defines as string keys -> string values (STRING_MAPS). */
  stringMap?: boolean;
  nullable?: boolean;
  format?: string;
  writeOnly?: boolean;
  readOnly?: boolean;
}

const attrSchema = (name: string, a: Attr, mode: Mode, opts: PropOpts = {}): any => {
  let s: any;
  if (a.attributes) {
    const obj = objectSchema(a.attributes, mode);
    switch (a.nesting) {
      case "single":
        s = obj;
        break;
      case "list":
        s = { type: "array", items: obj };
        break;
      case "set":
        s = { type: "array", items: obj, uniqueItems: true };
        break;
      case "map":
        s = { type: "object", additionalProperties: obj };
        break;
      default:
        throw new Error(`nesting ${a.nesting} on ${name}`);
    }
  } else if (opts.stringMap) {
    if (a.tfType !== "dynamic")
      throw new Error(`STRING_MAPS entry ${name} is ${JSON.stringify(a.tfType)}, not dynamic`);
    s = { type: "object", additionalProperties: { type: "string" } };
  } else {
    s = typeSchema(a.tfType, a.goType, a.kind);
  }
  if (opts.format && s.type === "string") s.format = opts.format;
  if (a.enum && a.enum.length) {
    if (s.type === "array") s.items = { ...s.items, enum: a.enum };
    else s.enum = a.enum;
  }
  const d = descOf(a);
  const out: any = {};
  // Key order mirrors the official documents: type, format, enum, description, flags.
  Object.assign(out, s);
  if (d) out.description = d;
  if (a.deprecationMessage) out.deprecated = true;
  if (a.sensitive) out["x-sensitive"] = true;
  if (opts.readOnly) out.readOnly = true;
  if (opts.writeOnly) out.writeOnly = true;
  if (mode === "input" && a.hasDefault && name !== "deletion_protection")
    out["x-terraform-default"] = a.default;
  return opts.nullable ? withNull(out) : out;
};

/** Nested object: inputs drop computed-only members; outputs keep everything. */
const objectSchema = (attrs: Record<string, Attr>, mode: Mode): any => {
  const props: Record<string, any> = {};
  const required: string[] = [];
  for (const [k, a] of Object.entries(attrs).sort(([x], [y]) => x.localeCompare(y))) {
    if (mode === "input" && isComputedOnly(a)) continue;
    props[k] = attrSchema(k, a, mode, {
      nullable: mode === "output" && mentionsNull(a),
      readOnly: mode === "output" && isComputedOnly(a),
    });
    if (mode === "input" && a.required) required.push(k);
  }
  const out: any = { type: "object", properties: props };
  if (required.length) out.required = required;
  return out;
};

/**
 * Terraform `dynamic` attributes whose description says they are string keys with string values
 * ("Your own tags, as string keys and values", "maps each header to a string value", "maps a
 * database name to an access level"). Terraform types them `dynamic`, so the OpenAPI type comes from
 * the description; each entry is checked to still be `dynamic`. Keyed by binding (resource) name.
 */
const STRING_MAPS: Record<string, readonly string[]> = {
  certificate: ["metadata"],
  clickhouse: ["metadata"],
  kafka: ["metadata"],
  kubernetes_cluster: ["metadata"],
  kubernetes_node_pool: ["labels"],
  load_balancer: ["metadata"],
  load_balancer_target: ["selector"],
  mysql: ["metadata"],
  object_cache: ["metadata"],
  otlp: ["headers"],
  placement_group: ["metadata"],
  postgres: ["metadata"],
  postgres_user: ["privileges"],
  reserved_ip: ["metadata"],
  server: ["metadata"],
  ssh_key: ["metadata"],
  valkey: ["metadata"],
  volume: ["metadata"],
};
const isStringMap = (resource: string, field: string) =>
  (STRING_MAPS[resource] ?? []).includes(field);

const FORMAT_OF_HELPER: Record<string, string> = {
  datetimeValue: "date-time",
  timeZoneValue: "time-zone",
  vrlValue: "vrl",
};
const formatOf = (s: TfSchema | undefined, key: string) => {
  for (const h of s?.readHelpers?.[key] ?? []) if (FORMAT_OF_HELPER[h]) return FORMAT_OF_HELPER[h];
  return undefined;
};

// ---------------------------------------------------------------------------
// Manual OpenAPI documents
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Cloud error codes (`{ error: { code } }`) the Terraform provider's sources name
// ---------------------------------------------------------------------------

interface ErrorCodeSpec {
  code: string;
  /** How the code is matched: the exact `code`, or a suffix shared by a family of codes. */
  match: "exact" | "suffix";
  status: number | null;
  meaning: string;
  retryable: boolean;
  retryableBasis: string;
  /** Where the sources name it: a file under the Terraform checkout and the text on that line. */
  sources: { file: string; needle: string }[];
}

/**
 * Only codes the sources contain. `status` is set only where the source pairs the code with one;
 * `source` lines are found at generation time so they track the checkout.
 */
const CLOUD_ERROR_CODES: ErrorCodeSpec[] = [
  {
    code: "reservation_in_use",
    match: "exact",
    // The docs' 409 (delete-reserved-ip); Terraform matches the code alone.
    status: 409,
    meaning:
      "A reserved IP's delete is refused while something still holds the reservation (a server being destroyed); the refusal ends by itself.",
    retryable: true,
    retryableBasis:
      "Binding DeleteRetryCodes: the provider re-sends the delete (1, 2, 3, then 5 s apart) for up to 5 minutes.",
    sources: [
      { file: "internal/provider/bindings.go", needle: '"reservation_in_use"' },
      { file: "internal/provider/api.go", needle: "DeleteRetryCodes are the refusals" },
    ],
  },
  {
    code: "*_limit_reached",
    match: "suffix",
    status: 409,
    meaning:
      "A 409 whose body has a code ending in `_limit_reached`: there can be no more of these items (e.g. a resource allows one firewall). The provider removes an item first and adds the new one after; any other refusal leaves the old items in place.",
    retryable: false,
    retryableBasis:
      "Not retried as-is; it ends only when an item is removed (in_place.go limitReached).",
    sources: [{ file: "internal/provider/in_place.go", needle: '`_limit_reached"`' }],
  },
  {
    code: "locked",
    match: "exact",
    status: null,
    meaning:
      "The volume is locked by Better Stack (see its `lock`): every change to it is refused.",
    retryable: false,
    retryableBasis: "The sources give no end condition for a lock.",
    sources: [
      { file: "docs/resources/volume.md", needle: "error code `locked`" },
      { file: "internal/provider/resource_volume.go", needle: "error code locked" },
    ],
  },
  {
    code: "rate_limited",
    match: "exact",
    status: null,
    meaning:
      "A per-minute organization quota was exceeded: API requests per minute, snapshots, volume snapshots or server rescales started in the last 60 seconds (see get_quota).",
    retryable: true,
    retryableBasis:
      "Inferred, not stated: the quotas are rates over one minute, so the refusal ends as the window passes.",
    sources: [
      { file: "docs/data-sources/quota.md", needle: "code `rate_limited`" },
      { file: "internal/provider/data_source_quota.go", needle: "code rate_limited" },
    ],
  },
  {
    code: "type_deprecated",
    match: "exact",
    status: null,
    meaning:
      "A server create or rescale to a deprecated server type (availability `unavailable`) is refused; the error names the type's replacement.",
    retryable: false,
    retryableBasis: "Permanent for that type.",
    sources: [
      { file: "docs/data-sources/server_type.md", needle: "`type_deprecated`" },
      { file: "internal/provider/data_source_server_type.go", needle: "type_deprecated" },
    ],
  },
  {
    code: "not_found",
    match: "exact",
    status: 404,
    meaning:
      "The object doesn't exist. Seen only in the provider's mock API, which answers an unknown Cloud id with this body; the provider itself keys NotFound on the 404 status, not the code.",
    retryable: false,
    retryableBasis: "Not found.",
    sources: [{ file: "internal/provider/mockapi.go", needle: '"code":"not_found"' }],
  },
];

const sourceLine = (file: string, needle: string): string => {
  const abs = path.join(tfDir, file);
  if (!fs.existsSync(abs)) throw new Error(`error-code source ${file} missing in ${tfDir}`);
  const lines = fs.readFileSync(abs, "utf8").split("\n");
  const i = lines.findIndex((l) => l.includes(needle));
  if (i < 0) throw new Error(`error-code source ${file} no longer contains ${needle}`);
  return `${file}:${i + 1}`;
};

function cloudErrorCodes() {
  return CLOUD_ERROR_CODES.map((c) => ({
    code: c.code,
    match: c.match,
    status: c.status,
    meaning: c.meaning,
    retryable: c.retryable,
    retryableBasis: c.retryableBasis,
    source: c.sources.map((x) => sourceLine(x.file, x.needle)),
  }));
}

const TEAM_ID_PARAM = (() => {
  // The official documents' own team_id parameter, verbatim.
  const p = docs.incidents.paths["/api/v3/heartbeat-groups"].get.parameters.find(
    (x: any) => x.name === "team_id",
  );
  if (!p) throw new Error("official team_id parameter not found");
  return p;
})();

const SECURITY_SCHEMES = {
  teamApiToken: docs.incidents.components.securitySchemes.teamApiToken,
  globalApiToken: docs.incidents.components.securitySchemes.globalApiToken,
};

interface ManualDoc {
  api: ApiName;
  doc: any;
  ops: Map<string, any>; // "METHOD normPath" -> operation
  opIds: Set<string>;
}

const newDoc = (api: ApiName): ManualDoc => {
  const src = dump.source;
  const common = {
    "x-generated-by": "scripts/spec/generate.ts",
    "x-source": {
      description:
        "Machine-written from two sources: Better Stack's Terraform provider (BetterStackHQ/terraform-provider-betterstack, generated from Better Stack's API description) for operation semantics (create-only/replace fields, waits, in-place actions), and Better Stack's human API reference (mirrored in spec/manual/source/docs by scripts/spec/fetch-docs.ts) for every documented operation, status codes, error codes and response shapes. Each operation's `x-source` says which; `externalDocs` links its reference page; spec/manual/source/docs-diff.json lists every difference. No official OpenAPI document is published for this API. Every path, envelope, pagination style, error shape, field and wait comes from the provider's bindings.go and resource/data-source schemas; nothing is inferred from naming conventions except where an x-notes entry says so.",
      repository: src.repository,
      commit: src.commit,
      sourceRevision: src.sourceRevision,
    },
  };
  const doc =
    api === "cloud"
      ? {
          openapi: "3.1.0",
          info: {
            title: "Cloud API",
            version: `0.0.0+terraform.${(src.commit ?? "unknown").slice(0, 7)}`,
            description:
              "Better Stack Cloud: servers, networking, storage, managed databases (PostgreSQL, MySQL, ClickHouse, Kafka, Valkey), object caches, load balancers and Kubernetes. Each availability zone is a separate API host; pick it with the `availability_zone` server variable. Responses are not enveloped: an object is the body itself, a list is `{ data: [...], meta: { total } }`. Errors are `{ error: { message, code, details } }`.",
          },
          servers: [
            {
              url: "https://{availability_zone}.betterstackcloud.com",
              description: "One host per availability zone.",
              variables: {
                availability_zone: {
                  default: "us-west-2a",
                  description:
                    "The zone the resources are in, such as `us-west-2a` (the Terraform provider's `availability_zone` setting, or `BETTERSTACK_AVAILABILITY_ZONE`). Each zone is separate. The sources list no enumeration of zones; the default is the example the Terraform provider and the Cloud API docs use.",
                },
              },
            },
          ],
          security: [{ teamApiToken: [] }, { globalApiToken: [] }],
          ...common,
          "x-team-token": "Cloud",
          "x-error-codes": cloudErrorCodes(),
          tags: [] as any[],
          paths: {} as Record<string, any>,
          components: { schemas: {} as Record<string, any>, securitySchemes: SECURITY_SCHEMES },
        }
      : {
          openapi: "3.1.0",
          info: {
            title: "Account API",
            version: `0.0.0+terraform.${(src.commit ?? "unknown").slice(0, 7)}`,
            description:
              "Organization-level team management on `betterstack.com`: teams, team members (and invitations), and roles. JSON:API-style responses like the Incidents API. Teams need a global API token; team members and roles also accept an Incidents team API token.",
          },
          servers: [{ url: "https://betterstack.com" }],
          security: [{ teamApiToken: [] }, { globalApiToken: [] }],
          ...common,
          tags: [] as any[],
          paths: {} as Record<string, any>,
          components: { schemas: {} as Record<string, any>, securitySchemes: SECURITY_SCHEMES },
        };
  return { api, doc, ops: new Map(), opIds: new Set() };
};

const manualDocs = new Map<ApiName, ManualDoc>();
for (const api of [...manualApis].sort()) manualDocs.set(api, newDoc(api));

/** The binding that owns a path: its read/create path is the path's prefix up to the first variable. */
const ownerOfPath = (api: ApiName, p: string): string | undefined => {
  const m = /^(.*?\/\{[^}]+\})/.exec(p);
  if (!m) return undefined;
  const prefix = normPath(m[1]!);
  for (const db of [...dump.bindings].sort((a, b) =>
    a.binding.Resource.localeCompare(b.binding.Resource),
  )) {
    const b = db.binding;
    if (apiOfHost(b.BaseURL) !== api) continue;
    for (const ep of [b.Read, b.Update, b.Delete]) {
      if (ep && normPath(ep.Path) === prefix) return b.Resource;
    }
  }
  return undefined;
};

const singular = (s: string) => s.replace(/s$/, "");

const opIdFor = (api: ApiName, b: Binding, w: Wire): { opId: string; tag: string } => {
  const r = b.Resource;
  switch (w.slot) {
    case "create":
      return { opId: `create_${r}`, tag: r };
    case "read":
      return { opId: `get_${r}`, tag: r };
    case "list":
      return { opId: `list_${r}`, tag: r };
    case "update":
      return { opId: `update_${r}`, tag: r };
    case "delete":
      return { opId: `delete_${r}`, tag: r };
  }
  if (w.change) {
    const owner = ownerOfPath(api, w.ep.Path) ?? r;
    const literals = w.ep.Path.split("/").filter((s) => s && !s.startsWith("{"));
    const action = literals[literals.length - 1]!;
    if (action === "networks" || action === "firewalls") {
      const verb = w.ep.Method === "POST" ? "add" : w.ep.Method === "DELETE" ? "remove" : null;
      if (!verb) throw new Error(`in-place ${w.ep.Method} ${w.ep.Path}`);
      return { opId: `${verb}_${owner}_${singular(action)}`, tag: owner };
    }
    if (w.ep.Method === "POST") return { opId: `${action}_${owner}`, tag: owner };
    if (w.ep.Method === "DELETE") {
      const undo: Record<string, string> = { attach: "detach", assign: "unassign" };
      if (!undo[action]) throw new Error(`in-place DELETE ${w.ep.Path}`);
      return { opId: `${undo[action]}_${owner}`, tag: owner };
    }
  }
  throw new Error(`no operation name for ${r} ${w.slot} ${w.ep.Method} ${w.ep.Path}`);
};

const envelopeExt = (e: Endpoint["Envelope"], b: Binding) => {
  const env = e ?? b.Envelope;
  const out: Record<string, string[]> = {};
  if (env.ItemPath) out.item_path = env.ItemPath;
  if (env.ListPath) out.list_path = env.ListPath;
  if (env.AttributesPath) out.attributes_path = env.AttributesPath;
  if (env.IDPath) out.id_path = env.IDPath;
  if (env.TypePath) out.type_path = env.TypePath;
  return out;
};

const isJsonApi = (b: Binding) => (b.Envelope.AttributesPath ?? []).length > 0;

/** The schema sources of a binding: its resource (same short name) and data source. */
const sourcesOf = (b: Binding) => ({
  res: resourceByShort.get(b.Resource),
  ds: dataSourceByShort.get(b.Resource),
});

/** Response properties: what the API returns, per the resource's reads and the data source. */
const responseAttrs = (b: Binding) => {
  const { res, ds } = sourcesOf(b);
  const idIsId = JSON.stringify(b.Envelope.IDPath) === JSON.stringify(["id"]);
  const out = new Map<
    string,
    { attr: Attr; from: "resource" | "data_source"; readOnly: boolean; format?: string }
  >();
  if (res) {
    const read = new Set(res.readKeys ?? []);
    const writeOnly = new Set(res.readWriteOnly ?? []);
    for (const [k, a] of Object.entries(res.attributes)) {
      if (k === "id" ? !idIsId : !read.has(k) || writeOnly.has(k)) continue;
      out.set(k, {
        attr: a,
        from: "resource",
        readOnly: isComputedOnly(a),
        format: formatOf(res, k),
      });
    }
  }
  if (ds) {
    for (const [k, a] of Object.entries(ds.attributes)) {
      if (out.has(k)) continue;
      if ((a.description ?? "").startsWith("Always null")) continue;
      if (k === "id" && !idIsId) continue;
      if (res && (res.readWriteOnly ?? []).includes(k)) continue;
      out.set(k, { attr: a, from: "data_source", readOnly: false, format: formatOf(ds, k) });
    }
  }
  return new Map([...out].sort(([a], [b]) => a.localeCompare(b)));
};

const updatableKeys = (res: TfSchema) => res.bodyKeys.bodyForUpdate ?? res.bodyKeys.body ?? [];

const buildRequestSchema = (b: Binding, which: "create" | "update"): any | undefined => {
  const { res } = sourcesOf(b);
  if (!res) return undefined;
  const writeOnly = new Set(res.readWriteOnly ?? []);
  const nullOnUpdate = new Set(res.bodyKeys.updateBody ?? []);
  const keys =
    which === "create"
      ? (res.bodyKeys.body ?? [])
      : uniqSorted([...updatableKeys(res), ...(res.bodyKeys.postCreateBody ?? [])]);
  if (!keys.length) return undefined;
  const props: Record<string, any> = {};
  const required: string[] = [];
  for (const k of [...keys].sort()) {
    const a = res.attributes[k];
    if (!a) throw new Error(`${res.typeName}: body key ${k} has no attribute`);
    props[k] = attrSchema(k, a, "input", {
      stringMap: isStringMap(b.Resource, k),
      writeOnly: writeOnly.has(k) || a.writeOnly,
      nullable: which === "update" && nullOnUpdate.has(k),
      format: formatOf(res, k),
    });
    if (which === "create" && a.required) required.push(k);
  }
  const out: any = { type: "object", properties: props };
  if (required.length) out.required = required;
  return out;
};

const errorSchemaName = (api: ApiName) => (api === "cloud" ? "CloudError" : "AccountError");

const errorSchema = (b: Binding): any => {
  if (apiOfHost(b.BaseURL) === "cloud") {
    const d = b.Errors.DetailPaths;
    for (const [k, p] of Object.entries(d))
      if (p.length !== 2 || p[0] !== "error" || p[1] !== k)
        throw new Error(`cloud error detail ${k}`);
    return {
      type: "object",
      description:
        "An object whose `error.message` holds the message (the Terraform binding's error shape).",
      properties: {
        error: {
          type: "object",
          properties: {
            message: { type: "string", description: "Human-readable failure message." },
            code: {
              type: "string",
              description:
                "Machine-readable failure code, such as `reservation_in_use`. Every code the sources name is listed in the document-level `x-error-codes`.",
            },
            details: { description: "Further detail about the failure." },
            first_purchase: { description: "Present when the failure concerns a first purchase." },
          },
        },
      },
    };
  }
  const props: Record<string, any> = {
    errors: { type: ["string", "object", "array"], description: "Human-readable failure message." },
  };
  for (const k of Object.keys(b.Errors.DetailPaths).sort())
    props[k] = {
      type: ["string", "object", "array"],
      description: pascal(k).replace(/([a-z])([A-Z])/g, "$1 $2") + ".",
    };
  return {
    type: "object",
    description: "An object whose `errors` key holds the message.",
    properties: props,
  };
};

const ERROR_STATUSES: Record<ApiName, Record<string, string>> = {
  cloud: {
    "401": "The API token is missing or invalid.",
    "403": "The token is read-only, or can't be used for this API.",
    "404": "The object doesn't exist, or the token can't access it.",
    "409":
      "The request conflicts with the object's current state (the Terraform provider treats 409 as a conflict, e.g. a limit reached or work already done).",
    "422": "Validation failed.",
    "429": "Too many requests. Retry after the time in `Retry-After`.",
  },
  account: {
    "401": "The API token is missing or invalid.",
    "403": "Your role doesn't allow this, or the token can't be used for this API.",
    "404": "The object doesn't exist, or the token can't access it.",
    "422": "Validation failed, or an attribute is unknown.",
    "429": "Too many requests. Retry after the time in `Retry-After`.",
  },
  incidents: {},
  telemetry: {},
  errors: {},
};

const describeEndpoint = (p: string) => p.replace(/\{([^}]+)\}/g, ":$1");

const addManualOperation = (md: ManualDoc, db: DumpBinding, w: Wire) => {
  const b = db.binding;
  const api = md.api;
  const key = `${w.ep.Method} ${normPath(w.ep.Path)}`;
  const { opId, tag } = opIdFor(api, b, w);
  const existing = md.ops.get(key);
  if (existing) {
    // Same endpoint reached from another binding or slot (a keyed read that is the list endpoint, an
    // attach that two resources drive): one operation, every Terraform use recorded.
    existing["x-terraform"].push({ binding: b.Resource, slot: w.slot });
    if (w.ep.QueryVars) {
      for (const qv of Object.keys(w.ep.QueryVars).sort()) {
        if (!existing.parameters.some((p: any) => p.name === qv && p.in === "query")) {
          existing.parameters.push({
            name: qv,
            in: "query",
            required: false,
            schema: { type: "string" },
            description: `Only the ${b.Resource.replace(/_/g, " ")} with this \`${qv}\` (how the Terraform provider reads one by its key).`,
          });
        }
      }
    }
    return existing.operationId as string;
  }
  if (md.opIds.has(opId)) throw new Error(`duplicate operationId ${opId}`);
  md.opIds.add(opId);
  const { res, ds } = sourcesOf(b);
  const P = pascal(b.Resource);
  const method = w.ep.Method.toLowerCase();
  const op: any = {
    operationId: opId,
    summary: "",
    tags: [tag],
    security:
      b.TeamToken === "" && api === "account"
        ? [{ globalApiToken: [] }]
        : [{ teamApiToken: [] }, { globalApiToken: [] }],
    "x-access": method === "get" ? "read" : "write",
    "x-api": api,
    "x-endpoint": `${w.ep.Method} ${describeEndpoint(w.ep.Path)}`,
    parameters: [] as any[],
  };
  if (api === "account") op["x-team-token"] = b.TeamToken === "" ? null : b.TeamToken;
  const noun = b.Resource.replace(/_/g, " ");
  // Path parameters
  for (const v of [...w.ep.Path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!)) {
    const attrName = res?.pathVars?.[v]?.[0];
    const a = attrName ? res?.attributes[attrName] : undefined;
    let description: string;
    if (w.change) {
      // In-place actions can live under another resource's path (POST /v1/networks/{id}/attach is a
      // server's network_ids): name each variable by what the path says it is.
      const owner = (ownerOfPath(api, w.ep.Path) ?? b.Resource).replace(/_/g, " ");
      if (v === w.change.SelfVar) description = `The ${noun}'s ID.`;
      else if (v === "id") description = `The ${owner}'s ID.`;
      else if (v === "slug") description = `The ${owner}'s slug.`;
      else description = `The ID of the ${singular(v.replace(/_id$/, "").replace(/_/g, " "))}.`;
      if (v === w.change.ItemVar)
        description += ` One item of the ${noun}'s \`${w.change.Field}\`.`;
    } else if (v === "id" && (!attrName || attrName === "id")) description = `The ${noun}'s ID.`;
    else if (a && descOf(a)) description = descOf(a);
    else if (v === "id") description = `The ${noun}'s ID.`;
    else description = `The ID of the ${v.replace(/_id$/, "").replace(/_/g, " ")}.`;
    op.parameters.push({
      name: v,
      in: "path",
      required: true,
      schema: { type: "string" },
      description,
    });
  }
  // Fixed and keyed query parameters
  for (const [q, val] of Object.entries(w.ep.Query ?? {}).sort()) {
    op.parameters.push({
      name: q,
      in: "query",
      required: true,
      schema: { type: "string", const: val },
      description: `Always \`${val}\` (the Terraform provider sends it on every call).`,
    });
  }
  for (const qv of Object.keys(w.ep.QueryVars ?? {}).sort()) {
    const a = res?.attributes[qv];
    op.parameters.push({
      name: qv,
      in: "query",
      required: w.slot !== "list",
      schema: { type: "string" },
      description: `The ${noun}'s \`${qv}\`, which identifies it.${a ? " " + descOf(a) : ""}`,
    });
  }
  // Pagination
  if (w.slot === "list") {
    const pg = b.Pagination;
    if (pg.Via === "increment") {
      op.parameters.push(
        {
          name: pg.Param,
          in: "query",
          required: false,
          schema: { type: "integer", format: "int64" },
          description: "Page to return, starting at 1.",
        },
        {
          name: pg.Size,
          in: "query",
          required: false,
          schema: { type: "integer", format: "int64", maximum: pg.Max },
          description: `Results per page, at most ${pg.Max}.`,
        },
      );
      op["x-pagination"] = {
        style: "page-number",
        page_param: pg.Param,
        size_param: pg.Size,
        max_size: pg.Max,
        total_path: pg.Path,
      };
    } else if (pg.Via === "url") {
      op.parameters.push(
        {
          name: "page",
          in: "query",
          required: false,
          schema: { type: "integer", format: "int64" },
          description: "Page to return, starting at 1.",
        },
        {
          name: "per_page",
          in: "query",
          required: false,
          schema: { type: "integer", format: "int64", default: 50, maximum: 250 },
          description: "Results per page.",
        },
      );
      op["x-pagination"] = { style: "next-url", next_path: pg.Path };
    } else {
      op["x-pagination"] = { style: "none" };
    }
  }
  // Tenant selector
  if (b.Selector && !w.ep.NoSelector) op.parameters.push(structuredClone(TEAM_ID_PARAM));
  else op["x-no-selector"] = true;

  // Request body
  let bodySchema: any;
  if (w.slot === "create" || w.slot === "update") {
    const name = `${P}${w.slot === "create" ? "Create" : "Update"}`;
    const s = buildRequestSchema(b, w.slot);
    if (s) {
      md.doc.components.schemas[name] = s;
      bodySchema = { $ref: `#/components/schemas/${name}` };
    }
  } else if (w.change && w.ep.Method !== "DELETE") {
    const c = w.change;
    const field = res?.attributes[c.Field];
    let prop: any;
    let key: string;
    if (c.SelfParam) {
      key = c.SelfParam;
      prop = { type: "string", description: `The ${noun}'s ID.` };
      if (c.SelfList)
        prop = { type: "array", items: { type: "string" }, description: `IDs of ${noun}s.` };
    } else {
      key = c.Param;
      if (!field) throw new Error(`${b.Resource}: in-place field ${c.Field} has no attribute`);
      const full = attrSchema(c.Field, field, "input", {
        stringMap: isStringMap(b.Resource, c.Field),
      });
      prop = c.Items ? { ...(full.items ?? { type: "string" }) } : full;
      if (c.Items) prop.description = `One item of \`${c.Field}\`.`;
      if (c.ItemList)
        prop = {
          type: "array",
          items: full.items ?? { type: "string" },
          description: `Items of \`${c.Field}\`, one per call.`,
        };
    }
    const name = `${P}${pascal(opIdFor(api, b, w).opId)}Request`.replace(new RegExp(`^${P}`), "");
    md.doc.components.schemas[name] = {
      type: "object",
      properties: { [key]: prop },
      required: [key],
    };
    bodySchema = { $ref: `#/components/schemas/${name}` };
  }
  if (bodySchema) {
    op.requestBody = { required: true, content: { "application/json": { schema: bodySchema } } };
    op["x-request-envelope"] = { attributes_path: b.Envelope.RequestPath ?? [] };
  }

  // Responses
  const responses: Record<string, any> = {};
  const item =
    w.slot === "read" || w.slot === "create" || w.slot === "update"
      ? itemSchemaRef(md, b)
      : undefined;
  if (w.slot === "list") {
    responses["200"] = {
      description: `A list of ${b.TypeName} objects.`,
      content: { "application/json": { schema: listSchemaRef(md, b) } },
    };
  } else if (w.slot === "read") {
    responses["200"] = {
      description: `A single ${b.TypeName}.`,
      content: { "application/json": { schema: item } },
    };
  } else if (w.slot === "create") {
    if ((res?.statusChecks ?? []).includes("==200"))
      responses["200"] = {
        description: `The ${noun} already exists: the existing object, unchanged (the Terraform provider checks for this status and refuses to adopt it).`,
        content: { "application/json": { schema: item } },
      };
    responses["201"] = {
      description: `A single ${b.TypeName}.`,
      content: { "application/json": { schema: item } },
    };
  } else if (w.slot === "update") {
    responses["200"] = {
      description: `A single ${b.TypeName}.`,
      content: { "application/json": { schema: item } },
    };
  } else if (w.slot === "delete") {
    responses["204"] = { description: "No content." };
  } else if (w.change) {
    responses["202"] = {
      description:
        "Accepted. The change continues in the background; follow `x-wait` where present. The sources don't describe this body beyond the object's `id` that waits bind to.",
      content: { "application/json": { schema: { type: "object" } } },
    };
  } else {
    responses["200"] = {
      description: "The object.",
      content: { "application/json": { schema: { type: "object" } } },
    };
  }
  const errRef = { $ref: `#/components/schemas/${errorSchemaName(api)}` };
  md.doc.components.schemas[errorSchemaName(api)] ??= errorSchema(b);
  for (const [code, d] of Object.entries(ERROR_STATUSES[api]))
    responses[code] = { description: d, content: { "application/json": { schema: errRef } } };
  op.responses = responses;
  op["x-response-envelope"] = envelopeExt(w.ep.Envelope, b);

  // Waits
  const waits = db.waitsParsed ?? {};
  if (w.slot === "create" && waits.create) op["x-wait"] = waits.create;
  if (w.slot === "update" && waits.update) op["x-wait"] = waits.update;
  if (w.slot === "delete" && waits.delete) op["x-wait"] = waits.delete;
  if (w.change) {
    const parsed = (db.inPlaceParsed ?? []).find((p) => p.field === w.change!.Field);
    const wait = w.slot.startsWith("set:") ? parsed?.wait : parsed?.unsetWait;
    if (wait) op["x-wait"] = wait;
  }
  const notes: string[] = [];
  if (op["x-wait"])
    notes.push(
      `x-wait: the Terraform provider's wait policy for this write (wait.go): poll get_${b.Resource} every 1, 2, 3, then 5 s, for at most an hour, until \`success\` holds; a \`failure\` predicate ends the wait as failed. \`bindings\` name where the path variables come from (\`result\` = this response, \`request\` = this request body, \`before\` = the object read before the change).`,
    );
  if (w.slot === "delete" && b.DeleteRetryCodes?.length)
    notes.push(
      `A delete refused with error code ${b.DeleteRetryCodes.map((c) => `\`${c}\``).join(", ")} ends by itself (what held the object is going away); the Terraform provider retries it for up to 5 minutes.`,
    );
  if (w.slot === "create" && b.ReservedField)
    notes.push(
      `After a delete, \`${b.ReservedField}\` stays reserved for a while: a create reusing it is refused ("${b.ReservedMessage}") until the delete finishes.`,
    );
  if (
    w.slot === "create" ||
    w.slot === "read" ||
    w.slot === "update" ||
    w.slot === "delete" ||
    w.slot === "list"
  )
    notes.push(
      "Success status per the Terraform provider's mock API (mockapi.go); the provider itself accepts any 2xx.",
    );
  if (notes.length) op["x-notes"] = notes;
  op["x-terraform"] = [{ binding: b.Resource, slot: w.slot }];

  // Summary / description
  const objDesc = (res?.description || ds?.description || "").trim();
  op.summary = summaryFor(w, b, opId);
  if (w.slot === "create" && objDesc) op.description = objDesc;

  const pathItem = (md.doc.paths[w.ep.Path] ??= {});
  if (pathItem[method]) throw new Error(`path clash ${w.ep.Method} ${w.ep.Path}`);
  pathItem[method] = op;
  md.ops.set(key, op);
  if (!md.doc.tags.some((t: any) => t.name === tag)) {
    const owner = bindingByResource.get(tag);
    const src = owner ? sourcesOf(owner.binding) : { res: undefined, ds: undefined };
    md.doc.tags.push({
      name: tag,
      description: (src.res?.description || src.ds?.description || tag).trim(),
    });
  }
  return opId;
};

const summaryFor = (w: Wire, b: Binding, opId: string) => {
  const noun = b.Resource.replace(/_/g, " ");
  switch (w.slot) {
    case "create":
      return `Create a ${noun}.`;
    case "read":
      return `Get a ${noun}.`;
    case "list":
      return `List ${noun}s.`;
    case "update":
      return `Update a ${noun}.`;
    case "delete":
      return `Delete a ${noun}.`;
  }
  const c = w.change!;
  const [verb] = opId.split("_");
  return `${pascal(verb!)}: ${w.slot.startsWith("set:") ? "set" : "unset"} \`${c.Field}\` of a ${noun} in place.`;
};

const itemSchemaRef = (md: ManualDoc, b: Binding): any => {
  const P = pascal(b.Resource);
  ensureObjectSchema(md, b);
  const itemPath = b.Envelope.ItemPath ?? [];
  if (itemPath.length === 0) return { $ref: `#/components/schemas/${P}` };
  const name = `${P}Document`;
  md.doc.components.schemas[name] ??= wrap(itemPath, { $ref: `#/components/schemas/${P}` });
  // get_quota answers `meta` beside `data` (observed live, us-west-2a, 2026-12-01; no source
  // describes its members).
  if (md.api === "cloud")
    md.doc.components.schemas[name].properties.meta ??= {
      type: "object",
      additionalProperties: true,
      description: "Response metadata; observed live, members not described by any source.",
    };
  return { $ref: `#/components/schemas/${name}` };
};

const listSchemaRef = (md: ManualDoc, b: Binding): any => {
  const P = pascal(b.Resource);
  ensureObjectSchema(md, b);
  const listPath = b.Envelope.ListPath ?? [];
  const name = `${P}List`;
  if (!md.doc.components.schemas[name]) {
    const arr = { type: "array", items: { $ref: `#/components/schemas/${P}` } };
    const s = listPath.length ? wrap(listPath, arr) : arr;
    if (b.Pagination.Via === "increment") {
      const [k1, k2] = b.Pagination.Path ?? [];
      if (!k1 || !k2) throw new Error(`increment pagination path for ${b.Resource}`);
      // Terraform pages by `meta.total`; every paginated Cloud list also answers `meta.page` and
      // `meta.per_page` (observed live, us-west-2a, 2026-12-01: scripts/spec/live-check.ts, and the
      // earlier spec/patches/openapi/cloud/list-meta-page.json).
      if (k1 !== "meta" || k2 !== "total")
        throw new Error(`increment pagination path ${k1}.${k2} for ${b.Resource}`);
      s.properties.meta = listMetaSchema();
    } else if (b.Pagination.Via === "url") {
      s.properties.pagination = { $ref: "#/components/schemas/PaginationPageNumber" };
      md.doc.components.schemas.PaginationPageNumber ??= structuredClone(
        docs.incidents.components.schemas.PaginationPageNumber,
      );
    }
    md.doc.components.schemas[name] = s;
  }
  return { $ref: `#/components/schemas/${name}` };
};

const wrap = (p: string[], leaf: any): any => {
  let s = leaf;
  for (let i = p.length - 1; i >= 0; i--) s = { type: "object", properties: { [p[i]!]: s } };
  return s;
};

const ensureObjectSchema = (md: ManualDoc, b: Binding) => {
  const P = pascal(b.Resource);
  if (md.doc.components.schemas[P]) return;
  const { res } = sourcesOf(b);
  const nullOnUpdate = new Set(res?.bodyKeys.updateBody ?? []);
  const props: Record<string, any> = {};
  for (const [k, info] of responseAttrs(b)) {
    if (isJsonApi(b) && k === "id") continue;
    props[k] = attrSchema(k, info.attr, "output", {
      stringMap: isStringMap(b.Resource, k),
      readOnly: info.readOnly,
      format: info.format,
      nullable: mentionsNull(info.attr) || nullOnUpdate.has(k),
    });
  }
  if (!isJsonApi(b)) {
    if (props.id)
      props.id = {
        type: ["string", "integer"],
        description: `The ${b.TypeName}'s ID. The sources don't say whether the wire value is a string or a number (Terraform stringifies it).`,
        readOnly: true,
      };
    md.doc.components.schemas[P] = { type: "object", properties: props };
    return;
  }
  md.doc.components.schemas[P] = {
    type: "object",
    properties: {
      id: { type: "string", description: `The ${b.TypeName}'s id.` },
      type: { type: "string", const: b.TypeName },
      attributes: { type: "object", properties: props },
    },
  };
};

// Build the manual documents.
const manualOpOf = new Map<string, Record<string, string>>(); // binding -> slot -> opId
for (const db of [...dump.bindings].sort((a, b) =>
  a.binding.Resource.localeCompare(b.binding.Resource),
)) {
  const cov = coverage.get(db.binding.Resource)!;
  if (cov.uncovered.length === 0) continue;
  const md = manualDocs.get(cov.api)!;
  const slots: Record<string, string> = {};
  for (const w of wiresOf(db.binding)) slots[w.slot] = addManualOperation(md, db, w);
  manualOpOf.set(db.binding.Resource, slots);
}

// ---------------------------------------------------------------------------
// Second source: Better Stack's human API reference (spec/manual/source/docs, fetch-docs.ts)
// ---------------------------------------------------------------------------
//
// Every documented operation is merged into the manual documents:
// - an operation Terraform also uses keeps its name, request semantics and waits; the docs add
//   `externalDocs`, the real success status, the documented error statuses, documented query
//   parameters and request fields Terraform doesn't send, and response fields; they correct response
//   types where they contradict the Terraform-derived guess (id types, nullability, base types);
// - an operation only the docs have is added with schemas built from the page.
// Every difference is recorded in spec/manual/source/docs-diff.json.

const docsLoaded = loadDocs();

/**
 * Fields that carry secrets in the docs' operations (passwords, tokens, URIs with credentials, private
 * keys, kubeconfigs, webhook signing secrets, export headers). Matched by dotted name or leaf name.
 */
const SENSITIVE_DOC_FIELDS = new Set([
  "password",
  "root_password",
  "auth_token",
  "uri",
  "tls_uri",
  "pooled_uri",
  "public_uri",
  "public_pooled_uri",
  "kubeconfig",
  "secret_access_key",
  "origin_secret_access_key",
  "private_key",
  "secret",
  "headers",
  "properties.sasl.password",
]);
const sensitiveDoc = (dotted: string) =>
  SENSITIVE_DOC_FIELDS.has(dotted) ||
  SENSITIVE_DOC_FIELDS.has(dotted.split(".").pop()!.replace(/\[\]$/, ""));

/**
 * Tags for docs groups that have no operation Terraform uses (groups with one take that binding's
 * tag). Explicit so a new group fails the generator instead of getting a guessed name.
 */
const DOC_GROUP_TAGS: Record<string, string> = {
  "clickhouse-events": "clickhouse_event",
  "clickhouse-snapshots": "clickhouse_snapshot",
  events: "server_event",
  ips: "ip",
  "kafka-events": "kafka_event",
  "kubernetes-events": "kubernetes_event",
  "kubernetes-snapshots": "kubernetes_snapshot",
  "load-balancer-events": "load_balancer_event",
  "mysql-events": "mysql_event",
  "mysql-snapshots": "mysql_snapshot",
  "object-cache-events": "object_cache_event",
  "postgres-events": "postgres_event",
  "postgres-snapshots": "postgres_snapshot",
  "server-public-ips": "server_public_ip",
  "server-type-availabilities": "server_type_availability",
  snapshots: "snapshot",
  "valkey-events": "valkey_event",
  "valkey-snapshots": "valkey_snapshot",
  "volume-snapshots": "volume_snapshot",
};

/**
 * Documented fields NOT merged yet, each with the reason. The offline mock (test/mock, not owned
 * here) echoes every create field back into the object by name; these create-only inputs share a
 * name with a differently shaped response field (or a request boolean with a response string), so
 * modelling them breaks the mock's round trip. Listed in docs-diff.json as "deferred".
 */
const DEFERRED_DOC_FIELDS: Record<string, string> = {
  "ServerCreate.root_password":
    "request boolean `root_password` vs the create response's string `root_password`; the mock echoes the boolean",
  "Server.root_password": "see ServerCreate.root_password",
  "ServerCreate.cloudflare_records":
    "create input `cloudflare_records[]` ({cloudflare_account_id, cloudflare_domain, ...}) vs the response's `cloudflare_records[]` ({id, type, domain, ...})",
  "KafkaCreate.topics": "create input `topics[]` vs the response's `topics[]` of a different shape",
  "KubernetesClusterCreate.node_pools":
    "create input `node_pools[]` vs the response's `node_pools[]` of a different shape",
  "LoadBalancerCreate.services":
    "create input `services[]` vs the response's `services[]` of a different shape",
  "LoadBalancerCreate.targets":
    "create input `targets[]` vs the response's `targets[]` of a different shape",
};

interface DocsDiffEntry {
  operationId: string;
  endpoint: string;
  docsUrl: string;
  kind: string;
  detail: string;
}
const docsDiff: DocsDiffEntry[] = [];
const schemaCorrections: {
  component: string;
  field: string;
  old: unknown;
  new: unknown;
  docsUrl: string;
}[] = [];
const docsAdded: {
  api: ApiName;
  operationId: string;
  tag: string;
  method: string;
  path: string;
  docsUrl: string;
  title: string;
}[] = [];
const docsCodes = new Map<
  string,
  {
    statuses: Set<number>;
    meaning: string;
    retryable: boolean;
    sources: string[];
    operations: Set<string>;
  }
>();

const typeSet = (s: any): string[] => {
  if (!s) return [];
  if (s.$ref) return ["$ref"];
  const t = s.type;
  return (Array.isArray(t) ? t : t === undefined ? [] : [t]).slice().sort();
};
const baseTypes = (s: any) => typeSet(s).filter((t) => t !== "null");
const sameList = (a: unknown[], b: unknown[]) =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

const resolveRef = (md: ManualDoc, s: any): { name?: string; schema: any } => {
  if (s?.$ref) {
    const name = String(s.$ref).split("/").pop()!;
    return { name, schema: md.doc.components.schemas[name] };
  }
  return { schema: s };
};

/** The object schema a response returns per item: through `List` wrappers and `Document` envelopes. */
const itemSchemaOf = (
  md: ManualDoc,
  respSchema: any,
): { name?: string; props: Record<string, any> } | undefined => {
  let { name, schema } = resolveRef(md, respSchema);
  if (!schema) return undefined;
  for (let i = 0; i < 4; i++) {
    const props = schema.properties ?? {};
    const keys = Object.keys(props);
    const arrayKey = keys.find((k) => props[k]?.type === "array" && props[k]?.items?.$ref);
    if (
      keys.length &&
      arrayKey &&
      keys.every((k) => k === arrayKey || k === "meta" || k === "pagination")
    ) {
      ({ name, schema } = resolveRef(md, props[arrayKey].items));
      continue;
    }
    if (props.data?.$ref && keys.every((k) => k === "data" || k === "meta")) {
      ({ name, schema } = resolveRef(md, props.data));
      continue;
    }
    break;
  }
  if (!schema?.properties) return undefined;
  // JSON:API resource: its fields live under attributes.
  if (schema.properties.attributes?.properties && schema.properties.type?.const)
    return { name, props: schema.properties.attributes.properties };
  return { name, props: schema.properties };
};

/** Merge a docs-built schema into ours (responses): add fields, take the docs' types and nullability. */
const mergeResponseSchema = (ours: any, docs: any, where: string, url: string, op: string) => {
  if (!ours?.properties || !docs?.properties) return;
  for (const [k, d] of Object.entries<any>(docs.properties)) {
    const field = `${where}.${k}`;
    const o = ours.properties[k];
    if (!o) {
      const deferred = DEFERRED_DOC_FIELDS[`${where}.${k}`];
      if (deferred) {
        docsDiff.push({
          operationId: op,
          endpoint: where,
          docsUrl: url,
          kind: "deferred",
          detail: `${k}: ${deferred}`,
        });
        continue;
      }
      ours.properties[k] = { ...d, "x-source": "docs" };
      docsDiff.push({
        operationId: op,
        endpoint: where,
        docsUrl: url,
        kind: "response field added",
        detail: k,
      });
      continue;
    }
    if (o.$ref) continue;
    const ob = baseTypes(o);
    const db = baseTypes(d);
    const oNull = typeSet(o).includes("null");
    const dNull = typeSet(d).includes("null");
    if (db.length && !sameList(ob, db)) {
      schemaCorrections.push({
        component: where,
        field: k,
        old: o.type ?? "any",
        new: d.type,
        docsUrl: url,
      });
      o.type = d.type;
      if (d.format) o.format = d.format;
      else delete o.format;
      if (d.type === "object" || (Array.isArray(d.type) && d.type.includes("object"))) {
        if (d.properties && !o.properties && !o.additionalProperties) o.properties = d.properties;
      }
      if (d.items && !o.items) o.items = d.items;
    } else if (db.length && oNull !== dNull) {
      const next = dNull ? [...ob, "null"] : ob.length === 1 ? ob[0] : ob;
      schemaCorrections.push({ component: where, field: k, old: o.type, new: next, docsUrl: url });
      o.type = next;
      if (o.enum)
        o.enum = dNull
          ? [...o.enum.filter((x: unknown) => x !== null), null]
          : o.enum.filter((x: unknown) => x !== null);
    }
    if (d["x-sensitive"] && !o["x-sensitive"]) {
      o["x-sensitive"] = true;
      schemaCorrections.push({
        component: where,
        field: k,
        old: "not sensitive",
        new: "x-sensitive",
        docsUrl: url,
      });
    }
    const oe: unknown[] = o.enum ?? o.items?.enum ?? [];
    const de: unknown[] = d.enum ?? d.items?.enum ?? [];
    if (
      de.length &&
      oe.length &&
      !sameList(
        oe.filter((x) => x !== null),
        de.filter((x) => x !== null),
      )
    )
      docsDiff.push({
        operationId: op,
        endpoint: where,
        docsUrl: url,
        kind: "response enum differs",
        detail: `${k}: ours ${JSON.stringify(oe)} docs ${JSON.stringify(de)}`,
      });
    // One level down: nested objects and arrays of objects.
    if (o.properties && d.properties) mergeResponseSchema(o, d, field, url, op);
    if (o.items?.properties && d.items?.properties)
      mergeResponseSchema(o.items, d.items, `${field}[]`, url, op);
  }
  for (const k of Object.keys(ours.properties))
    if (!docs.properties[k] && ours.properties[k]?.["x-source"] !== "docs")
      docsDiff.push({
        operationId: op,
        endpoint: where,
        docsUrl: url,
        kind: "response field not documented",
        detail: k,
      });
};

/** The sentences of a response description that name the code. */
const meaningOf = (code: string, description: string) => {
  const sentences = description.split(/(?<=\.)\s+/);
  const hit = sentences.filter((x) => x.includes(`\`${code}\``));
  return (hit.length ? hit : sentences).join(" ");
};

const recordCodes = (d: DocOp, operationId: string) => {
  const lines = fs.readFileSync(path.join(docsDir, d.file), "utf8").split("\n");
  for (const c of errorCodesOf(d)) {
    const meaning = meaningOf(c.code, c.description);
    // Temporary, per the docs' words: the code's own sentence says the work is in progress, or the
    // response says to try again / wait (which covers every code it lists).
    const retryable =
      /in progress|still being/i.test(meaning) || /try again|wait as long/i.test(c.description);
    const e = docsCodes.get(c.code) ?? {
      statuses: new Set<number>(),
      meaning,
      retryable,
      sources: [],
      operations: new Set<string>(),
    };
    e.retryable ||= retryable;
    e.operations.add(operationId);
    e.statuses.add(c.status);
    const line = lines.findIndex(
      (l) => l.includes(`\`${c.code}\``) || l.includes(`"code": "${c.code}"`),
    );
    e.sources.push(`spec/manual/source/docs/${d.file}:${line + 1}`);
    docsCodes.set(c.code, e);
  }
};

const docsErrorResponses = (md: ManualDoc, d: DocOp) => {
  const out: Record<string, any> = {};
  const errRef = { $ref: `#/components/schemas/${errorSchemaName(md.api)}` };
  for (const r of d.responses)
    if (r.status >= 400)
      out[String(r.status)] = {
        description: r.description,
        content: { "application/json": { schema: errRef } },
      };
  return out;
};

const queryParamOf = (p: DocParam) => {
  const { schema, nullable } = baseTypeSchema(p.type);
  const e = enumOf(p.description);
  if (e && schema.type === "string") schema.enum = e;
  return {
    name: p.name,
    in: "query",
    required: p.required,
    schema: nullable ? nullableSchema(schema) : schema,
    description: p.description,
    "x-source": "docs",
  };
};

/** The example object the response attributes describe: the body, or a list body's first item. */
const itemExampleOf = (d: DocOp): unknown => {
  const ex = exampleOf(successOf(d));
  if (
    ex &&
    typeof ex === "object" &&
    !Array.isArray(ex) &&
    Array.isArray(ex.data) &&
    !d.attributes.some((a) => a.name.startsWith("data"))
  )
    return ex.data[0];
  return ex;
};

const enrichOperation = (md: ManualDoc, op: any, d: DocOp) => {
  const id = op.operationId as string;
  const where = `${d.method} ${d.path}`;
  const diff = (kind: string, detail: string) =>
    docsDiff.push({ operationId: id, endpoint: where, docsUrl: d.url, kind, detail });
  op.externalDocs = { description: d.title, url: d.url };
  op["x-source"] = ["terraform", "docs"];
  recordCodes(d, id);
  // Success status
  const success = successOf(d);
  const ours = Object.keys(op.responses).filter((c) => c.startsWith("2"));
  if (success && !ours.includes(String(success.status))) {
    const from = ours.find((c) => c !== "200" || ours.length === 1) ?? ours[0]!;
    diff("success status", `${ours.join("/")} -> ${success.status}`);
    const resp = op.responses[from];
    delete op.responses[from];
    if (success.status === 204) op.responses["204"] = { description: success.description };
    else op.responses[String(success.status)] = { ...resp, description: success.description };
  }
  // Error statuses: the docs' list replaces the client-derived one.
  const docErr = docsErrorResponses(md, d);
  const ourErr = Object.keys(op.responses).filter((c) => !c.startsWith("2"));
  if (Object.keys(docErr).length) {
    const added = Object.keys(docErr).filter((c) => !ourErr.includes(c));
    const dropped = ourErr.filter((c) => !docErr[c]);
    if (added.length || dropped.length)
      diff("error statuses", `+${added.join(",") || "-"} -${dropped.join(",") || "-"}`);
    for (const c of ourErr) delete op.responses[c];
    Object.assign(op.responses, docErr);
  }
  // Query parameters
  op.parameters ??= [];
  for (const q of d.queryParams) {
    if (op.parameters.some((p: any) => p.in === "query" && p.name === q.name)) continue;
    op.parameters.push(queryParamOf(q));
    diff("query parameter added", q.name);
  }
  for (const p of op.parameters)
    if (p.in === "query" && !d.queryParams.some((q) => q.name === p.name) && p.name !== "team_id")
      diff("query parameter not documented", p.name);
  const docPath = new Set(d.pathParams.map((p) => p.name));
  const ourPath = (op.parameters as any[]).filter((p) => p.in === "path").map((p) => p.name);
  if (!sameList([...docPath], ourPath))
    diff("path parameter names", `ours ${ourPath.join(",")} docs ${[...docPath].join(",")}`);
  // Request body
  if (d.bodyParams.length) {
    const docsReq = objectFromParams(d.bodyParams, { mode: "input", sensitive: sensitiveDoc });
    const ref = op.requestBody?.content?.["application/json"]?.schema;
    const { name, schema } = resolveRef(md, ref);
    if (!schema) {
      const compName = `${pascal(id)}Request`;
      md.doc.components.schemas[compName] = docsReq;
      op.requestBody = {
        required: true,
        content: { "application/json": { schema: { $ref: `#/components/schemas/${compName}` } } },
      };
      op["x-request-envelope"] = { attributes_path: [] };
      diff("request body added", Object.keys(docsReq.properties).join(","));
    } else {
      for (const [k, dp] of Object.entries<any>(docsReq.properties)) {
        const o = schema.properties?.[k];
        if (!o) {
          const deferred = DEFERRED_DOC_FIELDS[`${name}.${k}`];
          if (deferred) {
            diff("deferred", `${name}.${k}: ${deferred}`);
            continue;
          }
          schema.properties[k] = { ...dp, "x-source": "docs" };
          diff("request field added", `${name}.${k}`);
          continue;
        }
        if (
          !o.$ref &&
          baseTypes(dp).length &&
          baseTypes(o).length &&
          !sameList(baseTypes(o), baseTypes(dp))
        )
          diff(
            "request field type differs",
            `${name}.${k}: ours ${JSON.stringify(o.type)} docs ${JSON.stringify(dp.type)}`,
          );
        const oReq = (schema.required ?? []).includes(k);
        const dReq = (docsReq.required ?? []).includes(k);
        if (oReq !== dReq)
          diff("request field required differs", `${name}.${k}: ours ${oReq} docs ${dReq}`);
        const oe: unknown[] = o.enum ?? o.items?.enum ?? [];
        const de: unknown[] = dp.enum ?? dp.items?.enum ?? [];
        if (
          de.length &&
          !sameList(
            oe.filter((x) => x !== null),
            de,
          )
        )
          diff(
            "request enum differs",
            `${name}.${k}: ours ${JSON.stringify(oe)} docs ${JSON.stringify(de)}`,
          );
      }
      for (const k of Object.keys(schema.properties ?? {}))
        if (!docsReq.properties[k]) diff("request field not documented", `${name}.${k}`);
    }
  } else if (op.requestBody)
    diff("request body not documented", "the docs list no body parameters");
  // Response
  if (d.attributes.length && success && success.status !== 204) {
    const resp = op.responses[String(success.status)];
    const schema = resp?.content?.["application/json"]?.schema;
    let docsResp = objectFromParams(d.attributes, {
      mode: "output",
      sensitive: sensitiveDoc,
      example: itemExampleOf(d),
    });
    const item = schema ? itemSchemaOf(md, schema) : undefined;
    // A list's docs describe either the items (plus `pagination`/`meta`) or the whole wrapper
    // (`versions`, `versions[].engine_version`): reduce both to the item.
    const wrapper = schema ? resolveRef(md, schema).schema : undefined;
    const arrayKey = Object.keys(wrapper?.properties ?? {}).find(
      (k) => wrapper.properties[k]?.type === "array" && wrapper.properties[k]?.items?.$ref,
    );
    if (arrayKey && docsResp.properties[arrayKey]?.items?.properties)
      docsResp = { type: "object", properties: docsResp.properties[arrayKey].items.properties };
    else if (arrayKey) {
      delete docsResp.properties.pagination;
      delete docsResp.properties.meta;
    }
    if (item?.name) {
      const jsonApi = !!md.doc.components.schemas[item.name]?.properties?.attributes;
      if (jsonApi) {
        delete docsResp.properties.id;
        delete docsResp.properties.type;
      }
      mergeResponseSchema({ properties: item.props }, docsResp, item.name, d.url, id);
    } else if (schema) {
      // A generic body (an in-place action's 202): the docs say what it is -- usually the object the
      // path addresses, which then reuses that object's schema.
      // "Returns the SSH key." with only `servers` listed: the object, plus the listed extras.
      const owner = ownerOfPath(md.api, d.path);
      const extrasOnObject =
        !docsResp.properties.id &&
        success.description.startsWith("Returns the ") &&
        owner !== undefined &&
        md.doc.components.schemas[pascal(owner)]?.properties !== undefined;
      const reuse = extrasOnObject ? pascal(owner!) : reusableComponent(md, d.path, docsResp);
      const compName = reuse ?? `${pascal(id)}Response`;
      if (reuse) mergeResponseSchema(md.doc.components.schemas[reuse], docsResp, reuse, d.url, id);
      else md.doc.components.schemas[compName] = docsResp;
      resp.content["application/json"].schema = { $ref: `#/components/schemas/${compName}` };
      schemaCorrections.push({
        component: `${id} response`,
        field: "(body)",
        old: "object",
        new: compName,
        docsUrl: d.url,
      });
    }
  }
};

/**
 * The schema of the object a path addresses (`/v1/networks/{id}/attach` -> Network), when a docs
 * response is that object: it has an `id` and at least 80% of its fields are the component's.
 */
const reusableComponent = (md: ManualDoc, p: string, docsItem: any): string | undefined => {
  const owner = ownerOfPath(md.api, p);
  if (!owner) return undefined;
  const name = pascal(owner);
  const comp = md.doc.components.schemas[name];
  const keys = Object.keys(docsItem.properties ?? {});
  if (!comp?.properties || comp.properties.attributes || !keys.includes("id")) return undefined;
  const shared = keys.filter((k) => comp.properties[k]).length;
  return shared / keys.length >= 0.8 ? name : undefined;
};

const docTagOf = (md: ManualDoc, d: DocOp): string => {
  const tags = new Map<string, number>();
  for (const o of docsLoaded.ops) {
    if (o.api !== md.api || o.group !== d.group) continue;
    const op = md.ops.get(`${o.method} ${normPath(o.path)}`);
    if (op && op["x-source"]?.includes("terraform"))
      tags.set(op.tags[0], (tags.get(op.tags[0]) ?? 0) + 1);
  }
  const best = [...tags].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  if (best) return best[0];
  const t = DOC_GROUP_TAGS[d.group];
  if (!t)
    throw new Error(`docs group ${d.group} has no Terraform operation and no DOC_GROUP_TAGS entry`);
  return t;
};

const docOpId = (md: ManualDoc, d: DocOp, tag: string): string => {
  const words = new Set<string>(d.group.split("-"));
  for (const w of tag.split("_"))
    for (const f of [w, `${w}s`, `${w}es`, w.replace(/y$/, "ies")]) words.add(f);
  const verb = d.page.split("-").filter((w) => !words.has(w));
  if (!verb.length) throw new Error(`${d.url}: no verb left in ${d.page}`);
  let id = `${verb.join("_")}_${tag}`;
  // A name Terraform's operations already use (team members' update/delete by email): the docs'
  // own path-addressed variant is `_by_id`.
  if (md.opIds.has(id)) id = `${id}_by_id`;
  if (md.opIds.has(id)) throw new Error(`${d.url}: operationId ${id} taken`);
  return id;
};

const addDocsOperation = (md: ManualDoc, d: DocOp) => {
  const tag = docTagOf(md, d);
  const id = docOpId(md, d, tag);
  md.opIds.add(id);
  recordCodes(d, id);
  const method = d.method.toLowerCase();
  const success = successOf(d);
  const op: any = {
    operationId: id,
    summary: d.title.endsWith(".") ? d.title : `${d.title}.`,
    ...(d.summary ? { description: [d.summary, ...d.info].join("\n\n") } : {}),
    tags: [tag],
    security: [{ teamApiToken: [] }, { globalApiToken: [] }],
    "x-access": method === "get" ? "read" : "write",
    "x-api": md.api,
    "x-endpoint": `${d.method} ${describeEndpoint(d.path)}`,
    externalDocs: { description: d.title, url: d.url },
    "x-source": ["docs"],
    parameters: [] as any[],
  };
  for (const v of [...d.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!)) {
    const p = d.pathParams.find((x) => x.name === v);
    op.parameters.push({
      name: v,
      in: "path",
      required: true,
      schema: { type: "string" },
      description: p?.description || `The ${v.replace(/_/g, " ")}.`,
    });
  }
  for (const q of d.queryParams) op.parameters.push(queryParamOf(q));
  const hasTeamQuery = d.queryParams.some((q) => q.name === "team_id");
  if (md.api === "cloud" && !hasTeamQuery) op["x-no-selector"] = true;
  if (d.bodyParams.length) {
    const compName = `${pascal(id)}Request`;
    md.doc.components.schemas[compName] = objectFromParams(d.bodyParams, {
      mode: "input",
      sensitive: sensitiveDoc,
    });
    op.requestBody = {
      required: true,
      content: { "application/json": { schema: { $ref: `#/components/schemas/${compName}` } } },
    };
    op["x-request-envelope"] = { attributes_path: [] };
  }
  const responses: Record<string, any> = {};
  const status = success?.status ?? 200;
  const example = exampleOf(success);
  if (status === 204 || (!d.attributes.length && example === undefined)) {
    responses[String(status)] = { description: success?.description ?? "No content." };
    op["x-response-envelope"] = { item_path: [], attributes_path: [] };
  } else {
    const item = d.attributes.length
      ? objectFromParams(d.attributes, {
          mode: "output",
          sensitive: sensitiveDoc,
          example: itemExampleOf(d),
        })
      : { type: "object", description: "The docs give an example but no attribute list." };
    const owner = bindingByResource.get(tag)?.binding;
    if (owner && isJsonApi(owner) && !Array.isArray(example?.data)) {
      // JSON:API (account): the object is the binding's own resource, in its Document envelope.
      const ref = itemSchemaRef(md, owner);
      const it = itemSchemaOf(md, ref)!;
      delete item.properties.id;
      delete item.properties.type;
      mergeResponseSchema({ properties: it.props }, item, it.name!, d.url, id);
      op["x-response-envelope"] = envelopeExt(owner.Read?.Envelope ?? null, owner);
      responses[String(status)] = {
        description: success?.description ?? "OK.",
        content: { "application/json": { schema: ref } },
      };
      Object.assign(responses, docsErrorResponses(md, d));
      op.responses = responses;
      return finishDocsOperation(md, d, op, id, tag, method);
    }
    const isList =
      example &&
      typeof example === "object" &&
      !Array.isArray(example) &&
      Array.isArray(example.data) &&
      !d.attributes.some((a) => a.name === "data" || a.name.startsWith("data"));
    // A tag's own list/get/create/update share the tag's object; any other list (consumer groups,
    // metrics series) gets its own item schema.
    const itemName = isList
      ? id.startsWith("list_")
        ? pascal(tag)
        : `${pascal(id)}Item`
      : /^(get|create|update)_/.test(id)
        ? pascal(tag)
        : (reusableComponent(md, d.path, item) ?? `${pascal(id)}Response`);
    if (md.doc.components.schemas[itemName] && !md.doc.components.schemas[itemName]["x-source"]) {
      // Terraform already has this object (a restore that returns the instance): merge into it.
      mergeResponseSchema(md.doc.components.schemas[itemName], item, itemName, d.url, id);
    } else if (md.doc.components.schemas[itemName]) {
      mergeResponseSchema(md.doc.components.schemas[itemName], item, itemName, d.url, id);
    } else {
      md.doc.components.schemas[itemName] = { ...item, "x-source": "docs" };
    }
    let schemaRef: any = { $ref: `#/components/schemas/${itemName}` };
    const hasId = d.attributes.some((a) => a.name === "id");
    if (isList) {
      const listName = id.startsWith("list_") ? `${pascal(tag)}List` : `${pascal(id)}Response`;
      const paged =
        d.queryParams.some((q) => q.name === "page") &&
        d.queryParams.some((q) => q.name === "per_page");
      md.doc.components.schemas[listName] ??= {
        type: "object",
        properties: {
          data: { type: "array", items: { $ref: `#/components/schemas/${itemName}` } },
          meta: paged
            ? withCountMeta(listMetaSchema(), d)
            : {
                type: "object",
                additionalProperties: true,
                description:
                  "Response metadata. The docs show an empty object; list_server_type_availability answers `count` (observed live).",
              },
        },
        "x-source": "docs",
      };
      schemaRef = { $ref: `#/components/schemas/${listName}` };
      op["x-response-envelope"] = {
        item_path: [],
        list_path: ["data"],
        attributes_path: [],
        ...(hasId ? { id_path: ["id"] } : {}),
      };
      if (paged) {
        const per = d.queryParams.find((q) => q.name === "per_page")!;
        const max = /(?:at most|maximum|up to) (\d+)/i.exec(per.description)?.[1];
        op["x-pagination"] = {
          style: "page-number",
          page_param: "page",
          size_param: "per_page",
          ...(max ? { max_size: Number(max) } : {}),
          total_path: ["meta", "total"],
        };
      } else op["x-pagination"] = { style: "none" };
    } else {
      op["x-response-envelope"] = {
        item_path: [],
        list_path: ["data"],
        attributes_path: [],
        ...(hasId ? { id_path: ["id"] } : {}),
      };
    }
    responses[String(status)] = {
      description: success?.description ?? "OK.",
      content: { "application/json": { schema: schemaRef } },
    };
  }
  Object.assign(responses, docsErrorResponses(md, d));
  op.responses = responses;
  return finishDocsOperation(md, d, op, id, tag, method);
};

const finishDocsOperation = (
  md: ManualDoc,
  d: DocOp,
  op: any,
  id: string,
  tag: string,
  method: string,
) => {
  const pathItem = (md.doc.paths[d.path] ??= {});
  if (pathItem[method]) throw new Error(`docs op clash ${d.method} ${d.path}`);
  pathItem[method] = op;
  md.ops.set(`${d.method} ${normPath(d.path)}`, op);
  if (!md.doc.tags.some((t: any) => t.name === tag))
    md.doc.tags.push({ name: tag, description: tagDescription(tag, d) });
  docsAdded.push({
    api: md.api,
    operationId: id,
    tag,
    method: d.method,
    path: d.path,
    docsUrl: d.url,
    title: d.title,
  });
};

const tagDescription = (tag: string, d: DocOp) => {
  const owner = bindingByResource.get(tag);
  if (owner) {
    const s = sourcesOf(owner.binding);
    return (s.res?.description || s.ds?.description || tag).trim();
  }
  return `${pascal(tag).replace(/([a-z])([A-Z])/g, "$1 $2")} (documented in ${d.group}; no Terraform resource).`;
};

/**
 * A list with a `count` query parameter echoes it in `meta.count` (list_server_type_availability,
 * observed live, us-west-2a, 2026-12-01).
 */
function withCountMeta(meta: any, d: DocOp) {
  const q = d.queryParams.find((x) => x.name === "count");
  if (q)
    meta.properties.count = {
      type: "integer",
      description: `The \`count\` the request asked for. ${q.description}`.trim(),
    };
  return meta;
}

/** Cloud list meta: `total` (Terraform's page-number pagination) plus `page`/`per_page` (observed live). */
function listMetaSchema() {
  return {
    type: "object",
    properties: {
      total: {
        type: "integer",
        description: "How many results the whole list holds, across every page.",
      },
      page: { type: "integer", description: "The page this response holds, starting at 1." },
      per_page: { type: "integer", description: "How many results a page holds." },
    },
  };
}

for (const d of docsLoaded.ops) {
  const md = manualDocs.get(d.api);
  if (!md) throw new Error(`docs page for ${d.api}, which has no manual document`);
  if (d.baseUrl !== md.doc.servers[0].url)
    throw new Error(`${d.url}: base_url ${d.baseUrl} != ${md.doc.servers[0].url}`);
  const op = md.ops.get(`${d.method} ${normPath(d.path)}`);
  if (op) enrichOperation(md, op, d);
}
for (const d of docsLoaded.ops) {
  const md = manualDocs.get(d.api)!;
  if (!md.ops.has(`${d.method} ${normPath(d.path)}`)) addDocsOperation(md, d);
}
for (const md of manualDocs.values())
  for (const op of md.ops.values())
    if (!op["x-source"]) {
      op["x-source"] = ["terraform"];
      docsDiff.push({
        operationId: op.operationId,
        endpoint: op["x-endpoint"],
        docsUrl: "",
        kind: "not documented",
        detail: "no reference page",
      });
    }

// Documented error codes join the Terraform-derived ones in x-error-codes: every code becomes a
// typed error class of the SDK (Typed Error Doctrine), attached to the operations whose reference
// pages list it, with the category its meaning has (CLOUD_CODE_CLASSES).

/**
 * What kind of failure each Cloud code is, beyond its status. Every code the sources name must be
 * here (the generator fails otherwise), so a new code is classified on purpose:
 * - `transient`: the work is in progress / the zone is busy / the docs say to try again -- the
 *   SDK marks it retryable (`RetryableError`), so `Retry` and resources wait and try again.
 * - `gone`: the object is already deleted (`*_destroyed`) -- terminal; `NotFoundError` too, so a
 *   delete can treat it as done.
 * - `dependency`: refused because something still uses/holds it -- `DependencyViolationError`.
 * - `exists`: already in the requested state -- `AlreadyExistsError`.
 * - `quota`: a limit or quota -- `QuotaError`.
 * - `throttle`: rate limited -- retryable with throttling.
 * - `state`: the object's state doesn't allow it (terminal for this request) -- status category only.
 * - `invalid` / `auth` / `server`: status category only.
 */
const CLOUD_CODE_CLASSES: Record<
  string,
  | "transient"
  | "gone"
  | "dependency"
  | "exists"
  | "quota"
  | "throttle"
  | "state"
  | "invalid"
  | "auth"
  | "server"
> = {
  "*_limit_reached": "quota",
  already_attached: "exists",
  already_in_rescue: "exists",
  bad_request: "invalid",
  certificate_in_use: "dependency",
  cluster_busy: "transient",
  cluster_not_ready: "transient",
  concurrent_create_limit: "transient",
  concurrent_rescale_limit: "transient",
  consumer_groups_unavailable: "transient",
  cross_az_timeout: "transient",
  cross_az_unavailable: "transient",
  default_user_undeletable: "dependency",
  disk_usage_critical: "state",
  does_not_fit: "invalid",
  firewall_limit_reached: "quota",
  forbidden: "auth",
  insufficient_host_capacity: "state",
  insufficient_storage_budget: "invalid",
  internal_error: "transient",
  kubeconfig_not_ready: "transient",
  invalid_engine_version: "invalid",
  invalid_range: "invalid",
  ip_already_assigned: "exists",
  ip_already_reserved: "exists",
  ip_is_primary: "dependency",
  ip_not_assigned: "state",
  ip_out_of_range: "invalid",
  kafka_busy: "transient",
  kafka_destroyed: "gone",
  kafka_unavailable: "state",
  kubernetes_managed: "dependency",
  last_bucket: "dependency",
  locked: "state",
  metrics_unavailable: "transient",
  mysql_busy: "transient",
  network_exhausted: "quota",
  no_capacity: "transient",
  no_credentials: "state",
  no_failover_target: "state",
  not_attached: "state",
  not_found: "state",
  not_in_rescue: "state",
  object_proxy_busy: "transient",
  object_proxy_destroyed: "gone",
  orchestration_failed: "transient",
  organization_restricted: "auth",
  origin_check_failed: "invalid",
  payment_required: "quota",
  pool_disabled: "state",
  pool_empty: "transient",
  postgres_busy: "transient",
  quota_exceeded: "quota",
  rate_limited: "throttle",
  read_only_token: "auth",
  reservation_in_use: "transient",
  server_busy: "transient",
  server_destroyed: "gone",
  server_not_rescalable: "state",
  server_not_rescuable: "state",
  server_not_restartable: "state",
  server_not_restorable: "state",
  server_not_running: "state",
  server_not_snapshottable: "state",
  server_not_startable: "state",
  server_not_stoppable: "state",
  server_pooled: "dependency",
  server_rescaling: "transient",
  server_snapshotting: "transient",
  snapshot_busy: "transient",
  snapshot_in_progress: "transient",
  snapshot_not_restorable: "state",
  ssh_key_in_use: "dependency",
  subdomain_unavailable: "transient",
  team_required: "invalid",
  type_deprecated: "invalid",
  unauthorized: "auth",
  user_limit_reached: "quota",
  validation_failed: "invalid",
  valkey_busy: "transient",
  valkey_destroyed: "gone",
  valkey_unavailable: "state",
  volume_attached: "dependency",
  volume_busy: "transient",
  volume_destroyed: "gone",
  volume_not_attached: "state",
  volume_snapshot_busy: "transient",
  volume_snapshot_not_restorable: "state",
};

/** Conditions typed by status on specific operations, where the docs describe them without a code. */
const STATUS_CLASSES: {
  code: string;
  status: number;
  operations: string[];
  describedBy: RegExp;
  meaning: string;
}[] = [
  {
    code: "kubeconfig_not_ready",
    status: 409,
    operations: ["kubeconfig_kubernetes_cluster", "rotate_kubeconfig_kubernetes_cluster"],
    describedBy: /hasn't issued the (admin|new) token yet/,
    meaning:
      "The control plane hasn't issued the admin token yet (or the new one, after a rotation). Try again shortly; get the kubeconfig until it's ready rather than rotating again.",
  },
];

const CATEGORIES_OF_CLASS: Record<string, string[]> = {
  gone: ["NotFoundError"],
  dependency: ["DependencyViolationError"],
  exists: ["AlreadyExistsError"],
  quota: ["QuotaError"],
};

/**
 * Codes Terraform knows that stay service-wide (every operation can answer them, and the classes
 * already behave that way): `locked`, `rate_limited`, `not_found`.
 */
const SERVICE_WIDE_CODES = new Set(["locked", "rate_limited", "not_found"]);

{
  const md = manualDocs.get("cloud")!;
  const cloud = md.doc;
  const tfList: any[] = cloud["x-error-codes"];
  // The in-place "add an item" operations, where Terraform's `_limit_reached` handling applies.
  const itemAdds = uniqSorted(
    dump.bindings.flatMap((db) =>
      (db.binding.InPlace ?? [])
        .filter((c) => c.Items && apiOfHost(db.binding.BaseURL) === "cloud")
        .map((c) => manualOpOf.get(db.binding.Resource)?.[`set:${c.Field}`])
        .filter((x): x is string => !!x),
    ),
  );
  const classify = (code: string) => {
    const k = CLOUD_CODE_CLASSES[code];
    if (!k) throw new Error(`Cloud error code ${code} has no CLOUD_CODE_CLASSES entry`);
    return k;
  };
  const shape = (entry: any, kind: string, operations: string[] | undefined) => {
    entry.class = kind;
    const categories = CATEGORIES_OF_CLASS[kind];
    if (categories) entry.categories = categories;
    entry.retryable = kind === "transient" || kind === "throttle";
    if (kind === "throttle") entry.throttling = true;
    if (operations) entry.operations = operations;
    else delete entry.operations;
    return entry;
  };
  const exact: any[] = [];
  const wildcard: any[] = [];
  for (const entry of tfList) {
    const docs = docsCodes.get(entry.code);
    if (docs) {
      const sources = uniqSorted(docs.sources);
      entry.docsStatuses = [...docs.statuses].sort((a, b) => a - b);
      entry.source = [...entry.source, ...sources.slice(0, 3)];
      entry.docsPages = sources.length;
    }
    let operations: string[] | undefined;
    if (entry.match === "suffix") operations = itemAdds;
    else if (!SERVICE_WIDE_CODES.has(entry.code))
      operations = uniqSorted([
        ...(docs?.operations ?? []),
        ...(entry.code === "reservation_in_use" ? ["delete_reserved_ip"] : []),
      ]);
    (entry.match === "exact" ? exact : wildcard).push(
      shape(entry, classify(entry.code), operations),
    );
  }
  for (const [code, e] of [...docsCodes].sort(([a], [b]) => a.localeCompare(b))) {
    if (tfList.some((x) => x.code === code)) continue;
    const statuses = [...e.statuses].sort((a, b) => a - b);
    const sources = uniqSorted(e.sources);
    const kind = classify(code);
    exact.push(
      shape(
        {
          code,
          match: "exact",
          status: statuses.length === 1 ? statuses[0] : null,
          docsStatuses: statuses,
          meaning: e.meaning,
          retryable: false,
          retryableBasis:
            kind === "transient" || kind === "throttle"
              ? "Classified transient: the docs call it temporary (try again / in progress / busy / not ready)."
              : "Not transient per its meaning.",
          source: sources.slice(0, 3),
          docsPages: sources.length,
        },
        kind,
        uniqSorted(e.operations),
      ),
    );
  }
  // A condition the docs describe for an operation without naming a code: every 409 of the
  // kubeconfig endpoints means "the control plane hasn't issued the admin token yet" ("Try again
  // shortly"). Typed by status on those operations only, so it is retried, not a bare Conflict.
  for (const s of STATUS_CLASSES) {
    const ops = s.operations.filter((id) => [...md.ops.values()].some((o) => o.operationId === id));
    if (ops.length !== s.operations.length)
      throw new Error(`STATUS_CLASSES ${s.code}: unknown operation`);
    for (const id of ops) {
      const op = [...md.ops.values()].find((o) => o.operationId === id)!;
      const desc: string | undefined = op.responses?.[String(s.status)]?.description;
      if (!desc || !s.describedBy.test(desc))
        throw new Error(
          `STATUS_CLASSES ${s.code}: ${id}'s ${s.status} no longer says ${s.describedBy}`,
        );
    }
    exact.push(
      shape(
        {
          code: s.code,
          match: "status",
          status: s.status,
          meaning: s.meaning,
          retryable: false,
          retryableBasis: "The docs say to try again.",
          source: ops.map(
            (id) => [...md.ops.values()].find((o) => o.operationId === id)!.externalDocs.url,
          ),
          note: "The docs name no code for this condition: the class matches the status on these operations only.",
        },
        CLOUD_CODE_CLASSES[s.code]!,
        ops,
      ),
    );
  }
  for (const code of Object.keys(CLOUD_CODE_CLASSES))
    if (![...exact, ...wildcard].some((x) => x.code === code))
      throw new Error(`CLOUD_CODE_CLASSES lists ${code}, which no source names`);
  // Exact codes first: on an operation that lists both, `firewall_limit_reached` must win over the
  // `*_limit_reached` fallback (classes match in declaration order).
  exact.sort((a, b) => a.code.localeCompare(b.code));
  cloud["x-error-codes"] = [...exact, ...wildcard];
  for (const x of cloud["x-error-codes"])
    for (const id of x.operations ?? [])
      if (![...md.ops.values()].some((o) => o.operationId === id))
        throw new Error(`x-error-codes ${x.code}: unknown operation ${id}`);
}

const finalizeDoc = (md: ManualDoc) => {
  const d = md.doc;
  d.tags.sort((a: any, b: any) => a.name.localeCompare(b.name));
  d.paths = sortObject(d.paths);
  for (const item of Object.values<any>(d.paths)) {
    const ordered: any = {};
    for (const m of ["get", "post", "put", "patch", "delete"]) if (item[m]) ordered[m] = item[m];
    for (const op of Object.values<any>(ordered)) {
      op.parameters.sort((a: any, b: any) => (a.in === b.in ? 0 : a.in === "path" ? -1 : 1));
      if (!op.parameters.length) delete op.parameters;
    }
    Object.keys(item).forEach((k) => delete item[k]);
    Object.assign(item, ordered);
  }
  d.components.schemas = sortObject(d.components.schemas);
  return d;
};

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

const opIdForSlot = (b: Binding, slot: string): string | null => {
  const cov = coverage.get(b.Resource)!;
  const hit = cov.covered.find((c) => c.slot === slot);
  if (hit) return hit.operationId;
  return manualOpOf.get(b.Resource)?.[slot] ?? null;
};

const specPathOf = (b: Binding) => {
  const cov = coverage.get(b.Resource)!;
  return cov.uncovered.length === 0 ? officialSpecPath(cov.api) : manualSpecPath(cov.api);
};

const flatten = (
  attrs: Record<string, Attr>,
  pred: (a: Attr) => boolean,
  prefix = "",
): string[] => {
  const out: string[] = [];
  for (const [k, a] of Object.entries(attrs)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (pred(a)) out.push(p);
    if (a.attributes)
      out.push(...flatten(a.attributes, pred, a.nesting === "single" ? p : `${p}[]`));
  }
  return out.sort();
};

/** typeId per Terraform name, filled once names are assigned. */
const typeIdByTf = new Map<string, string>();

const pathVarsOf = (b: Binding) =>
  uniqSorted(
    wiresOf(b)
      .filter((w) => !w.change)
      .flatMap((w) => [...w.ep.Path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!)),
  );

const targetOfPathVar = (b: Binding, v: string): string | null => {
  const api = apiOfHost(b.BaseURL);
  for (const w of wiresOf(b)) {
    const idx = w.ep.Path.indexOf(`{${v}}`);
    if (idx < 0) continue;
    const owner = ownerOfPath(api, w.ep.Path.slice(0, idx + v.length + 2));
    if (owner && owner !== b.Resource) return owner;
  }
  return null;
};

const referenceTarget = (field: string): string | null => {
  if (field === "team_id") return "team";
  const base = field.replace(/_ids?$/, "");
  if (resourceByShort.has(base)) return base;
  if (dataSourceByShort.has(base)) return `data:${base}`;
  return null;
};

const pulumiResource = (tfName: string) => {
  if (!pulumi) return undefined;
  const short = shortName(tfName);
  // Pulumi keeps brand casing (ClickHouse, MySQL, CloudWatch, PagerDuty): match case-insensitively.
  const token = Object.keys(pulumi.resources).find(
    (t) => t.split("/")[1]!.split(":")[0]!.toLowerCase() === camel(short).toLowerCase(),
  );
  return token ? { token, schema: pulumi.resources[token] } : undefined;
};
const pulumiFunction = (tfName: string) => {
  if (!pulumi) return undefined;
  const fn = `get${pascal(shortName(tfName))}`;
  const token = Object.keys(pulumi.functions).find(
    (t) => t.split("/")[1]!.split(":")[0]!.toLowerCase() === fn.toLowerCase(),
  );
  return token ? { token, schema: pulumi.functions[token] } : undefined;
};

/** Pulumi's name for a Terraform attribute: camelCase, lists sometimes pluralized (tag_filter -> tagFilters). */
const pulumiKey = (props: Record<string, unknown>, tf: string): string | undefined => {
  for (const c of [camel(tf), camel(tf) + "s", camel(tf) + "es", camel(tf).replace(/y$/, "ies")])
    if (props[c]) return c;
  return undefined;
};

const compareWithPulumi = (res: TfSchema): { disagreements: string[]; naming: string[] } => {
  const p = pulumiResource(res.typeName);
  if (!p)
    return { disagreements: [`Pulumi schema has no resource for ${res.typeName}.`], naming: [] };
  const out: string[] = [];
  const naming: string[] = [];
  const inputs = p.schema.inputProperties ?? {};
  const props = p.schema.properties ?? {};
  const reqInputs = new Set<string>(p.schema.requiredInputs ?? []);
  const matched = new Set<string>();
  for (const [k, a] of Object.entries(res.attributes).sort(([x], [y]) => x.localeCompare(y))) {
    const isInput = !!(a.required || a.optional);
    if (k === "id") {
      if (isInput) {
        const tfNames = new Set(Object.keys(res.attributes).map(camel));
        const alt = Object.keys(inputs).find((x) => !tfNames.has(x) && !pulumiKeyReverse(res, x));
        if (alt) {
          matched.add(alt);
          naming.push(
            `Terraform's ${a.required ? "required" : "optional"} input \`id\` is \`${alt}\` in Pulumi (Pulumi reserves \`id\`).`,
          );
        } else out.push(`Terraform takes \`id\` as an input; Pulumi has no matching input.`);
      }
      continue;
    }
    const pk = pulumiKey({ ...inputs, ...props }, k);
    if (pk) matched.add(pk);
    if (pk && pk !== camel(k)) naming.push(`\`${k}\` is \`${pk}\` in Pulumi.`);
    const inp = pk ? inputs[pk] : undefined;
    if (isInput && !inp) out.push(`\`${k}\` is a Terraform input but not a Pulumi input.`);
    if (!isInput && inp) out.push(`\`${k}\` is computed-only in Terraform but a Pulumi input.`);
    if (pk && a.required && !reqInputs.has(pk))
      out.push(`\`${k}\` is required in Terraform but optional in Pulumi.`);
    if (pk && !a.required && reqInputs.has(pk))
      out.push(`\`${k}\` is optional in Terraform but required in Pulumi.`);
    const secret = !!(pk && (inputs[pk]?.secret || props[pk]?.secret));
    if (pk && !!a.sensitive !== secret)
      out.push(
        `\`${k}\` is ${a.sensitive ? "sensitive" : "not sensitive"} in Terraform but ${secret ? "secret" : "not secret"} in Pulumi.`,
      );
  }
  for (const pk of Object.keys(inputs).sort())
    if (!matched.has(pk)) out.push(`Pulumi input \`${pk}\` has no Terraform attribute.`);
  for (const r of p.schema.replaceOnChanges ?? []) {
    const tf = String(r).replace(/[A-Z]/g, (m) => "_" + m.toLowerCase());
    const a = res.attributes[tf];
    if (a && !isReplace(a)) out.push(`Pulumi replaces on \`${r}\`; Terraform updates it in place.`);
  }
  return { disagreements: out, naming };
};

const pulumiKeyReverse = (res: TfSchema, pk: string) =>
  Object.keys(res.attributes).some((k) => pulumiKey({ [pk]: true }, k) === pk);

/** Official create/update request schemas vs the Terraform body (covered resources only). */
const compareWithOfficial = (res: TfSchema, b: Binding): string[] => {
  const cov = coverage.get(b.Resource)!;
  if (cov.uncovered.length) return [];
  const doc = docs[cov.api];
  const out: string[] = [];
  const resolve = (s: any): any => {
    for (let i = 0; i < 16 && s?.$ref; i++) s = doc.components.schemas[s.$ref.split("/").pop()];
    return s;
  };
  const opById = (id: string | null) => {
    if (!id) return undefined;
    for (const item of Object.values<any>(doc.paths))
      for (const op of Object.values<any>(item)) if (op?.operationId === id) return op;
    return undefined;
  };
  const check = (slot: "create" | "update", keys: string[]) => {
    const op = opById(opIdForSlot(b, slot));
    const schema = resolve(op?.requestBody?.content?.["application/json"]?.schema);
    if (!schema) return;
    const allProps: Record<string, any> = {};
    const collect = (s: any) => {
      s = resolve(s);
      if (!s) return;
      Object.assign(allProps, s.properties ?? {});
      for (const sub of [...(s.allOf ?? []), ...(s.oneOf ?? []), ...(s.anyOf ?? [])]) collect(sub);
    };
    collect(schema);
    if (!Object.keys(allProps).length) return;
    const missing = keys.filter((k) => !allProps[k]);
    if (missing.length)
      out.push(
        `Terraform sends ${missing.map((k) => `\`${k}\``).join(", ")} on ${slot}, which the official ${slot} schema (${op.operationId}) doesn't declare.`,
      );
    for (const k of keys) {
      const a = res.attributes[k];
      const o = resolve(allProps[k]);
      if (!a?.enum || !o) continue;
      const oe: unknown[] = (o.enum ?? o.items?.enum ?? []).filter((x: unknown) => x !== null);
      if (!oe.length) continue;
      const tfOnly = a.enum.filter((x) => !oe.includes(x));
      const offOnly = oe.filter((x) => !a.enum!.includes(x as never));
      if (tfOnly.length || offOnly.length)
        out.push(
          `\`${k}\` enum differs: Terraform-only ${JSON.stringify(tfOnly)}, official-only ${JSON.stringify(offOnly)}.`,
        );
    }
    if (slot === "create") {
      const req: string[] = schema.required ?? [];
      const tfReq = keys.filter((k) => res.attributes[k]?.required);
      const offOnly = req.filter((k) => !tfReq.includes(k));
      const tfOnly = tfReq.filter((k) => !req.includes(k));
      if (offOnly.length)
        out.push(
          `Official create requires ${offOnly.map((k) => `\`${k}\``).join(", ")}; Terraform doesn't.`,
        );
      if (tfOnly.length)
        out.push(
          `Terraform requires ${tfOnly.map((k) => `\`${k}\``).join(", ")} on create; the official schema doesn't.`,
        );
    }
  };
  check("create", res.bodyKeys.body ?? []);
  if (b.Update) check("update", updatableKeys(res));
  return out;
};

interface CatalogResource {
  [k: string]: unknown;
}

const buildResourceEntry = (res: TfSchema): CatalogResource => {
  const tfName = res.typeName;
  const ns = readmeGroups.get(tfName);
  if (!ns) throw new Error(`${tfName} is in no README group`);
  const primary = bindingByResource.get(shortName(tfName));
  if (!primary) throw new Error(`${tfName} has no binding`);
  const b = primary.binding;
  const api = apiOfHost(b.BaseURL);
  if (namespaceOfApi(api) !== ns && !(ns === "Account" && api === "account"))
    throw new Error(`${tfName}: README namespace ${ns} vs API host ${api}`);
  const name = resourceName(tfName, ns);
  const notes: string[] = [];
  const quirks: string[] = [];

  const ops: Record<string, string | null> = {};
  for (const slot of ["create", "read", "update", "delete", "list"])
    ops[slot] = opIdForSlot(b, slot);

  const inPlace = (b.InPlace ?? []).map((c) => ({
    field: c.Field,
    set: opIdForSlot(b, `set:${c.Field}`),
    unset: c.Unset ? opIdForSlot(b, `unset:${c.Field}`) : null,
    items: c.Items,
    wait: (primary.inPlaceParsed ?? []).find((p) => p.field === c.Field)?.wait ?? null,
  }));

  const createKeys = res.bodyKeys.body ?? [];
  const updKeys = b.Update ? updatableKeys(res) : [];
  const postCreate = res.bodyKeys.postCreateBody ?? [];
  const inPlaceFields = inPlace.map((i) => i.field);
  const replaceFields = Object.entries(res.attributes)
    .filter(([, a]) => isReplace(a))
    .map(([k]) => k)
    .sort();
  const createOnlyNoReplace = createKeys.filter(
    (k) => !updKeys.includes(k) && !replaceFields.includes(k) && !inPlaceFields.includes(k),
  );
  const pathVars = pathVarsOf(b);
  const idVar = b.Read?.KeyField || b.Delete?.KeyField || "id";
  // The object's own address (`id`, a key such as `email`, or a variable filled from the `id`
  // attribute such as an SSH key's `slug`) is identity, not a parent.
  const pathParams = pathVars.filter(
    (v) =>
      v !== "id" &&
      v !== idVar &&
      res.pathVars?.[v]?.[0] !== "id" &&
      !(b.Update?.PathFields ?? []).includes(v),
  );
  if (api === "cloud") pathParams.unshift("availability_zone");

  const dp = res.attributes.deletion_protection;
  const waits = primary.waitsParsed ?? null;

  // Lifecycle
  const lifecycle: Record<string, unknown> = {};
  if (!b.Create && res.methods.includes("Create")) {
    lifecycle.adopt = true;
    quirks.push(
      "adopt-only: the API has no create endpoint; Terraform's create reads the existing object by the configured id (it must exist, e.g. connected through the Better Stack UI/OAuth) and then PATCHes it.",
    );
  }
  if (!b.Delete) {
    lifecycle.noRemoteDelete = true;
    quirks.push(
      "no delete endpoint: Terraform's destroy only forgets the object; nothing is deleted remotely.",
    );
  }
  if (
    b.Create &&
    b.Update &&
    b.Create.Method === b.Update.Method &&
    b.Create.Path === b.Update.Path
  ) {
    lifecycle.replacingCreate = true;
    quirks.push(
      `replacing create: create and update are the same ${b.Create.Method} ${b.Create.Path}; it sets the whole object.`,
    );
  }
  if (b.Read && !b.Read.Path.endsWith("}") && !b.Read.QueryVars) {
    lifecycle.singletonUnderParent = true;
    quirks.push(
      `singleton: lives at its parent's address (${b.Read.Path}); its id is the parent's id.`,
    );
  }
  if (!b.Read) {
    lifecycle.readViaList = true;
    quirks.push("no read endpoint: read = list the parent's collection and find the id.");
  }
  if (!b.Update && !(b.InPlace ?? []).length) {
    lifecycle.noUpdate = true;
    quirks.push("no update endpoint: every change replaces the object.");
  }
  if (b.Read?.QueryVars || b.Delete?.QueryVars) {
    lifecycle.keyedBy = b.Read?.KeyField || b.Delete?.KeyField;
    quirks.push(
      `keyed by \`${lifecycle.keyedBy}\`: read and delete address the object with ?${lifecycle.keyedBy}= (read is the list endpoint filtered by it); update is ${b.Update?.Method} ${b.Update?.Path}.`,
    );
  }
  if (b.GoneField) {
    lifecycle.goneWhen = { field: b.GoneField, values: b.GoneValues };
    quirks.push(
      `gone when \`${b.GoneField}\` is ${(b.GoneValues ?? []).map((v) => `\`${v}\``).join(" or ")}: the API keeps answering for a while after delete; treat as NotFound.`,
    );
  }
  if (b.GoneParent) {
    lifecycle.goneWithParent = { parent: b.GoneParent, pathVar: b.GoneParentVar };
    quirks.push(`gone with its parent ${b.GoneParent} (${b.GoneParentVar}).`);
  }
  if (b.ReservedField) {
    lifecycle.reservedAfterDelete = { field: b.ReservedField, message: b.ReservedMessage };
    quirks.push(
      `\`${b.ReservedField}\` stays reserved after delete until the delete finishes: a create reusing it gets a 422 on that field ("${b.ReservedMessage}"). A replace (delete then create with the same value) must retry the create; Terraform retries for up to 15 min, only for a value it freed itself (reserved.go).`,
    );
  }
  if (b.DeleteRetryCodes?.length) {
    lifecycle.deleteRetryCodes = b.DeleteRetryCodes;
    quirks.push(
      `delete refused with ${b.DeleteRetryCodes.join(", ")} clears by itself; retry (Terraform: up to 5 min).`,
    );
  }
  if (b.ReleaseItems?.length) {
    lifecycle.releaseBeforeDelete = b.ReleaseItems;
    quirks.push(
      `before delete, remove each item of ${b.ReleaseItems.join(", ")} (the API refuses the items' own deletes while the object holds them, even after it is gone).`,
    );
  }
  if (res.clientCalls.includes("Release") && !(b.ReleaseItems ?? []).length) {
    const unsets = (b.InPlace ?? []).filter((c) => !c.Items && c.Unset).map((c) => c.Field);
    if (unsets.length) {
      lifecycle.releaseBeforeDelete = unsets;
      quirks.push(
        `before delete, unset ${unsets.join(", ")} (e.g. detach) -- the API refuses the delete otherwise.`,
      );
    }
  }
  if (b.Delete?.Query) {
    lifecycle.deleteQuery = b.Delete.Query;
    quirks.push(
      `delete sends ${Object.entries(b.Delete.Query)
        .map(([k, v]) => `${k}=${v}`)
        .join("&")}.`,
    );
  }
  if ((res.statusChecks ?? []).includes("==200") && b.Create) {
    lifecycle.createReturnsExisting = true;
    quirks.push(
      "create answers 200 (not 201) with the existing object when it already exists, and changes nothing: treat as a conflict / adopt explicitly.",
    );
  }
  if (postCreate.length)
    quirks.push(
      `update-only fields ${postCreate.map((k) => `\`${k}\``).join(", ")} are applied with a PATCH right after create.`,
    );
  if (createOnlyNoReplace.length)
    quirks.push(
      `${createOnlyNoReplace.map((k) => `\`${k}\``).join(", ")} ${createOnlyNoReplace.length > 1 ? "are" : "is"} sent on create only, with no update and no replace plan modifier in Terraform (check ModifyPlan in ${res.file}).`,
    );
  if (inPlace.length)
    quirks.push(
      `in-place actions: ${inPlace.map((i) => `${i.field} -> ${i.set}${i.unset ? "/" + i.unset : ""}`).join("; ")}.`,
    );
  if (b.Relationships?.length)
    quirks.push(
      `sideloaded relationships: ${b.Relationships.join(", ")} (JSON:API relationships + included).`,
    );
  if (res.readWriteOnly?.length)
    quirks.push(
      `never returned by the API: ${res.readWriteOnly.map((k) => `\`${k}\``).join(", ")} (keep what was sent).`,
    );
  if (dp)
    quirks.push(
      `deletion_protection is client-side only (Terraform state, default ${dp.default}); it is never sent to the API.`,
    );
  if (api !== "cloud" && b.Selector && !res.usesTeam)
    quirks.push("team: no per-resource team_id; uses the provider's team selector.");

  // References
  const refs: { field: string; target: string | null; via: "path" | "body" }[] = [];
  for (const v of pathParams.filter((p) => p !== "availability_zone")) {
    const attr = res.pathVars?.[v]?.[0] ?? v;
    const t = targetOfPathVar(b, v) ?? referenceTarget(attr);
    refs.push({ field: attr, target: t ? typeIdOf(t) : null, via: "path" });
  }
  {
    // The object's own address names its parent: a singleton (/on-call-schedules/{id}/rotation) or an
    // adopted view of another object (source_aws_account reads /sources/{id} with source_id).
    const idAttr = res.pathVars?.id?.[0];
    const own = b.Read ?? b.Update;
    if (own && (lifecycle.singletonUnderParent || (idAttr && idAttr !== "id"))) {
      const owner = ownerOfPath(api, own.Path);
      if (owner && owner !== b.Resource)
        refs.push({ field: idAttr ?? "id", target: typeIdOf(owner), via: "path" });
    }
  }
  for (const k of uniqSorted([...createKeys, ...updKeys])) {
    if (k === "id" || !/_ids?$/.test(k)) continue;
    const t = referenceTarget(k);
    refs.push({ field: k, target: t ? typeIdOf(t) : null, via: "body" });
  }

  const pulumiCmp = compareWithPulumi(res);
  const disagreements = [...pulumiCmp.disagreements, ...compareWithOfficial(res, b)];
  if (pathParams.includes("availability_zone"))
    notes.push(
      "availability_zone is the Cloud host's server variable (provider-level in Terraform), not an attribute.",
    );

  const tfDoc = `docs/resources/${shortName(tfName)}.md`;
  const costlyBasis =
    api !== "cloud"
      ? null
      : res.attributes.term
        ? "has a billing `term` (monthly/annual)"
        : (COSTLY_BY_JUDGEMENT[shortName(tfName)] ?? null);

  return {
    tfName,
    namespace: ns,
    name,
    mechanicalName: mechanicalName(tfName, ns),
    typeId: `BetterStack.${ns}.${name}`,
    api,
    spec: specPathOf(b),
    coverage: coverage.get(b.Resource)!.uncovered.length ? "manual" : "official",
    binding: b.Resource,
    operations: ops,
    inPlaceOperations: inPlace,
    pathParams,
    idKey: b.IDKey,
    idPath: (b.Read ?? b.List ?? b.Create)?.Envelope?.IDPath ?? b.Envelope.IDPath,
    identity: lifecycle.keyedBy
      ? { keyField: lifecycle.keyedBy, queryVars: b.Read?.QueryVars ?? b.Delete?.QueryVars ?? null }
      : null,
    teamSelector:
      b.Selector && !(b.Create ?? b.Read)?.NoSelector
        ? { in: b.Selector.In, name: b.Selector.Name, perResourceTeamId: res.usesTeam }
        : null,
    teamToken: b.TeamToken || null,
    createFields: createKeys,
    updateFields: updKeys,
    createOnlyFields: replaceFields,
    updateOnlyFields: uniqSorted([
      ...postCreate,
      ...updKeys.filter((k) => !createKeys.includes(k)),
    ]),
    inPlaceFields,
    createOnlyNoReplaceFields: createOnlyNoReplace,
    requiredFields: Object.entries(res.attributes)
      .filter(([, a]) => a.required)
      .map(([k]) => k)
      .sort(),
    sensitiveFields: flatten(res.attributes, (a) => !!a.sensitive),
    writeOnlyFields: res.readWriteOnly ?? [],
    computedFields: Object.entries(res.attributes)
      .filter(([, a]) => isComputedOnly(a))
      .map(([k]) => k)
      .sort(),
    nullableOnUpdateFields: res.bodyKeys.updateBody ?? [],
    keptOnRemovalFields: res.keptOnRemoval ?? [],
    deletionProtection: dp
      ? { field: "deletion_protection", terraformDefault: dp.default ?? null, sentToApi: false }
      : null,
    waits,
    lifecycle,
    parents: refs.filter((r) => r.via === "path"),
    references: refs.filter((r) => r.via === "body"),
    configValidators: res.configValidators ?? [],
    docsUrl: null,
    terraformDocs: fs.existsSync(path.join(tfDir, tfDoc)) ? tfDoc : null,
    costly: costlyBasis !== null,
    costlyBasis,
    status: "missing",
    description: (res.markdownDescription ?? res.description).trim(),
    quirks,
    notes: [...notes, ...disagreements.map((d) => `disagreement: ${d}`)].join(" "),
    disagreements,
    pulumiNaming: pulumiCmp.naming,
    pulumiType: pulumiResource(res.typeName)?.token ?? null,
  };
};

/** Cloud resources that bill without a `term` attribute: capacity the description says is billed or provisions billed servers. */
const COSTLY_BY_JUDGEMENT: Record<string, string> = {
  volume: "judgement: provisions block storage (no billing field in the sources)",
  kubernetes_cluster:
    "judgement: provisions a managed control plane (no billing field in the sources)",
  kubernetes_node_pool: "judgement: provisions servers (no billing field in the sources)",
  server_pool:
    'judgement: keeps warm servers that are "booted and billed" (server status `pooled`)',
};

/** A resource's type id; a data-source-only target is `data:betterstack_<name>`. */
const typeIdOf = (short: string): string =>
  short.startsWith("data:")
    ? `data:betterstack_${short.slice(5)}`
    : (typeIdByTf.get(`betterstack_${short}`) ?? `betterstack_${short}`);

// Assign names first (references need them).
for (const res of dump.resources) {
  const ns = readmeGroups.get(res.typeName);
  if (!ns) throw new Error(`${res.typeName} is in no README group`);
  typeIdByTf.set(res.typeName, `BetterStack.${ns}.${resourceName(res.typeName, ns)}`);
}

const resources = dump.resources
  .map(buildResourceEntry)
  .sort((a, b) => String(a.typeId).localeCompare(String(b.typeId)));

const dataSources = dump.dataSources
  .map((ds) => {
    const short = shortName(ds.typeName);
    const db = bindingByResource.get(short);
    if (!db) throw new Error(`${ds.typeName} has no binding`);
    const b = db.binding;
    const api = apiOfHost(b.BaseURL);
    const ns = namespaceOfApi(api);
    const name = resourceName(ds.typeName, ns);
    const res = resourceByShort.get(short);
    const fn = pulumiFunction(ds.typeName);
    const notes: string[] = [];
    if (!fn) notes.push("Pulumi schema has no matching function.");
    if (b.MapList)
      notes.push(`map projection: ${JSON.stringify(b.MapList)} (QueryID ${b.QueryID}).`);
    if (b.DataSourceReads?.length)
      notes.push(
        `also reads ${b.DataSourceReads.map((r) => `${r.Endpoint.Method} ${r.Endpoint.Path} -> ${r.Fields.join(",")}`).join("; ")}.`,
      );
    return {
      tfName: ds.typeName,
      namespace: ns,
      name,
      mechanicalName: mechanicalName(ds.typeName, ns),
      resourceTypeId: res ? typeIdByTf.get(res.typeName) : null,
      api,
      spec: specPathOf(b),
      coverage: coverage.get(b.Resource)!.uncovered.length ? "manual" : "official",
      binding: b.Resource,
      operations: { read: opIdForSlot(b, "read"), list: opIdForSlot(b, "list") },
      extraReads: (b.DataSourceReads ?? []).map((_, i) => opIdForSlot(b, `dsread:${i}`)),
      pathParams: [
        ...(api === "cloud" ? ["availability_zone"] : []),
        ...pathVarsOf(b).filter((v) => v !== "id"),
      ],
      idKey: b.IDKey,
      idPath: b.Envelope.IDPath,
      lookupArguments: Object.entries(ds.attributes)
        .filter(([, a]) => a.required || a.optional)
        .map(([k]) => k)
        .sort(),
      description: (ds.markdownDescription ?? ds.description).trim(),
      notes: notes.join(" "),
    };
  })
  .sort((a, b) => a.tfName.localeCompare(b.tfName));

// Name collisions inside a namespace (resources; data sources may share their resource's name).
const collisions: string[] = [];
{
  const seen = new Map<string, string>();
  for (const r of resources) {
    const id = String(r.typeId);
    if (seen.has(id)) collisions.push(`${id}: ${seen.get(id)} vs ${r.tfName}`);
    seen.set(id, String(r.tfName));
  }
}
if (collisions.length) throw new Error(`typeId collisions: ${collisions.join("; ")}`);

for (const [resource, fields] of Object.entries(STRING_MAPS))
  for (const f of fields) {
    const a = resourceByShort.get(resource)?.attributes[f];
    if (!a || a.tfType !== "dynamic")
      throw new Error(`STRING_MAPS ${resource}.${f} is not a dynamic attribute`);
  }

const uncoveredBindings = [...coverage]
  .filter(([, c]) => c.uncovered.length)
  .map(([res, c]) => ({
    binding: res,
    api: c.api,
    endpoints: c.uncovered.map((u) => `${u.slot}: ${u.endpoint}`),
  }));

// ---------------------------------------------------------------------------
// Hetzner-parity core (AGENTS.md "Target: parity with @alchemy.run/hetzner")
// ---------------------------------------------------------------------------

/** The Cloud resources that match @alchemy.run/hetzner's core, in the coordinator's order. */
const CLOUD_CORE = [
  "ssh_key",
  "network",
  "firewall",
  "firewall_rule",
  "placement_group",
  "server",
  "server_private_ip",
  "volume",
  "reserved_ip",
  "certificate",
  "load_balancer",
  "load_balancer_service",
  "load_balancer_target",
  "webhook",
] as const;

const opPath = (id: string | null): string => {
  if (!id) return "(none)";
  for (const [p, item] of Object.entries<any>(manualDocs.get("cloud")!.doc.paths))
    for (const [m, op] of Object.entries<any>(item))
      if (op.operationId === id) return `${m.toUpperCase()} ${p}`;
  throw new Error(`no cloud operation ${id}`);
};

const describePredicate = (p: any): string => {
  if (!p) return "(none)";
  if (p.all) return p.all.map(describePredicate).join(" AND ");
  if (p.any) return `(${p.any.map(describePredicate).join(" OR ")})`;
  if (p.not) return `NOT ${describePredicate(p.not)}`;
  const field = (p.path ?? []).join(".");
  if (p.in) return `${field} in [${p.in.join(", ")}]`;
  if (p.expected) {
    const e = p.expected;
    const v =
      e.source === "literal"
        ? JSON.stringify(e.value)
        : e.source === "before"
          ? `its value before the change`
          : `the ${e.source} body's ${(e.path ?? []).join(".")}`;
    return `${field} == ${v}`;
  }
  return JSON.stringify(p);
};

const describeWait = (w: any, read: string) =>
  `polls ${read} (${opPath(read)}) with the id from the response, at once and then 1, 2, 3, 5, 5, ... s apart for at most 1 h; done when ${describePredicate(w.success)}; then failed when ${(w.failure ?? []).map(describePredicate).join(" OR ") || "(never)"}${w.messages?.length ? `; the failure message comes from ${w.messages.join(", ")}` : ""}${w.disappearance ? "; a 404 or a gone status also ends it" : ""}`;

const serverNotes = (r: any, b: Binding): string[] => {
  const out: string[] = [];
  const read = r.operations.read as string;
  const attrs = resourceByShort.get("server")!.attributes;
  const defaults = (r.createFields as string[])
    .filter((k) => attrs[k]?.hasDefault)
    .map((k) => `${k}=${JSON.stringify(attrs[k]!.default)}`);
  out.push(
    `Create: ${r.operations.create} (${opPath(r.operations.create)}), flat JSON body, no team_id query (the team is the body's team_id). Body fields: ${(r.createFields as string[]).join(", ")}. Required: ${(r.requiredFields as string[]).filter((k: string) => (r.createFields as string[]).includes(k)).join(", ")}. Terraform defaults it sends when unset: ${defaults.join(", ")}. Replace on change (create-only): ${(r.createOnlyFields as string[]).join(", ")}. Never returned by reads (keep what was sent): ${(r.writeOnlyFields as string[]).join(", ")}.`,
  );
  out.push(
    `Update: ${r.operations.update} (${opPath(r.operations.update)}) carries only ${(r.updateFields as string[]).join(", ")}.`,
  );
  for (const c of b.InPlace ?? []) {
    const setId = opIdForSlot(b, `set:${c.Field}`);
    const unsetId = c.Unset ? opIdForSlot(b, `unset:${c.Field}`) : null;
    if (!c.Items) {
      const wait = (bindingByResource.get("server")!.inPlaceParsed ?? []).find(
        (p) => p.field === c.Field,
      )?.wait;
      out.push(
        `${c.Field}: ${setId} (${opPath(setId)}) with body {"${c.Param}": <new value>}${wait ? `; then waits: ${describeWait(wait, read)}` : ""}.`,
      );
      continue;
    }
    const bodyKey = c.SelfParam || c.Param;
    const body = c.SelfList
      ? `{"${bodyKey}": [<server id>]}`
      : c.SelfParam
        ? `{"${bodyKey}": <server id>}`
        : `{"${bodyKey}": <item>}`;
    const itemVar = c.ItemVar ? `{${c.ItemVar}} = the item` : "";
    out.push(
      `${c.Field} (a set): add each new item with ${setId} (${opPath(setId)}, ${itemVar}, body ${body}) and remove each dropped one with ${unsetId} (${opPath(unsetId)}${c.SelfVar ? `, {${c.SelfVar}} = the server id` : ""}${unsetId && opPath(unsetId).startsWith("POST") ? `, body ${body}` : ""}). Adds go before removes; when an add is refused with a 409 whose code ends in _limit_reached and items are due for removal, the provider removes them first, retries the add, and adds them back if it still fails. A 404 on a remove counts as removed; a 409 on an add counts as done when a re-read lists the item. Afterwards the provider re-reads ${read} until the list shows the change (at most 5 min)${(r.writeOnlyFields as string[]).includes(c.Field) ? "; this field is never returned, so there is nothing to read back" : ""}.`,
    );
  }
  const w = r.waits?.create;
  if (w)
    out.push(
      `Create wait: ${describeWait(w, read)}. Until then the server exists; an unfinished create still yields the object (Terraform taints it).`,
    );
  out.push(
    `Gone: ${read} answering 404, or a server whose ${b.GoneField} is ${(b.GoneValues ?? []).join(" or ")} (the API keeps answering for a while after delete) -- treat both as NotFound.`,
  );
  const sshUnset = opIdForSlot(b, "unset:ssh_keys");
  out.push(
    `Delete: ${r.operations.delete} (${opPath(r.operations.delete)}), no wait policy. Precondition (binding ReleaseItems = ${(b.ReleaseItems ?? []).join(", ")}): first detach every SSH key the server holds with ${sshUnset} (${opPath(sshUnset)}, body {"server_ids": [<server id>]}) -- the API refuses an SSH key's own delete while a server holds it, even after the server is gone. A detach the API refuses is skipped; the provider waits up to 1 min for the server to stop listing the keys; if the delete is then refused it attaches them back. No other attachment is released first.`,
  );
  out.push(
    `After delete: reserved_ip_ids stay reserved until the delete finishes -- a create that names one of them gets a 422 on reserved_ip_ids ("${b.ReservedMessage}"); Terraform retries such a create for up to 15 min only when it freed the value itself. Meanwhile the reserved IP's own delete_reserved_ip is refused with reservation_in_use (retryable, see x-error-codes). Terraform's deletion_protection (default true) is state-only and never sent.`,
  );
  return out;
};

/** References that are not creation dependencies (they would make a cycle), with the reason. */
const CORE_IGNORED_EDGES: Record<string, string> = {
  "ssh_key.server_ids":
    "optional; a server names its keys at create (ssh_keys is required there), and later attaches go through attach_ssh_key",
};

function cloudCore() {
  const byShort = new Map(resources.map((r) => [shortName(String(r.tfName)), r]));
  const core = new Set<string>(CLOUD_CORE);
  const deps = new Map<string, string[]>();
  for (const short of CLOUD_CORE) {
    const r = byShort.get(short);
    if (!r || r.namespace !== "Cloud")
      throw new Error(`cloudCore: ${short} is not a Cloud resource`);
    const targets = [...(r.parents as any[]), ...(r.references as any[])]
      .filter((x) => !CORE_IGNORED_EDGES[`${short}.${x.field}`])
      .map((x) => x.target as string | null)
      .filter((t): t is string => !!t)
      .map((t) => [...byShort].find(([, e]) => e.typeId === t)?.[0])
      .filter((t): t is string => !!t && core.has(t) && t !== short);
    deps.set(short, uniqSorted(targets));
  }
  // ssh_keys holds SSH key slugs: not an *_id field, so it is added from the server's in-place binding.
  deps.set("server", uniqSorted([...deps.get("server")!, "ssh_key"]));
  // Stable topological order: the coordinator's order, moving an entry after what it references.
  const ordered: string[] = [];
  const visit = (n: string, stack: string[]) => {
    if (ordered.includes(n)) return;
    if (stack.includes(n)) throw new Error(`cloudCore cycle ${[...stack, n].join(" -> ")}`);
    for (const d of deps.get(n)!) visit(d, [...stack, n]);
    ordered.push(n);
  };
  for (const n of CLOUD_CORE) visit(n, []);
  return ordered.map((short) => {
    const r = byShort.get(short)!;
    const entry: Record<string, unknown> = {
      tfName: r.tfName,
      typeId: r.typeId,
      dependsOn: deps.get(short)!.map((d) => byShort.get(d)!.typeId),
      operations: r.operations,
      inPlaceOperations: (r.inPlaceOperations as any[]).map((i) => ({
        field: i.field,
        set: i.set,
        unset: i.unset,
      })),
    };
    const ignored = Object.entries(CORE_IGNORED_EDGES)
      .filter(([k]) => k.startsWith(`${short}.`))
      .map(([k, why]) => ({ field: k.slice(short.length + 1), reason: why }));
    if (ignored.length) entry.ignoredReferences = ignored;
    if (short === "server") entry.notes = serverNotes(r, bindingByResource.get("server")!.binding);
    return entry;
  });
}

// ---------------------------------------------------------------------------
// Docs links, extra operations, and resources the Terraform provider doesn't have
// ---------------------------------------------------------------------------

const officialIndexPath = path.join(root, "spec/manual/source/docs/official-index.json");
const officialDocsUrl = new Map<string, string>();
for (const p of fs.existsSync(officialIndexPath) ? readJson(officialIndexPath).pages : [])
  officialDocsUrl.set(opKey(p.baseUrl, p.method, p.path), p.url);

/** Every operation of a document, with its method and path. */
const opsOfDoc = (doc: any) => {
  const out: { id: string; method: string; path: string; op: any }[] = [];
  for (const [p, item] of Object.entries<any>(doc.paths))
    for (const m of ["get", "post", "put", "patch", "delete"])
      if (item[m])
        out.push({ id: item[m].operationId, method: m.toUpperCase(), path: p, op: item[m] });
  return out;
};
const docOfApi = (api: ApiName): any => (manualDocs.get(api)?.doc ?? docs[api]) as any;

/** The Better Stack reference page of an operation: the manual op's externalDocs, or the official index. */
const docsUrlOfOp = (api: ApiName, id: string | null | undefined): string | null => {
  if (!id) return null;
  const doc = docOfApi(api);
  const hit = opsOfDoc(doc).find((o) => o.id === id);
  if (!hit) return null;
  if (hit.op.externalDocs?.url) return hit.op.externalDocs.url;
  for (const s of doc.servers ?? []) {
    const u = officialDocsUrl.get(opKey(s.url, hit.method, hit.path));
    if (u) return u;
  }
  return null;
};
const docsUrlOfRow = (api: ApiName, ops: Record<string, string | null>) => {
  for (const slot of ["read", "create", "list", "update", "delete"]) {
    const u = docsUrlOfOp(api, ops[slot]);
    if (u) return u;
  }
  return null;
};

/**
 * Resources the docs or official documents describe that the Terraform provider has no resource for
 * (coordinator's decision for StatusPageSection/StatusPageResource; the snapshot families have a
 * documented create + delete). Names are explicit, brand casing included.
 */
const EXTRA_RESOURCES: {
  namespace: Namespace;
  name: string;
  api: ApiName;
  tag: string;
  source: string;
}[] = [
  {
    namespace: "Cloud",
    name: "ClickHouseSnapshot",
    api: "cloud",
    tag: "clickhouse_snapshot",
    source: "docs",
  },
  {
    namespace: "Cloud",
    name: "MySQLSnapshot",
    api: "cloud",
    tag: "mysql_snapshot",
    source: "docs",
  },
  {
    namespace: "Cloud",
    name: "PostgresSnapshot",
    api: "cloud",
    tag: "postgres_snapshot",
    source: "docs",
  },
  { namespace: "Cloud", name: "Snapshot", api: "cloud", tag: "snapshot", source: "docs" },
  {
    namespace: "Cloud",
    name: "ValkeySnapshot",
    api: "cloud",
    tag: "valkey_snapshot",
    source: "docs",
  },
  {
    namespace: "Cloud",
    name: "VolumeSnapshot",
    api: "cloud",
    tag: "volume_snapshot",
    source: "docs",
  },
  {
    namespace: "Incidents",
    name: "StatusPageResource",
    api: "incidents",
    tag: "status_page_resource",
    source: "official",
  },
  {
    namespace: "Incidents",
    name: "StatusPageSection",
    api: "incidents",
    tag: "status_page_section",
    source: "official",
  },
  {
    namespace: "Incidents",
    name: "StatusPageSubscriber",
    api: "incidents",
    tag: "status_page_subscriber",
    source: "official",
  },
];

const schemaProps = (doc: any, s: any): { props: Record<string, any>; required: string[] } => {
  for (let i = 0; i < 16 && s?.$ref; i++)
    s = doc.components.schemas[String(s.$ref).split("/").pop()!];
  const props: Record<string, any> = { ...s?.properties };
  const required: string[] = [...(s?.required ?? [])];
  for (const sub of s?.allOf ?? []) {
    const r = schemaProps(doc, sub);
    Object.assign(props, r.props);
    required.push(...r.required);
  }
  return { props, required };
};

const extraRow = (x: (typeof EXTRA_RESOURCES)[number]) => {
  const doc = docOfApi(x.api);
  const ops = opsOfDoc(doc).filter((o) => o.op.tags?.[0] === x.tag);
  if (!ops.length)
    throw new Error(`EXTRA_RESOURCES ${x.name}: no operations tagged ${x.tag} in ${x.api}`);
  const byId = (id: string) => ops.find((o) => o.id === id);
  const crud: Record<string, string | null> = {
    create: byId(`create_${x.tag}`)?.id ?? null,
    read: byId(`get_${x.tag}`)?.id ?? null,
    update: byId(`update_${x.tag}`)?.id ?? null,
    delete: byId(`delete_${x.tag}`)?.id ?? null,
    list: byId(`list_${x.tag}`)?.id ?? null,
  };
  if (!crud.create || !crud.delete) throw new Error(`EXTRA_RESOURCES ${x.name}: no create/delete`);
  const used = new Set(Object.values(crud));
  const create = byId(crud.create)!;
  const body = schemaProps(doc, create.op.requestBody?.content?.["application/json"]?.schema);
  const upd = crud.update
    ? schemaProps(doc, byId(crud.update)!.op.requestBody?.content?.["application/json"]?.schema)
    : undefined;
  const createFields = Object.keys(body.props).sort();
  const updateFields = upd ? Object.keys(upd.props).sort() : [];
  const pathParams = [
    ...(x.api === "cloud" ? ["availability_zone"] : []),
    ...[...create.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!).filter((v) => v !== "id"),
  ];
  const parents = pathParams
    .filter((v) => v !== "availability_zone")
    .map((v) => {
      const owner =
        x.api === "cloud" || x.api === "account" ? ownerOfPath(x.api, create.path) : undefined;
      const t = owner ?? referenceTarget(v);
      return { field: v, target: t ? typeIdOf(t) : null, via: "path" as const };
    });
  const references = createFields
    .filter((k) => /_ids?$/.test(k) && !pathParams.includes(k))
    .map((k) => {
      const t = referenceTarget(k);
      return { field: k, target: t ? typeIdOf(t) : null, via: "body" as const };
    });
  const sensitive = uniqSorted(
    [...Object.entries(body.props), ...Object.entries(upd?.props ?? {})]
      .filter(([, s]) => s?.["x-sensitive"])
      .map(([k]) => k),
  );
  const quirks = [
    `No Terraform resource: create-only, replace, wait and gone semantics are not described by any source; derived from the ${x.source === "docs" ? "Cloud API reference" : "official OpenAPI document"} only.`,
  ];
  if (!crud.update) quirks.push("no update operation: every change replaces the object.");
  const createStatus = Object.keys(create.op.responses ?? {}).find((c) => c.startsWith("2"));
  if (createStatus === "202")
    quirks.push(
      "create answers 202: the work continues after the response (no documented wait policy).",
    );
  return {
    tfName: null,
    namespace: x.namespace,
    name: x.name,
    mechanicalName: pascal(x.tag),
    typeId: `BetterStack.${x.namespace}.${x.name}`,
    api: x.api,
    spec: manualDocs.has(x.api) ? manualSpecPath(x.api) : officialSpecPath(x.api),
    coverage: x.source,
    binding: null,
    tag: x.tag,
    operations: crud,
    inPlaceOperations: [],
    extraOperations: ops
      .filter((o) => !used.has(o.id))
      .map((o) => ({
        operationId: o.id,
        method: o.method,
        path: o.path,
        docsUrl: docsUrlOfOp(x.api, o.id),
      }))
      .sort((a, b) => a.operationId.localeCompare(b.operationId)),
    pathParams,
    idKey: "id",
    idPath: ["id"],
    identity: null,
    teamSelector: null,
    teamToken: x.api === "cloud" ? "Cloud" : null,
    createFields,
    updateFields,
    createOnlyFields: upd ? createFields.filter((k) => !updateFields.includes(k)) : createFields,
    updateOnlyFields: updateFields.filter((k) => !createFields.includes(k)),
    inPlaceFields: [],
    createOnlyNoReplaceFields: [],
    requiredFields: uniqSorted(body.required),
    sensitiveFields: sensitive,
    writeOnlyFields: [],
    computedFields: [],
    nullableOnUpdateFields: [],
    keptOnRemovalFields: [],
    deletionProtection: null,
    waits: null,
    lifecycle: crud.update ? {} : { noUpdate: true },
    parents,
    references,
    configValidators: [],
    docsUrl: docsUrlOfRow(x.api, crud),
    terraformDocs: null,
    costly: false,
    costlyBasis: null,
    status: "missing",
    description: (create.op.summary ?? "").trim(),
    quirks,
    notes: `source: ${x.source}${x.source === "docs" ? "" : " (spec/openapi)"}; createOnlyFields = create fields the update body lacks (no replace rules are documented).`,
    disagreements: [],
    pulumiNaming: [],
    pulumiType: null,
  };
};

for (const r of resources as any[]) {
  r.docsUrl = docsUrlOfRow(r.api, r.operations);
  r.extraOperations = docsAdded
    .filter((x) => x.api === r.api && x.tag === r.binding)
    .map((x) => ({
      operationId: x.operationId,
      method: x.method,
      path: x.path,
      docsUrl: x.docsUrl,
    }))
    .sort((a, b) => a.operationId.localeCompare(b.operationId));
}
for (const d of dataSources as any[]) d.docsUrl = docsUrlOfRow(d.api, d.operations);
const terraformRowCount = resources.length;
const extraRows = EXTRA_RESOURCES.map(extraRow);
(resources as any[]).push(...extraRows);
// Status from the tree (lib.ts deriveStatus); check.ts fails when a row disagrees.
for (const r of resources as any[]) r.status = deriveStatus(r.namespace, r.name);
resources.sort((a, b) => String(a.typeId).localeCompare(String(b.typeId)));

const catalog = {
  $comment:
    "Generated by scripts/spec/generate.ts from the Terraform provider dump, the official OpenAPI documents, the Terraform README and the Pulumi schema. Do not edit by hand: change the generator. Implementers update `status` through the generator's STATUS overrides, not here.",
  source: dump.source,
  rules: {
    naming:
      "Terraform name minus `betterstack_` and the product prefix (`incidents_` in Incidents, `errors_` in Errors), PascalCased per `_` segment: betterstack_incidents_amazon_sns_integration -> Incidents.AmazonSnsIntegration. Brand names keep their casing through the generator's explicit BRAND_NAMES table (ClickHouse, MySQL, CloudWatch, PagerDuty, NewRelic, GitHub); `mechanicalName` keeps the plain rule's result. Other acronyms are not special-cased (Otlp, ReservedIp). No collisions occur inside a namespace.",
    namespace:
      "From the Terraform README grouping (Teams and account -> Account); checked against each binding's API host.",
    createOnlyFields:
      "Attributes with a Terraform replace plan modifier (RequiresReplace, RequiresReplaceIf[Configured], or the case-insensitive key replace). Changing one means replace.",
    updateOnlyFields:
      "postCreateBody keys (sent with a PATCH right after create) plus update-body keys absent from the create body.",
    inPlaceFields: "Changed through dedicated action endpoints, not the PATCH (inPlaceOperations).",
    createOnlyNoReplaceFields:
      "Sent on create, not on update, without a replace modifier and not in-place: Terraform's ModifyPlan decides; check the resource file.",
    computedFields: "Computed-only attributes (never inputs).",
    sensitiveFields: "Terraform Sensitive attributes (dotted paths, [] for list items).",
    writeOnlyFields:
      "Inputs the API never returns (Terraform merges them with apiValueShape{WriteOnly}).",
    deletionProtection: "Terraform-only safety flag kept in state; never sent to Better Stack.",
    docsUrl:
      "The Better Stack API reference page of the resource's read (else create, list, update, delete) operation: from the Cloud/Account pages mirrored in spec/manual/source/docs, or the official APIs' pages indexed in spec/manual/source/docs/official-index.json (each fetched with HTTP 200 and matched by its own method + host + path). null when no page documents those operations.",
    extraOperations:
      "Cloud/Account: documented operations beyond CRUD and Terraform's in-place actions (credentials, rotate/reset, power actions, restore, metrics, ...), from the Cloud API reference. Rows without a Terraform resource: every operation of their tag beyond CRUD.",
    tfName:
      "null for rows with no Terraform resource (`coverage` docs or official): their semantics come from the docs/official document only.",
    costly:
      "Cloud resources that bill: a billing `term` attribute, or a judgement recorded in costlyBasis.",
  },
  counts: {
    resources: resources.length,
    terraformResources: terraformRowCount,
    extraResources: extraRows.length,
    dataSources: dataSources.length,
    perNamespace: Object.fromEntries(
      NAMESPACES.map((n) => [n, resources.filter((r) => r.namespace === n).length]),
    ),
    terraformPerNamespace: Object.fromEntries(
      NAMESPACES.map((n) => [n, resources.filter((r) => r.namespace === n && r.tfName).length]),
    ),
    readme: readmeCounts,
  },
  uncoveredBindings,
  cloudCore: cloudCore(),
  resources,
  dataSources,
};

// ---------------------------------------------------------------------------
// Operations: every SDK operation, classified (scripts/spec/operations.ts)
// ---------------------------------------------------------------------------

const operationDocs = new Map<string, any>();
for (const dir of ["spec/openapi", "spec/manual"])
  for (const file of fs.readdirSync(path.join(root, dir)).sort())
    if (file.endsWith(".json"))
      operationDocs.set(`${dir}/${file}`, readJson(path.join(root, dir, file)));
// Finalized once: the outputs below write the same documents.
const finalizedManual = new Map([...manualDocs].map(([api, mdoc]) => [api, finalizeDoc(mdoc)]));
for (const [api, fdoc] of finalizedManual) operationDocs.set(manualSpecPath(api), fdoc);
const allOperations = [...operationDocs].flatMap(([spec, d]) =>
  Object.entries<any>(d.paths ?? {}).flatMap(([p, item]) =>
    HTTP_METHODS.filter((m) => item[m]?.operationId).map((m) => ({
      spec,
      operationId: item[m].operationId as string,
      method: m.toUpperCase(),
      path: p,
    })),
  ),
);
const srcFiles = (dir: string): string[] =>
  fs
    .readdirSync(path.join(root, dir), { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory()
        ? srcFiles(`${dir}/${e.name}`)
        : e.name.endsWith(".ts")
          ? [`${dir}/${e.name}`]
          : [],
    );
const sourceTexts = srcFiles("src")
  .filter((f) => !f.startsWith("src/sdk/services/"))
  .sort()
  .map((f) => [f, fs.readFileSync(path.join(root, f), "utf8")] as const);
(catalog as any).operations = classifyOperations(allOperations, catalog, sourceTexts).sort(
  (a, b) => a.spec.localeCompare(b.spec) || a.operationId.localeCompare(b.operationId),
);
(catalog.rules as any).operations =
  "Every SDK operation, classified (scripts/spec/operations.ts): lifecycle / reference (catalog rows), binding (called at runtime from src/), action-not-modelled / out-of-scope (with the reason). check.ts fails on an unclassified one.";

// ---------------------------------------------------------------------------
// CATALOG.md
// ---------------------------------------------------------------------------

const md = (): string => {
  const lines: string[] = [];
  lines.push("# Resource catalog");
  lines.push("");
  lines.push(
    "Generated by `bun scripts/spec/generate.ts` from `spec/catalog.json` (do not edit). Each row's status is derived from the tree (`scripts/spec/lib.ts` `deriveStatus`): `missing` (no file), `implemented` (no test), `tested-offline`, `tested-live` (free live gate in its test), `blocked: plan` / `blocked: cost` (live cases behind a plan or spend flag), `blocked: notifies` (offline-only Account rows).",
  );
  lines.push("");
  lines.push(
    `Resources: ${resources.length} (${NAMESPACES.map((n) => `${n} ${catalog.counts.perNamespace[n]}`).join(", ")}). Data sources: ${dataSources.length}.`,
  );
  lines.push("");
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
  lines.push("## Status");
  lines.push("");
  lines.push(`| Namespace | ${CATALOG_STATUSES.join(" | ")} | total |`);
  lines.push(`| --- | ${CATALOG_STATUSES.map(() => "---").join(" | ")} | --- |`);
  for (const ns of [...NAMESPACES, "All"]) {
    const rows = resources.filter((r) => ns === "All" || r.namespace === ns);
    lines.push(
      `| ${ns} | ${CATALOG_STATUSES.map((st) => rows.filter((r) => r.status === st).length).join(" | ")} | ${rows.length} |`,
    );
  }
  lines.push("");
  for (const ns of NAMESPACES) {
    lines.push(`## ${ns}`);
    lines.push("");
    lines.push("| Resource | Type id | Status | API | Ops | Notable |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const r of resources.filter((x) => x.namespace === ns)) {
      const ops = r.operations as Record<string, string | null>;
      const letters = (["create", "read", "update", "delete", "list"] as const)
        .map((s) => (ops[s] ? s[0]!.toUpperCase() : "-"))
        .join("");
      const lc = r.lifecycle as Record<string, unknown>;
      const notable: string[] = [];
      if (r.waits) notable.push(`waits(${Object.keys(r.waits as object).join(",")})`);
      if ((r.inPlaceOperations as unknown[]).length)
        notable.push(`in-place(${(r.inPlaceOperations as any[]).map((i) => i.field).join(",")})`);
      for (const k of Object.keys(lc)) notable.push(k);
      if (r.deletionProtection) notable.push("deletion_protection");
      if ((r.writeOnlyFields as string[]).length)
        notable.push(`write-only(${(r.writeOnlyFields as string[]).join(",")})`);
      if ((r.parents as unknown[]).length)
        notable.push(`parent(${(r.parents as any[]).map((p) => p.field).join(",")})`);
      if (r.costly) notable.push("costly");
      if (((r as any).extraOperations ?? []).length)
        notable.push(
          `extra(${(r as any).extraOperations.map((x: any) => x.operationId).join(",")})`,
        );
      if ((r.disagreements as string[]).length)
        notable.push(`${(r.disagreements as string[]).length} disagreement(s)`);
      lines.push(
        `| ${r.tfName ? `\`${r.tfName}\`` : `(no Terraform resource; ${r.coverage})`} | \`${r.typeId}\` | ${r.status} | ${r.api}${r.coverage === "manual" ? " (manual)" : ""} | ${letters} | ${esc(notable.join(", "))} |`,
      );
    }
    lines.push("");
  }
  lines.push("Ops: C=create R=read U=update D=delete L=list, `-` = the API has none.");
  lines.push("");
  lines.push("## Data sources");
  lines.push("");
  lines.push("| Data source | Name | API | Read | List |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const d of dataSources)
    lines.push(
      `| \`${d.tfName}\` | \`${d.namespace}.${d.name}\` | ${d.api}${d.coverage === "manual" ? " (manual)" : ""} | ${d.operations.read ? `\`${d.operations.read}\`` : "-"} | ${d.operations.list ? `\`${d.operations.list}\`` : "-"} |`,
    );
  lines.push("");
  lines.push("## Bindings without an official OpenAPI description");
  lines.push("");
  for (const u of uncoveredBindings) lines.push(`- \`${u.binding}\` (${u.api})`);
  lines.push("");
  return lines.join("\n");
};

// ---------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------

const outputs: [string, string][] = [];
for (const [api, fdoc] of finalizedManual)
  outputs.push([manualSpecPath(api), JSON.stringify(fdoc, null, 2) + "\n"]);
outputs.push(["spec/catalog.json", JSON.stringify(catalog, null, 2) + "\n"]);
outputs.push([
  "spec/manual/source/docs-diff.json",
  JSON.stringify(
    {
      $comment:
        "Generated by scripts/spec/generate.ts: every difference between the Cloud/Account reference docs (spec/manual/source/docs) and the Terraform-derived description, and what the generator did about it.",
      counts: {
        docsPages: docsLoaded.ops.length + docsLoaded.noReference.length,
        docsOperations: docsLoaded.ops.length,
        noReference: docsLoaded.noReference.length,
        operationsAdded: docsAdded.length,
        schemaCorrections: schemaCorrections.length,
        byKind: Object.fromEntries(
          uniqSorted(docsDiff.map((x) => x.kind)).map((k) => [
            k,
            docsDiff.filter((x) => x.kind === k).length,
          ]),
        ),
      },
      noReference: docsLoaded.noReference,
      operationsAdded: docsAdded,
      schemaCorrections,
      differences: docsDiff,
    },
    null,
    2,
  ) + "\n",
]);
outputs.push(["spec/CATALOG.md", md()]);

let stale = 0;
for (const [rel, content] of outputs) {
  const file = path.join(root, rel);
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  if (CHECK) {
    if (current !== content) {
      console.error(`stale: ${rel}`);
      stale++;
    }
    continue;
  }
  if (current !== content) writeAtomic(file, content);
  console.log(`${current === content ? "unchanged" : "wrote"} ${rel} (${content.length} bytes)`);
}
if (CHECK && stale) process.exit(1);

/** Write via a temp file + rename, so a concurrent reader never sees a half-written file. */
function writeAtomic(file: string, content: string) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}
