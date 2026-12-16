/**
 * The Better Stack API documents, read through the same loader as the SDK
 * converter (`scripts/spec/documents.ts`: the published document, our patches,
 * the derived extensions), plus the routing table the mock answers
 * from: one {@link OperationSpec} per (method, path) of every document.
 *
 * Nothing here names a resource: semantics come from the operationId verb
 * (`list_` / `create_` / `get_` / `update_` / `delete_` / anything else) and
 * the path shape. Per-resource facts the documents do not carry (natural
 * keys, in-place changes, "gone" statuses, reserved values) come from
 * `spec/catalog.json` and the Terraform binding dump in `bindings.ts`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { APIS, type ApiEntry } from "../../scripts/sdk/apis.ts";
import { loadDocument } from "../../scripts/spec/documents.ts";
import type { SpecEnvelope } from "../../scripts/spec/envelope.ts";

export type ApiName = ApiEntry["name"];
export type Json = any;

export const ROOT = path.resolve(import.meta.dirname, "../..");
export const API_NAMES: readonly ApiName[] = APIS.map((api) => api.name);

const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;
const REF_PREFIX = "#/components/schemas/";

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

export type Verb = "list" | "create" | "get" | "update" | "delete" | "other";

export type Envelope = SpecEnvelope;

export interface Pagination {
  readonly style: "next-url" | "page-number" | "none";
  readonly pageParam: string;
  readonly sizeParam: string;
  readonly defaultSize: number;
  readonly maxSize: number;
  readonly totalPath: readonly string[];
}

export interface OperationSpec {
  readonly api: ApiName;
  readonly method: string;
  readonly path: string;
  readonly segments: readonly string[];
  /** Path variables in order. */
  readonly vars: readonly string[];
  readonly operationId: string;
  readonly verb: Verb;
  /** The operationId without its verb: `firewall_rule` for `create_firewall_rule`. */
  readonly resource: string;
  /** An alternate address of the resource (`flat_`, `by_email_`): never its primary slot. */
  readonly alias: boolean;
  readonly parameters: readonly Json[];
  readonly requestSchema: Json | undefined;
  readonly successStatus: number;
  /** The success response schema (unresolved), if any. */
  readonly responseSchema: Json | undefined;
  readonly envelope: Envelope | undefined;
  readonly pagination: Pagination | undefined;
  readonly wait: Json | undefined;
  readonly op: Json;
}

export interface ApiDocument {
  readonly name: ApiName;
  readonly doc: Json;
  readonly schemas: Record<string, Json>;
  readonly operations: readonly OperationSpec[];
}

const VERBS: readonly Verb[] = ["list", "create", "get", "update", "delete"];

/**
 * The verb and the resource (store) of an operationId. Alternate addresses of
 * one resource share its store: `create_flat_postgres_snapshot` (addressed
 * without its parent) and `delete_by_email_status_page_subscriber` (by
 * e-mail instead of id) are `postgres_snapshot` and
 * `status_page_subscriber`; `alias` marks them.
 */
const verbOf = (operationId: string): [Verb, string, boolean] => {
  // A role changes through its own endpoint: an update of the member.
  const role = /^change_(.+)_role$/.exec(operationId);
  if (role !== null) return ["update", role[1]!, true];
  const [head, ...rest] = operationId.split("_");
  if ((VERBS as readonly string[]).includes(head!) && rest.length > 0) {
    const raw = rest.join("_");
    const resource = raw.replace(/^(flat|by_email)_/, "");
    return [head as Verb, resource, resource !== raw];
  }
  return ["other", operationId, false];
};

const paginationOf = (op: Json, params: readonly Json[], verb: Verb): Pagination | undefined => {
  const spec = op["x-pagination"];
  const pageParam: string = spec?.page_param ?? "page";
  const sizeParam: string = spec?.size_param ?? "per_page";
  const size = params.find((p) => p.in === "query" && p.name === sizeParam)?.schema;
  const hasPage = params.some((p) => p.in === "query" && p.name === pageParam);
  const style = spec?.style ?? (hasPage ? "next-url" : verb === "list" ? "none" : undefined);
  if (style === undefined) return undefined;
  return {
    style,
    pageParam,
    sizeParam,
    defaultSize:
      typeof size?.default === "number" ? size.default : style === "page-number" ? 25 : 50,
    maxSize:
      typeof spec?.max_size === "number"
        ? spec.max_size
        : typeof size?.maximum === "number"
          ? size.maximum
          : 1000,
    totalPath: spec?.total_path ?? [],
  };
};

const buildDocument = (api: ApiEntry): ApiDocument => {
  const { doc } = loadDocument(api);
  const schemas: Record<string, Json> = doc.components?.schemas ?? {};
  const operations: OperationSpec[] = [];
  for (const [route, item] of Object.entries<Json>(doc.paths ?? {})) {
    for (const method of HTTP_METHODS) {
      const op = item?.[method];
      if (!op?.operationId) continue;
      const parameters: Json[] = [...(item.parameters ?? []), ...(op.parameters ?? [])];
      const [verb, resource, alias] = verbOf(op.operationId);
      const statuses = Object.keys(op.responses ?? {})
        .filter((s) => /^2\d\d$/.test(s))
        .sort();
      // A create that can also answer 200 (the existing object) creates with 201.
      const success =
        (verb === "create" && statuses.includes("201") ? "201" : statuses[0]) ?? "200";
      const responseSchema = statuses
        .map((s) => op.responses[s]?.content?.["application/json"]?.schema)
        .find((s) => s !== undefined);
      const segments = route.replace(/^\//, "").split("/");
      operations.push({
        api: api.name,
        method: method.toUpperCase(),
        path: route,
        segments,
        vars: segments.filter((s) => /^\{.+\}$/.test(s)).map((s) => s.slice(1, -1)),
        operationId: op.operationId,
        verb,
        resource,
        alias,
        parameters,
        requestSchema: op.requestBody?.content?.["application/json"]?.schema,
        successStatus: Number(success),
        responseSchema,
        envelope: op["x-response-envelope"],
        pagination: paginationOf(op, parameters, verb),
        wait: op["x-wait"],
        op,
      });
    }
  }
  return { name: api.name, doc, schemas, operations };
};

let documents: Map<ApiName, ApiDocument> | undefined;

/** Every document present on disk, loaded once per process. */
export const loadDocuments = (): Map<ApiName, ApiDocument> => {
  if (documents === undefined) {
    documents = new Map();
    for (const api of APIS) {
      if (!fs.existsSync(path.join(ROOT, api.spec))) continue;
      documents.set(api.name, buildDocument(api));
    }
  }
  return documents;
};

// ---------------------------------------------------------------------------
// Schema access
// ---------------------------------------------------------------------------

/** Follow `$ref`s to the schema itself. */
export const resolve = (schemas: Record<string, Json>, schema: Json): Json => {
  let current = schema;
  for (let i = 0; i < 64 && typeof current?.$ref === "string"; i++) {
    const ref: string = current.$ref;
    if (!ref.startsWith(REF_PREFIX)) return current;
    current = schemas[ref.slice(REF_PREFIX.length)];
  }
  return current;
};

/** The sub-schema at a property path, looking through `allOf`. */
export const schemaAt = (
  schemas: Record<string, Json>,
  schema: Json,
  segments: readonly string[],
): Json => {
  let current = schema;
  for (const segment of segments) {
    current = propertyOf(schemas, current, segment);
    if (current === undefined) return undefined;
  }
  return current;
};

export const propertyOf = (schemas: Record<string, Json>, schema: Json, key: string): Json => {
  const resolved = resolve(schemas, schema);
  if (resolved?.properties?.[key] !== undefined) return resolved.properties[key];
  for (const part of resolved?.allOf ?? []) {
    const found = propertyOf(schemas, part, key);
    if (found !== undefined) return found;
  }
  return undefined;
};

/** The camelCase of a wire name, the way the generated SDK names members. */
export const camel = (s: string): string => {
  const pascal = s
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
};
