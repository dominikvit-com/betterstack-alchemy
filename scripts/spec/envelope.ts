/**
 * The response envelope and pagination of an operation, read off its response schema.
 *
 * Better Stack's documents used to carry these as `x-response-envelope` / `x-pagination`
 * extensions; since 3.1 they don't, and everything that unwraps a response (the SDK converter, the
 * mock) needs them. They follow from the schema: a JSON:API resource is `{ id, type, attributes }`
 * under `data`, a Cloud object is the body itself, and a list is the array at `data`.
 */
type Json = any;

export interface SpecEnvelope {
  readonly item_path?: readonly string[];
  readonly list_path?: readonly string[];
  readonly attributes_path?: readonly string[];
  readonly id_path?: readonly string[];
  readonly type_path?: readonly string[];
}

/** The standard JSON:API document: `{ data: { id, type, attributes } }`, or a list of those. */
export const JSON_API: SpecEnvelope = {
  item_path: ["data"],
  list_path: ["data"],
  attributes_path: ["attributes"],
  id_path: ["id"],
  type_path: ["type"],
};

/** Members that identify an object, in order of preference (Cloud types go by `name`, SSH keys by `slug`). */
const ID_KEYS = ["id", "slug", "name", "version"] as const;

/** Lists that are not at `data`: the one array member of the body. */
const LIST_KEYS = ["versions", "events", "releases"] as const;

const REF = "#/components/schemas/";

export const schemaTools = (doc: Json) => {
  const schemas: Record<string, Json> = doc.components?.schemas ?? {};
  const resolve = (schema: Json): Json => {
    let current = schema;
    for (let i = 0; i < 32 && typeof current?.$ref === "string"; i++)
      current = schemas[current.$ref.slice(REF.length)];
    return current;
  };
  const property = (schema: Json, key: string): Json => {
    const resolved = resolve(schema);
    if (resolved?.properties?.[key] !== undefined) return resolved.properties[key];
    for (const part of resolved?.allOf ?? []) {
      const found = property(part, key);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const isArray = (schema: Json): boolean => [resolve(schema)?.type].flat().includes("array");
  return { resolve, property, isArray };
};

/** The JSON schema of an operation's first success response that has one. */
export const successSchema = (op: Json): Json =>
  Object.keys(op.responses ?? {})
    .filter((s) => /^2\d\d$/.test(s))
    .sort()
    .map((s) => op.responses[s]?.content?.["application/json"]?.schema)
    .find((s) => s !== undefined);

/** The envelope of an operation's success response, or undefined when it answers no JSON. */
export const envelopeOf = (doc: Json, op: Json): SpecEnvelope | undefined => {
  const { property, resolve, isArray } = schemaTools(doc);
  const schema = successSchema(op);
  if (schema === undefined) return undefined;
  const idOf = (s: Json) => {
    const key = ID_KEYS.find((k) => property(s, k) !== undefined);
    return key === undefined ? {} : { id_path: [key] };
  };
  const own = property(schema, "data");
  // A body with its own `id` next to `data` (a dashboard export) is the resource itself.
  const data = property(schema, "id") === undefined ? own : undefined;
  if (data !== undefined) {
    const resource = isArray(data) ? resolve(data).items : data;
    const attributes = property(resource, "attributes");
    if (attributes !== undefined) {
      if (property(resource, "id") !== undefined) return JSON_API;
      // An ad-hoc query: rows inside the attributes of an anonymous resource.
      if (property(attributes, "rows") !== undefined)
        return {
          item_path: ["data", "attributes"],
          list_path: ["data", "attributes", "rows"],
          attributes_path: [],
        };
      return { item_path: ["data"], list_path: ["data"], attributes_path: ["attributes"] };
    }
    return isArray(data)
      ? { item_path: [], list_path: ["data"], attributes_path: [], ...idOf(resource) }
      : { item_path: ["data"], list_path: ["data"], attributes_path: [] };
  }
  const listKey = LIST_KEYS.find((k) => {
    const member = property(schema, k);
    return member !== undefined && isArray(member);
  });
  if (listKey !== undefined)
    return {
      list_path: [listKey],
      attributes_path: [],
      ...idOf(resolve(property(schema, listKey)).items),
    };
  return { item_path: [], attributes_path: [], ...idOf(schema) };
};

/**
 * How a flat (Cloud) list pages: by page number up to `meta.total`, or not at all. JSON:API lists
 * need no marker: they carry `pagination.next`.
 */
export const paginationOf = (doc: Json, op: Json): Json => {
  const { property } = schemaTools(doc);
  const schema = successSchema(op);
  const envelope = envelopeOf(doc, op);
  if (schema === undefined || envelope?.list_path === undefined) return undefined;
  if (property(schema, "pagination") !== undefined || envelope.attributes_path?.length)
    return undefined;
  if (!op.operationId.startsWith("list_")) return undefined;
  const query = (op.parameters ?? []).filter((p: Json) => p.in === "query");
  const size = query.find((p: Json) => p.name === "per_page");
  const total = property(property(schema, "meta"), "total");
  if (!query.some((p: Json) => p.name === "page") || total === undefined) return { style: "none" };
  return {
    style: "page-number",
    page_param: "page",
    size_param: "per_page",
    max_size: size?.schema?.maximum ?? 1000,
    total_path: ["meta", "total"],
  };
};
