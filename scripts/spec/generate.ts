#!/usr/bin/env bun
/**
 * generate -- the resource catalog.
 *
 * Reads the Terraform provider dump (`spec/manual/source/terraform-dump.json`, see
 * dump-terraform.ts), Better Stack's OpenAPI documents in `spec/openapi/`, and from `$REFS_DIR`
 * (default `../refs`) the Terraform README (namespace grouping), its docs/, and the Pulumi schema
 * (cross-check only). Writes:
 *
 * - `spec/catalog.json` -- every Terraform resource and data source: namespace, name, type id,
 *   operations, identity, field policy, waits, lifecycle quirks, cross-source notes; and every SDK
 *   operation, classified.
 * - `spec/CATALOG.md` -- the same, as a table.
 *
 *   bun scripts/spec/generate.ts          # write
 *   bun scripts/spec/generate.ts --check  # fail if any output would change
 *
 * Deterministic: everything is built in sorted order; running twice gives byte-identical files.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { APIS } from "../sdk/apis.ts";
import { loadDocument, loadDocumentOf } from "./documents.ts";
import {
  type ApiName,
  type Attr,
  type Binding,
  type DumpBinding,
  type TfSchema,
  camel,
  indexOfficial,
  loadDump,
  normPath,
  OFFICIAL,
  officialSpecPath,
  opKey,
  pascal,
  pulumiSchemaPath,
  readJson,
  root,
  tfDir,
  uniqSorted,
  wiresOf,
  deriveStatus,
  CATALOG_STATUSES,
  HTTP_METHODS,
} from "./lib.ts";
import { classifyOperations } from "./operations.ts";

const CHECK = process.argv.includes("--check");
/** The API of the Better Stack web app's Cloud section: its document is not in `spec/openapi/`. */
const UNUSED_HOST = "https://cloud.betterstack.com";
const dump = loadDump();
{
  const unused = new Set(
    dump.bindings
      .filter((b) => b.binding.BaseURL === UNUSED_HOST)
      .map((b) => `betterstack_${b.binding.Resource}`),
  );
  if (dump.resources.some((r) => unused.has(r.typeName)))
    throw new Error(`a Terraform resource lives on ${UNUSED_HOST}: add its document`);
  dump.bindings = dump.bindings.filter((b) => b.binding.BaseURL !== UNUSED_HOST);
  dump.dataSources = dump.dataSources.filter((d) => !unused.has(d.typeName));
}
const docs: Record<string, any> = Object.fromEntries(
  OFFICIAL.map((api) => [api, loadDocumentOf(api)]),
);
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
// Wire endpoints of a binding, in the OpenAPI documents
// ---------------------------------------------------------------------------

/** Per binding: its API, and the operationId each of its endpoints has in the API's document. */
const coverage = new Map<string, { api: ApiName; operationIds: Map<string, string> }>();
for (const { binding: b } of dump.bindings) {
  const operationIds = new Map<string, string>();
  for (const w of wiresOf(b)) {
    const hit = official.byKey.get(opKey(b.BaseURL, w.ep.Method, w.ep.Path));
    if (!hit)
      throw new Error(
        `binding ${b.Resource}: ${w.slot} ${w.ep.Method} ${b.BaseURL}${w.ep.Path} is in no OpenAPI document`,
      );
    operationIds.set(w.slot, hit.operationId);
  }
  coverage.set(b.Resource, { api: apiOfHost(b.BaseURL), operationIds });
}

// ---------------------------------------------------------------------------
// Terraform attributes
// ---------------------------------------------------------------------------

const isReplace = (a: Attr) =>
  (a.planModifiers ?? []).some((m) =>
    /requiresReplace|keyReplaceString/.test(`${m.type} ${m.inner ?? ""}`),
  );
const isComputedOnly = (a: Attr) => !!a.computed && !a.optional && !a.required;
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

const updatableKeys = (res: TfSchema) => res.bodyKeys.bodyForUpdate ?? res.bodyKeys.body ?? [];

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

const opIdForSlot = (b: Binding, slot: string): string | null =>
  coverage.get(b.Resource)!.operationIds.get(slot) ?? null;

const specPathOf = (b: Binding) => officialSpecPath(coverage.get(b.Resource)!.api);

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
  for (const [p, item] of Object.entries<any>(docs.cloud.paths))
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

/** API -> operationId -> the operation's reference page. */
const docsUrls: Record<string, Record<string, string>> = readJson(
  path.join(root, "spec/manual/source/docs-urls.json"),
).urls;

/** Every operation of a document, with its method and path. */
const opsOfDoc = (doc: any) => {
  const out: { id: string; method: string; path: string; op: any }[] = [];
  for (const [p, item] of Object.entries<any>(doc.paths))
    for (const m of ["get", "post", "put", "patch", "delete"])
      if (item[m])
        out.push({ id: item[m].operationId, method: m.toUpperCase(), path: p, op: item[m] });
  return out;
};
/** The Better Stack reference page of an operation. */
const docsUrlOfOp = (api: ApiName, id: string | null | undefined): string | null =>
  id ? (docsUrls[api]?.[id] ?? null) : null;
const docsUrlOfRow = (api: ApiName, ops: Record<string, string | null>) => {
  for (const slot of ["read", "create", "list", "update", "delete"]) {
    const u = docsUrlOfOp(api, ops[slot]);
    if (u) return u;
  }
  return null;
};

/**
 * Resources the OpenAPI documents describe that the Terraform provider has no resource for (the
 * snapshot families have a documented create + delete). Names are explicit, brand casing included.
 */
const EXTRA_RESOURCES: {
  namespace: Namespace;
  name: string;
  api: ApiName;
  tag: string;
}[] = [
  {
    namespace: "Cloud",
    name: "ClickHouseSnapshot",
    api: "cloud",
    tag: "clickhouse_snapshot",
  },
  {
    namespace: "Cloud",
    name: "MySQLSnapshot",
    api: "cloud",
    tag: "mysql_snapshot",
  },
  {
    namespace: "Cloud",
    name: "PostgresSnapshot",
    api: "cloud",
    tag: "postgres_snapshot",
  },
  { namespace: "Cloud", name: "Snapshot", api: "cloud", tag: "snapshot" },
  {
    namespace: "Cloud",
    name: "ValkeySnapshot",
    api: "cloud",
    tag: "valkey_snapshot",
  },
  {
    namespace: "Cloud",
    name: "VolumeSnapshot",
    api: "cloud",
    tag: "volume_snapshot",
  },
  {
    namespace: "Incidents",
    name: "StatusPageResource",
    api: "incidents",
    tag: "status_page_resource",
  },
  {
    namespace: "Incidents",
    name: "StatusPageSection",
    api: "incidents",
    tag: "status_page_section",
  },
  {
    namespace: "Incidents",
    name: "StatusPageSubscriber",
    api: "incidents",
    tag: "status_page_subscriber",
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
  const doc = docs[x.api];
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
    "No Terraform resource: create-only, replace, wait and gone semantics are not described by any source; derived from the OpenAPI document only.",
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
    spec: officialSpecPath(x.api),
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
    notes:
      "createOnlyFields = create fields the update body lacks (no replace rules are documented).",
    disagreements: [],
    pulumiNaming: [],
    pulumiType: null,
  };
};

for (const r of resources as any[]) {
  r.docsUrl = docsUrlOfRow(r.api, r.operations);
  if (r.api !== "cloud" && r.api !== "account") {
    r.extraOperations = [];
    continue;
  }
  const used = new Set<string | null>([
    ...Object.values<string | null>(r.operations),
    ...coverage.get(r.binding)!.operationIds.values(),
  ]);
  r.extraOperations = opsOfDoc(docs[r.api])
    .filter((o) => o.op.tags?.[0] === r.binding && !used.has(o.id))
    .map((o) => ({
      operationId: o.id,
      method: o.method,
      path: o.path,
      docsUrl: docsUrlOfOp(r.api, o.id),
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
    "Generated by scripts/spec/generate.ts from the Terraform provider dump, Better Stack's OpenAPI documents, the Terraform README and the Pulumi schema. Do not edit by hand: change the generator. Implementers update `status` through the generator's STATUS overrides, not here.",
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
      "The Better Stack API reference page of the resource's read (else create, list, update, delete) operation, from spec/manual/source/docs-urls.json. null when no page documents those operations.",
    extraOperations:
      "Cloud/Account: operations beyond CRUD and Terraform's in-place actions (credentials, rotate/reset, power actions, restore, metrics, ...). Rows without a Terraform resource: every operation of their tag beyond CRUD.",
    tfName:
      "null for rows with no Terraform resource: their semantics come from the OpenAPI document only.",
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
  cloudCore: cloudCore(),
  resources,
  dataSources,
};

// ---------------------------------------------------------------------------
// Operations: every SDK operation, classified (scripts/spec/operations.ts)
// ---------------------------------------------------------------------------

const operationDocs = APIS.map((api) => [api.spec, loadDocument(api).doc] as const);
const allOperations = operationDocs.flatMap(([spec, d]) =>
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
        `| ${r.tfName ? `\`${r.tfName}\`` : `(no Terraform resource)`} | \`${r.typeId}\` | ${r.status} | ${r.api} | ${letters} | ${esc(notable.join(", "))} |`,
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
      `| \`${d.tfName}\` | \`${d.namespace}.${d.name}\` | ${d.api} | ${d.operations.read ? `\`${d.operations.read}\`` : "-"} | ${d.operations.list ? `\`${d.operations.list}\`` : "-"} |`,
    );
  lines.push("");
  return lines.join("\n");
};

// ---------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------

const outputs: [string, string][] = [
  ["spec/catalog.json", JSON.stringify(catalog, null, 2) + "\n"],
  ["spec/CATALOG.md", md()],
];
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
