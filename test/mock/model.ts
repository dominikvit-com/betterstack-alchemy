/**
 * The resource model the mock derives from the documents: operations grouped
 * by resource (the operationId without its verb), each resource's address
 * shape (record variable, parent scopes, natural key), and the catalog's
 * lifecycle quirks for it.
 */
import {
  type Binding,
  bindingForStore,
  catalogFor,
  factsFor,
  loadSources,
  type CatalogResource,
} from "./bindings.ts";
import {
  loadDocuments,
  propertyOf,
  resolve,
  schemaAt,
  type ApiDocument,
  type ApiName,
  type Json,
  type OperationSpec,
} from "./spec.ts";

export interface ResourceModel {
  readonly api: ApiName;
  readonly name: string;
  readonly ops: OperationSpec[];
  create?: OperationSpec;
  get?: OperationSpec;
  list?: OperationSpec;
  update?: OperationSpec;
  delete?: OperationSpec;
  /** Parent scopes: path variable -> parent resource name (from the path prefix). */
  readonly parents: Map<string, string>;
  /** The attribute that is the record's id on the wire (`id`, or `slug` for SSH keys). */
  idKey: string;
  /** No record variable on its member paths: one record per parent scope. */
  singleton: boolean;
  binding?: Binding;
  readonly catalog: CatalogResource[];
  /** Union of the catalog lifecycles of the resources using this store. */
  readonly lifecycle: Record<string, Json>;
  readonly writeOnly: Set<string>;
}

export interface ApiModel {
  readonly doc: ApiDocument;
  readonly resources: Map<string, ResourceModel>;
  /** Operations by specificity: fewest path variables first. */
  readonly routes: OperationSpec[];
}

const normalize = (segments: readonly string[]) =>
  segments.map((s) => (/^\{.+\}$/.test(s) ? "{}" : s)).join("/");

const isVar = (segment: string | undefined) => segment !== undefined && /^\{.+\}$/.test(segment);

const buildApi = (doc: ApiDocument): ApiModel => {
  const resources = new Map<string, ResourceModel>();
  for (const op of doc.operations) {
    if (op.verb === "other") continue;
    let model = resources.get(op.resource);
    if (model === undefined) {
      model = {
        api: doc.name,
        name: op.resource,
        ops: [],
        parents: new Map(),
        idKey: "id",
        singleton: false,
        catalog: [],
        lifecycle: {},
        writeOnly: new Set(),
      };
      resources.set(op.resource, model);
    }
    model.ops.push(op);
    if (op.alias) continue;
    if (op.verb === "delete" && model.delete === undefined) model.delete = op;
    else if (op.verb !== "delete") model[op.verb] ??= op;
  }
  // A resource addressed only through alternate paths still gets its slots.
  for (const model of resources.values()) {
    for (const op of model.ops) if (op.verb !== "other") model[op.verb] ??= op;
  }
  // Member paths: the record variable and the parents.
  const memberPaths = new Map<string, string>();
  for (const model of resources.values()) {
    for (const op of [model.get, model.update, model.delete]) {
      if (op === undefined) continue;
      memberPaths.set(normalize(op.segments), model.name);
    }
  }
  for (const model of resources.values()) {
    const member = model.get ?? model.update ?? model.delete;
    const collection = model.create ?? model.list ?? member;
    if (member !== undefined) {
      const facts = factsFor(member);
      model.singleton = !isVar(member.segments[member.segments.length - 1]) && !facts.keyField;
    }
    // Parents: each variable of the collection path whose prefix is another resource's member path.
    if (collection !== undefined) {
      collection.segments.forEach((segment, i) => {
        if (!isVar(segment)) return;
        const isRecordVar =
          collection !== model.create &&
          collection !== model.list &&
          i === collection.segments.length - 1;
        if (isRecordVar) return;
        // The parent: the resource whose member path is this prefix, else the one the
        // variable names (`{source_id}` under a source mounted at another path or version).
        const name = segment.slice(1, -1);
        const parent =
          memberPaths.get(normalize(collection.segments.slice(0, i + 1))) ??
          (name.endsWith("_id") && resources.has(name.slice(0, -3))
            ? name.slice(0, -3)
            : undefined);
        if (parent !== undefined && parent !== model.name) {
          model.parents.set(segment.slice(1, -1), parent);
        }
      });
    }
    // The id key from the envelope of a flat resource (Cloud SSH keys use `slug`).
    const env = (model.get ?? model.create ?? model.list)?.envelope;
    const idPath = env?.id_path;
    if (idPath?.length === 1 && (env?.attributes_path ?? []).length === 0) model.idKey = idPath[0]!;
    model.binding = bindingForStore(doc.name, model.ops);
    for (const op of model.ops) {
      for (const entry of catalogFor(doc.name, op.operationId)) {
        if (!model.catalog.includes(entry)) model.catalog.push(entry);
      }
    }
    for (const entry of model.catalog) {
      // Write-only fields belong to the catalog entry that creates through this store.
      if (
        entry.operations.create === model.create?.operationId ||
        entry.operations.create === null
      ) {
        for (const f of entry.writeOnlyFields) model.writeOnly.add(f);
      }
      Object.assign(model.lifecycle, entry.lifecycle ?? {});
    }
  }
  const routes = [...doc.operations].sort((a, b) => a.vars.length - b.vars.length);
  return { doc, resources, routes };
};

let models: Map<ApiName, ApiModel> | undefined;

export const loadModels = (): Map<ApiName, ApiModel> => {
  if (models === undefined) {
    loadSources();
    models = new Map();
    for (const [name, doc] of loadDocuments()) models.set(name, buildApi(doc));
  }
  return models;
};

/** The resource whose member path is this prefix of segments (`/v1/firewalls/{id}`). */
export const resourceAtPrefix = (
  api: ApiModel,
  segments: readonly string[],
): ResourceModel | undefined => {
  const key = normalize(segments);
  for (const model of api.resources.values()) {
    for (const op of [model.get, model.update, model.delete]) {
      if (op !== undefined && normalize(op.segments) === key) return model;
    }
  }
  return undefined;
};

/** The JSON:API `type` of a resource schema (its `type` const), if any. */
export const typeConstOf = (doc: ApiDocument, op: OperationSpec): string | undefined => {
  const env = op.envelope;
  if (env === undefined || op.responseSchema === undefined) return undefined;
  const container = env.item_path?.length
    ? schemaAt(doc.schemas, op.responseSchema, env.item_path)
    : op.responseSchema;
  const resource =
    op.verb === "list" || resolve(doc.schemas, container)?.type === "array"
      ? resolve(doc.schemas, schemaAt(doc.schemas, op.responseSchema, env.list_path ?? []))?.items
      : container;
  const typeSchema = resolve(doc.schemas, propertyOf(doc.schemas, resource, "type"));
  return typeof typeSchema?.const === "string" ? typeSchema.const : undefined;
};
