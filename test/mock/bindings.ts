/**
 * Per-resource facts the OpenAPI documents do not carry, read from the same
 * sources the catalog is generated from: `spec/catalog.json` (write-only
 * fields, lifecycle quirks) and the exact Terraform binding dump
 * `spec/manual/source/terraform-dump.json` (natural keys, in-place changes,
 * "gone" statuses, reserved values, released items, delete retry codes).
 *
 * Everything is indexed by the OpenAPI operation it applies to (matched on
 * method + path template), so the server never names a resource.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { normPath } from "../../scripts/spec/lib.ts";
import { ROOT, type ApiName, type Json, type OperationSpec } from "./spec.ts";

export interface Endpoint {
  readonly Method: string;
  readonly Path: string;
  readonly QueryVars: Record<string, string> | null;
  readonly KeyField: string;
  readonly PathFields: string[] | null;
}

export interface InPlaceChange {
  readonly Field: string;
  readonly Set: Endpoint | null;
  readonly Unset: Endpoint | null;
  readonly Items: boolean;
  readonly Param: string;
  readonly ItemList: boolean;
  readonly ItemVar: string;
  readonly SelfParam: string;
  readonly SelfList: boolean;
  readonly SelfVar: string;
  readonly Wait?: string;
  readonly UnsetWait?: string;
}

export interface Binding {
  readonly Resource: string;
  readonly BaseURL: string;
  readonly Create: Endpoint | null;
  readonly Read: Endpoint | null;
  readonly List: Endpoint | null;
  readonly Update: Endpoint | null;
  readonly Delete: Endpoint | null;
  readonly InPlace: InPlaceChange[] | null;
  readonly Waits: Record<string, string> | null;
  readonly ReleaseItems: string[] | null;
  readonly DeleteRetryCodes: string[] | null;
  readonly GoneField: string;
  readonly GoneValues: string[] | null;
  readonly ReservedField: string;
  readonly ReservedMessage: string;
}

export interface CatalogResource {
  readonly typeId: string;
  readonly namespace: string;
  readonly name: string;
  readonly api: ApiName;
  readonly binding: string;
  readonly operations: Record<"create" | "read" | "update" | "delete" | "list", string | null>;
  readonly idKey: string;
  readonly writeOnlyFields: string[];
  readonly requiredFields: string[];
  readonly createFields: string[];
  readonly updateFields: string[];
  readonly lifecycle: Json;
  readonly parents: Json[];
  readonly [key: string]: unknown;
}

const API_OF_BASE: Record<string, ApiName> = {
  "https://uptime.betterstack.com": "incidents",
  "https://telemetry.betterstack.com": "telemetry",
  "https://errors.betterstack.com": "errors",
  "https://betterstack.com": "account",
  "https://{availability_zone}.betterstackcloud.com": "cloud",
};

let loaded:
  | {
      readonly catalog: CatalogResource[];
      readonly bindings: Binding[];
    }
  | undefined;

export const loadSources = () => {
  if (loaded === undefined) {
    const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, "spec/catalog.json"), "utf8"));
    const dump = JSON.parse(
      fs.readFileSync(path.join(ROOT, "spec/manual/source/terraform-dump.json"), "utf8"),
    );
    loaded = {
      catalog: catalog.resources,
      bindings: dump.bindings.map((b: Json) => b.binding),
    };
  }
  return loaded;
};

export const apiOfBinding = (b: Binding): ApiName | undefined => API_OF_BASE[b.BaseURL];

const sameEndpoint = (e: Endpoint | null, op: OperationSpec, api: ApiName, b: Binding) =>
  e !== null &&
  apiOfBinding(b) === api &&
  e.Method === op.method &&
  normPath(e.Path) === normPath(op.path);

/** Per operation: the binding slots it serves and the in-place changes it makes. */
export interface OperationFacts {
  /** Natural key: the record is addressed by this attribute (path var or query var). */
  readonly keyField?: string;
  /** Query parameter -> attribute, for an address carried in the query. */
  readonly queryVars?: Record<string, string>;
  /** Path variables that are attribute values to set (team member's role_id). */
  readonly pathFields?: string[];
  readonly changes: Array<{ binding: Binding; change: InPlaceChange; set: boolean }>;
  readonly bindings: Binding[];
}

const factsCache = new WeakMap<OperationSpec, OperationFacts>();

export const factsFor = (op: OperationSpec): OperationFacts => {
  let facts = factsCache.get(op);
  if (facts !== undefined) return facts;
  const { bindings } = loadSources();
  let keyField: string | undefined;
  let queryVars: Record<string, string> | undefined;
  let pathFields: string[] | undefined;
  const changes: OperationFacts["changes"] = [];
  const served: Binding[] = [];
  for (const b of bindings) {
    for (const e of [b.Create, b.Read, b.List, b.Update, b.Delete]) {
      if (!sameEndpoint(e, op, op.api, b)) continue;
      if (!served.includes(b)) served.push(b);
      if (e!.KeyField && keyField === undefined) keyField = e!.KeyField;
      if (e!.QueryVars && queryVars === undefined) queryVars = e!.QueryVars;
      if (e!.PathFields && pathFields === undefined) pathFields = e!.PathFields;
    }
    for (const change of b.InPlace ?? []) {
      if (sameEndpoint(change.Set, op, op.api, b)) changes.push({ binding: b, change, set: true });
      if (sameEndpoint(change.Unset, op, op.api, b))
        changes.push({ binding: b, change, set: false });
    }
  }
  // No binding (a resource the Terraform provider lacks): an operation named "by e-mail"
  // with an `email` query parameter addresses the record by its e-mail.
  if (
    keyField === undefined &&
    op.operationId.includes("_by_email_") &&
    op.parameters.some((p) => p.in === "query" && p.name === "email")
  ) {
    keyField = "email";
    queryVars = { email: "email" };
  }
  facts = {
    ...(keyField ? { keyField } : {}),
    ...(queryVars ? { queryVars } : {}),
    ...(pathFields ? { pathFields } : {}),
    changes,
    bindings: served,
  };
  factsCache.set(op, facts);
  return facts;
};

/** The binding whose Read/Create endpoint is this resource's (the store's) own. */
export const bindingForStore = (
  api: ApiName,
  ops: readonly OperationSpec[],
): Binding | undefined => {
  const { bindings } = loadSources();
  for (const op of ops) {
    if (op.verb !== "create" && op.verb !== "get" && op.verb !== "delete") continue;
    const b = bindings.find(
      (b) =>
        sameEndpoint(
          op.verb === "create" ? b.Create : op.verb === "get" ? b.Read : b.Delete,
          op,
          api,
          b,
        ) && b.Create !== null,
    );
    if (b !== undefined) return b;
  }
  for (const op of ops) {
    const b = bindings.find((b) =>
      [b.Create, b.Read, b.Delete].some((e) => sameEndpoint(e, op, api, b)),
    );
    if (b !== undefined) return b;
  }
  return undefined;
};

/** Catalog entries whose operations include this operationId. */
export const catalogFor = (api: ApiName, operationId: string): CatalogResource[] =>
  loadSources().catalog.filter(
    (r) => r.api === api && Object.values(r.operations).includes(operationId),
  );
