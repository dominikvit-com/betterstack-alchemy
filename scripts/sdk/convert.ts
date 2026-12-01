#!/usr/bin/env bun
/**
 * convert -- Better Stack's OpenAPI documents -> Smithy 2.0 JSON models in
 * `.generated-specs/` (gitignored), the distilled way.
 *
 * Input:  every spec in `scripts/sdk/apis.ts` that exists on disk
 *         (`spec/openapi/{incidents,telemetry,errors}.json`, and
 *         `spec/manual/{cloud,account}.json` once they are written).
 *         Patches, RFC-6902, each file `{ description, patches }`, applied in
 *         name order:
 *         - `spec/patches/openapi/<api>/*.json` on the OpenAPI document,
 *           before anything else reads it -- for what must be right before
 *           conversion (a missing `x-response-envelope`), as distilled's
 *           axiom and hetzner patch their documents;
 *         - `spec/patches/smithy/<api>/*.json` on the converted Smithy model
 *           (`/shapes`, `/metadata`), applied by distilled's `finalizeConvert`
 *           under the names the spec gives (typed errors, nullability,
 *           sensitive marks).
 * Output: `.generated-specs/<api>.json` (kept in memory when run from
 *         `generate.ts`).
 *
 * The converter is distilled's own (`packages/dev/src/codegen/openapi.ts`),
 * loaded from the distilled checkout at `$DISTILLED_DIR` (default
 * `../refs/distilled`) through `./distilled.ts`.
 *
 * Better Stack specifics, all driven by the specs' own extensions -- no rule
 * here names an operation, shape or member:
 *
 * - `x-response-envelope` (`item_path`, `list_path`, `attributes_path`,
 *   `id_path`): the documented JSON:API-style envelope. Before conversion the
 *   response schema is rewritten to the flat shape the protocol returns
 *   (`{ id, ...attributes }` for a resource, the list wrapper with flat items
 *   for a list), and the envelope is stamped on the operation as
 *   `com.betterstack#responseEnvelope` so the protocol can unwrap the wire
 *   body the same way.
 * - Lists paginate (`smithy.api#paginated`, see `paginationFor`): by the
 *   `pagination.next` URL (`paginateNextPage`), or by page number up to
 *   `meta.total` for `x-pagination: { style: "page-number" }` (Cloud,
 *   `paginatePageTotal`); `style: "none"` lists are one call.
 * - A server-URL variable (Cloud's `{availability_zone}`) becomes an optional
 *   input member of every operation (`availabilityZone`), which the protocol
 *   turns into the host.
 * - `x-error-codes` (Cloud) become typed error classes matched on the body's
 *   `error.code`, see `addErrorCodes`.
 * - Operation names are the operationId, PascalCased (`list_monitor` ->
 *   `ListMonitor`, exported as `listMonitor`); never verbNoun-reordered.
 * - Secrets: the specs mark them `x-sensitive: true`, which the converter
 *   turns into `smithy.api#sensitive`; its name patterns add the rest. A
 *   secret neither catches is a patch in `spec/patches/smithy/`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { APIS, NAMESPACE, RESPONSE_ENVELOPE_TRAIT, type ApiEntry } from "./apis.ts";
import { codegen, root } from "./distilled.ts";

const { convertOpenApiToSmithy } = await codegen("openapi");
const { writeModel, readModel, clearModels } = await codegen("models");
const { finalizeConvert } = await codegen("patches");
const { applyPatch } = await codegen("../json-patch");

const outDir = path.join(root, ".generated-specs");
const openApiPatchesDir = path.join(root, "spec/patches/openapi");
const smithyPatchesDir = path.join(root, "spec/patches/smithy");

/** Apply `spec/patches/openapi/<api>/*.json` to the document, in name order. */
const patchDocument = (spec: unknown, api: string): number => {
  const dir = path.join(openApiPatchesDir, api);
  if (!fs.existsSync(dir)) return 0;
  let applied = 0;
  for (const file of fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()) {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    if (typeof parsed.description !== "string" || !Array.isArray(parsed.patches)) {
      throw new Error(`spec/patches/openapi/${api}/${file}: expected { description, patches }`);
    }
    try {
      applyPatch(spec, parsed.patches);
    } catch (cause) {
      throw new Error(`spec/patches/openapi/${api}/${file}: ${String(cause)}`);
    }
    applied += parsed.patches.length;
  }
  return applied;
};
const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;
const SUCCESS_STATUSES = ["200", "201", "202", "204"];

// ---------------------------------------------------------------------------
// Host variables
// ---------------------------------------------------------------------------

/**
 * A variable of the API's server URL (Cloud's
 * `https://{availability_zone}.betterstackcloud.com`) picks the host a call
 * goes to, so every operation gets it as an optional input member
 * (`availabilityZone`). The protocol reads it for the host -- falling back
 * to the credentials' default -- and never sends it; the `query` binding
 * here only gives the member a place in the input.
 */
const addHostVariables = (spec: any): number => {
  const server = spec.servers?.[0];
  const variables: Record<string, any> = server?.variables ?? {};
  const names = [...String(server?.url ?? "").matchAll(/\{([^}]+)\}/g)]
    .map((m) => m[1]!)
    .filter((name) => name in variables);
  let added = 0;
  for (const item of Object.values<any>(spec.paths ?? {})) {
    for (const method of HTTP_METHODS) {
      const op = item?.[method];
      if (!op) continue;
      for (const name of names) {
        const params = [...(item.parameters ?? []), ...(op.parameters ?? [])];
        if (params.some((p: any) => p?.name === name)) continue;
        const description = variables[name]?.description;
        (op.parameters ??= []).push({
          name,
          in: "query",
          required: false,
          schema: { type: "string" },
          description:
            `Picks the host the call goes to (the \`{${name}}\` of ${server.url}); never sent as a parameter. ` +
            "Defaults to the credentials' value." +
            (typeof description === "string" ? ` ${description}` : ""),
        });
        added++;
      }
    }
  }
  return added;
};

// ---------------------------------------------------------------------------
// Envelope flattening (OpenAPI level)
// ---------------------------------------------------------------------------

/** The `x-response-envelope` extension as the specs write it. */
interface SpecEnvelope {
  readonly item_path?: readonly string[];
  readonly list_path?: readonly string[];
  readonly attributes_path?: readonly string[];
  readonly id_path?: readonly string[];
  readonly type_path?: readonly string[];
}

/** What the protocol does to a 2xx body (wire names), see `src/sdk/traits.ts`. */
interface RuntimeEnvelope {
  /** `item`: the body becomes the resource at `path`; `list`: the array at `path` is flattened in place. */
  readonly kind: "item" | "list";
  readonly path: readonly string[];
  /** Where a resource's attributes are, relative to the resource; `[]` = the resource is already flat. */
  readonly attributes: readonly string[];
  /** Where a resource's id is, relative to the resource. */
  readonly id?: readonly string[];
}

const REF_PREFIX = "#/components/schemas/";

const makeSchemaTools = (spec: any) => {
  const schemas: Record<string, any> = spec.components?.schemas ?? {};
  const refName = (schema: any): string | undefined =>
    typeof schema?.$ref === "string" && schema.$ref.startsWith(REF_PREFIX)
      ? schema.$ref.slice(REF_PREFIX.length)
      : undefined;
  const resolve = (schema: any): any => {
    let current = schema;
    for (let i = 0; i < 32 && refName(current) !== undefined; i++) {
      current = schemas[refName(current)!];
    }
    return current;
  };
  /** The property `key` of an object schema, looking through `allOf` parts. */
  const property = (schema: any, key: string): any => {
    const resolved = resolve(schema);
    if (resolved?.properties?.[key] !== undefined) return resolved.properties[key];
    for (const part of resolved?.allOf ?? []) {
      const found = property(part, key);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  /** The sub-schema at a property path, or undefined. */
  const at = (schema: any, segments: readonly string[]): any => {
    let current = schema;
    for (const segment of segments) {
      current = property(current, segment);
      if (current === undefined) return undefined;
    }
    return current;
  };
  const isArray = (schema: any): boolean => {
    const type = resolve(schema)?.type;
    return type === "array" || (Array.isArray(type) && type.includes("array"));
  };
  return { schemas, refName, resolve, at, isArray };
};

/**
 * Rewrite one spec in place: flatten every enveloped resource schema to
 * `{ id, ...attributes }` and point item responses at the resource. Returns
 * the runtime envelope per operationId.
 */
const flattenEnvelopes = (spec: any, api: string): Map<string, RuntimeEnvelope> => {
  const { schemas, refName, resolve, at, isArray } = makeSchemaTools(spec);
  const envelopes = new Map<string, RuntimeEnvelope>();
  /** Component name -> its flattened schema, so a component is flattened once. */
  const flattened = new Map<string, any>();

  /** The flat form of one enveloped resource schema (may replace its component). */
  const flattenResource = (resource: any, env: SpecEnvelope, where: string): any => {
    const attributesPath = env.attributes_path ?? [];
    if (attributesPath.length === 0) return resource;
    const name = refName(resource);
    if (name !== undefined && flattened.has(name)) return resource;
    const resolved = resolve(resource);
    const attributes = resolve(at(resolved, attributesPath));
    if (attributes === undefined) {
      throw new Error(`${api} ${where}: no attributes at ${attributesPath.join(".")}`);
    }
    const idPath = env.id_path ?? [];
    const idSchema = idPath.length > 0 ? at(resolved, idPath) : undefined;
    const properties: Record<string, any> = {};
    const required: string[] = [];
    if (idSchema !== undefined) {
      // Every enveloped resource has its id (it is the envelope's own
      // member), whether or not the resource schema lists it as required.
      properties[idPath[idPath.length - 1]!] = idSchema;
      required.push(idPath[idPath.length - 1]!);
    }
    for (const [key, value] of Object.entries<any>(attributes.properties ?? {})) {
      // An attribute that repeats the resource id (some do) keeps the id's
      // schema; the protocol lets the envelope's id win the same way.
      if (key in properties) continue;
      properties[key] = value;
    }
    for (const key of attributes.required ?? []) if (!required.includes(key)) required.push(key);
    // JSON:API relationships ride along as a member of the flat resource.
    const relationships = resolved.properties?.relationships;
    if (relationships !== undefined && !("relationships" in properties)) {
      properties.relationships = relationships;
    }
    const flat: any = {
      type: "object",
      ...(resolved.description ? { description: resolved.description } : {}),
      properties,
      ...(required.length > 0 ? { required } : {}),
      ...(attributes.additionalProperties !== undefined
        ? { additionalProperties: attributes.additionalProperties }
        : {}),
    };
    if (name === undefined) return flat;
    schemas[name] = flat;
    flattened.set(name, flat);
    return resource;
  };

  for (const [route, item] of Object.entries<any>(spec.paths ?? {})) {
    for (const method of HTTP_METHODS) {
      const op = item?.[method];
      const env: SpecEnvelope | undefined = op?.["x-response-envelope"];
      if (!op || !env) continue;
      const where = `${method.toUpperCase()} ${route} (${op.operationId})`;
      let runtime: RuntimeEnvelope | undefined;
      for (const status of SUCCESS_STATUSES) {
        const media = op.responses?.[status]?.content?.["application/json"];
        if (!media?.schema) continue;
        const listPath = env.list_path;
        const listSchema = listPath ? at(media.schema, listPath) : undefined;
        if (listPath && listSchema !== undefined && isArray(listSchema)) {
          const list = resolve(listSchema);
          if (list.items !== undefined) list.items = flattenResource(list.items, env, where);
          runtime = {
            kind: "list",
            path: listPath,
            attributes: env.attributes_path ?? [],
            ...(env.id_path ? { id: env.id_path } : {}),
          };
        } else if (env.item_path) {
          const resource =
            env.item_path.length === 0 ? media.schema : at(media.schema, env.item_path);
          if (resource === undefined) {
            throw new Error(`${api} ${where}: no resource at ${env.item_path.join(".")}`);
          }
          media.schema = flattenResource(resource, env, where);
          runtime = {
            kind: "item",
            path: env.item_path,
            attributes: env.attributes_path ?? [],
            ...(env.id_path ? { id: env.id_path } : {}),
          };
        } else {
          throw new Error(`${api} ${where}: envelope has neither a list nor an item path`);
        }
      }
      // An envelope that moves nothing (`item_path: []`, flat attributes) needs no runtime step.
      if (runtime && (runtime.path.length > 0 || runtime.attributes.length > 0)) {
        envelopes.set(op.operationId, runtime);
      }
    }
  }

  // A resource schema is flattened for every operation that uses it. An
  // operation WITHOUT an envelope whose `data` is such a resource would then
  // be typed flat while its wire stays enveloped -- every value silently
  // missing. Fail instead: the fix is an `x-response-envelope` patch.
  const flattenedAt = (schema: any): string | undefined => {
    const data = at(schema, ["data"]);
    if (data === undefined) return undefined;
    const target = isArray(data) ? resolve(data).items : data;
    const name = refName(target);
    return name !== undefined && flattened.has(name) ? name : undefined;
  };
  for (const [route, item] of Object.entries<any>(spec.paths ?? {})) {
    for (const method of HTTP_METHODS) {
      const op = item?.[method];
      if (!op || op["x-response-envelope"]) continue;
      for (const status of SUCCESS_STATUSES) {
        const schema = op.responses?.[status]?.content?.["application/json"]?.schema;
        const name = schema === undefined ? undefined : flattenedAt(schema);
        if (name !== undefined) {
          throw new Error(
            `${api} ${method.toUpperCase()} ${route} (${op.operationId}) returns the enveloped resource ${name} but has no x-response-envelope -- add one in spec/patches/openapi/${api}/`,
          );
        }
      }
    }
  }
  return envelopes;
};

// ---------------------------------------------------------------------------
// Smithy-level stamping
// ---------------------------------------------------------------------------

const pascal = (s: string): string =>
  s
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
const camel = (s: string): string => {
  const p = pascal(s);
  return p.charAt(0).toLowerCase() + p.slice(1);
};

/** The output member a structure has under `wireName` (members keep wire names until generate). */
const memberOf = (shapes: Record<string, any>, shapeId: string | undefined, wireName: string) => {
  const shape = shapeId ? shapes[shapeId] : undefined;
  if (!shape?.members) return undefined;
  for (const [name, member] of Object.entries<any>(shape.members)) {
    const json = member.traits?.["smithy.api#jsonName"] ?? name;
    if (json === wireName) return member;
  }
  return undefined;
};

const ERROR_MATCHERS_TRAIT = "com.distilled.openapi#errorMatchers";

/** One entry of a document's `x-error-codes`. */
interface ErrorCode {
  readonly code: string;
  /**
   * `exact` (default), `suffix` (`*_limit_reached`), `prefix` (`quota_*`), or `status`: the
   * status alone, on the entry's `operations` only (a condition documented without a code).
   */
  readonly match?: string;
  readonly status?: number | null;
  readonly meaning?: string;
  readonly retryable?: boolean;
  /** A rate limit: retryable as throttling. */
  readonly throttling?: boolean;
  /** Core categories the status can't say (`NotFoundError` for `*_destroyed`, ...). */
  readonly categories?: readonly string[];
  /** The operationIds whose reference pages list the code; absent = every operation. */
  readonly operations?: readonly string[];
}

const ERROR_CATEGORIES_TRAIT = "distilled.errors#categories";

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Typed errors from a document's `x-error-codes` (Cloud's
 * `{ error: { message, code, details } }` bodies): one class per code, its
 * tag the code PascalCased without the wildcard (`reservation_in_use` ->
 * `ReservationInUse`, `*_limit_reached` -> `LimitReached`), matched on the
 * body's `error.code` (and the status, when the entry names one) through
 * distilled's error matchers. A `retryable` code is `smithy.api#retryable`,
 * so `Retry` policies retry it. A code whose name is already an error class
 * of the model (`not_found` -> the converter's `NotFound`) adds its matcher
 * to that class instead, so the tag stays one. An entry with `operations`
 * joins only those operations' error unions (the docs list codes per
 * operation); one without joins every operation. The classes go FIRST in
 * each operation's error list, in document order: on a tie with a bare
 * status class (or with a wildcard code), the more specific class wins by
 * declaration order. `categories` become `distilled.errors#categories`;
 * `throttling` makes the retryable trait a throttling one.
 */
const addErrorCodes = (model: any, spec: any, api: string): number => {
  const codes: readonly ErrorCode[] | undefined = spec["x-error-codes"];
  if (codes === undefined) return 0;
  if (!Array.isArray(codes)) throw new Error(`${api}: x-error-codes must be an array`);
  const shapes: Record<string, any> = model.shapes;
  const ids: string[] = [];
  const scopes = new Map<string, (readonly string[] | undefined)[]>();
  for (const entry of codes) {
    const match = entry.match ?? "exact";
    const bare = entry.code.replace(/^\*/, "").replace(/\*$/, "");
    const text =
      match === "exact"
        ? entry.code
        : match === "suffix"
          ? { matches: `${escapeRegExp(bare)}$` }
          : match === "prefix"
            ? { matches: `^${escapeRegExp(bare)}` }
            : match === "status"
              ? null
              : undefined;
    if (text === undefined || bare === "" || /\*/.test(bare)) {
      throw new Error(
        `${api}: x-error-codes entry ${JSON.stringify(entry.code)} (${match}) is not supported`,
      );
    }
    const status = typeof entry.status === "number" ? entry.status : undefined;
    if (match === "status" && (status === undefined || entry.operations === undefined)) {
      throw new Error(
        `${api}: x-error-codes ${entry.code}: a status match needs a status and operations`,
      );
    }
    // `status`: a condition the docs describe for specific operations without naming a code.
    const matcher =
      match === "status"
        ? { status }
        : { ...(status !== undefined ? { status } : {}), body: { "/error/code": text } };
    const id = `${NAMESPACE}#${pascal(bare)}`;
    const existing = shapes[id];
    if (existing !== undefined) {
      if (existing.traits?.["smithy.api#error"] === undefined) {
        throw new Error(
          `${api}: error code ${entry.code} names ${id}, which is not an error shape`,
        );
      }
      existing.traits[ERROR_MATCHERS_TRAIT] = [
        ...(existing.traits[ERROR_MATCHERS_TRAIT] ?? []),
        matcher,
      ];
    } else {
      shapes[id] = {
        type: "structure",
        members: {},
        traits: {
          "smithy.api#error": status !== undefined && status >= 500 ? "server" : "client",
          ...(status !== undefined ? { "smithy.api#httpError": status } : {}),
          ...(entry.retryable === true
            ? { "smithy.api#retryable": entry.throttling === true ? { throttling: true } : {} }
            : {}),
          ...(entry.categories?.length ? { [ERROR_CATEGORIES_TRAIT]: [...entry.categories] } : {}),
          ...(entry.meaning
            ? { "smithy.api#documentation": `\`${entry.code}\`: ${entry.meaning}` }
            : {}),
          [ERROR_MATCHERS_TRAIT]: [matcher],
        },
      };
    }
    ids.push(id);
    if (entry.operations !== undefined) {
      for (const opId of entry.operations) {
        const opShape = `${NAMESPACE}#${pascal(opId)}`;
        if (shapes[opShape]?.type !== "operation") {
          throw new Error(`${api}: x-error-codes ${entry.code} names unknown operation ${opId}`);
        }
      }
    }
    scopes.set(id, [...(scopes.get(id) ?? []), entry.operations]);
  }
  // A class is on an operation when any of its entries is service-wide or names the operation.
  const onOperation = (id: string, opShape: string) =>
    (scopes.get(id) ?? []).some(
      (ops) => ops === undefined || ops.some((o) => `${NAMESPACE}#${pascal(o)}` === opShape),
    );
  const ordered = [...new Set(ids)];
  for (const [opShape, shape] of Object.entries<any>(shapes)) {
    if (shape?.type !== "operation") continue;
    const mine = ordered.filter((id) => onOperation(id, opShape));
    const rest = (shape.errors ?? []).filter((e: any) => !mine.includes(e.target));
    shape.errors = [...mine.map((target) => ({ target })), ...rest];
  }
  return ordered.length;
};

/** A query parameter of the operation, by wire name. */
const hasQuery = (op: any, name: string): boolean =>
  (op.parameters ?? []).some((p: any) => p?.in === "query" && p?.name === name);

/**
 * The `smithy.api#paginated` trait of a list operation (TS member names), or
 * undefined. `outputToken` tells the two strategies apart (see
 * `generate.ts` `paginationProfileFor`):
 *
 * - next link (`x-pagination.style: "next-url"`, or no `x-pagination` and a
 *   `pagination` member -- the official specs): `outputToken` is the URL,
 *   `pagination.next`; `paginateNextPage` follows it.
 * - page number with a total (`style: "page-number"`, Cloud): `outputToken`
 *   is the total, `meta.total`; `paginatePageTotal` counts pages up to it.
 * - `style: "none"`: one call returns the whole list; no trait.
 */
const paginationFor = (
  op: any,
  envelope: RuntimeEnvelope | undefined,
  outputMember: (wire: string) => unknown,
): Record<string, string> | undefined => {
  if (envelope?.kind !== "list") return undefined;
  const items = envelope.path.map(camel).join(".");
  const spec = op["x-pagination"];
  const style: string | undefined = spec?.style;
  if (style === "none") return undefined;
  const pageParam: string = spec?.page_param ?? "page";
  const sizeParam: string = spec?.size_param ?? "per_page";
  if (!hasQuery(op, pageParam)) return undefined;
  const pageSize: Record<string, string> = hasQuery(op, sizeParam)
    ? { pageSize: camel(sizeParam) }
    : {};
  if (style === "page-number") {
    const totalPath: string[] = spec.total_path ?? [];
    if (totalPath.length === 0 || outputMember(totalPath[0]!) === undefined) {
      throw new Error(`${op.operationId}: x-pagination page-number without a total in the output`);
    }
    return {
      inputToken: camel(pageParam),
      outputToken: totalPath.map(camel).join("."),
      items,
      ...pageSize,
    };
  }
  if (style === "next-url" || (style === undefined && outputMember("pagination") !== undefined)) {
    const nextPath: string[] = spec?.next_path ?? ["pagination", "next"];
    if (outputMember(nextPath[0]!) === undefined) {
      throw new Error(
        `${op.operationId}: x-pagination next-url without ${nextPath.join(".")} in the output`,
      );
    }
    return {
      inputToken: camel(pageParam),
      outputToken: nextPath.map(camel).join("."),
      items,
      ...pageSize,
    };
  }
  if (style !== undefined)
    throw new Error(`${op.operationId}: unknown x-pagination style "${style}"`);
  return undefined;
};

const stampModel = (
  model: any,
  spec: any,
  envelopes: ReadonlyMap<string, RuntimeEnvelope>,
): { paginated: number; enveloped: number } => {
  const shapes: Record<string, any> = model.shapes;
  let paginated = 0;
  let enveloped = 0;
  for (const item of Object.values<any>(spec.paths ?? {})) {
    for (const method of HTTP_METHODS) {
      const op = item?.[method];
      if (!op?.operationId) continue;
      const shape = shapes[`${NAMESPACE}#${pascal(op.operationId)}`];
      if (shape?.type !== "operation") continue;
      const traits = (shape.traits ??= {});
      const envelope = envelopes.get(op.operationId);
      if (envelope) {
        traits[RESPONSE_ENVELOPE_TRAIT] = envelope;
        enveloped++;
      }
      // The converter's own detection guesses at pagination; the envelope
      // (where the list is) and `x-pagination` (how pages advance) decide.
      delete traits["smithy.api#paginated"];
      const trait = paginationFor(op, envelope, (wire) =>
        memberOf(shapes, shape.output?.target, wire),
      );
      if (trait !== undefined) {
        traits["smithy.api#paginated"] = trait;
        paginated++;
      }
    }
  }
  return { paginated, enveloped };
};

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

const present: ApiEntry[] = APIS.filter((api) => fs.existsSync(path.join(root, api.spec)));
const skipped = APIS.filter((api) => !present.includes(api));
console.log("🛠️  openapi → smithy");
for (const api of skipped) console.log(`   – ${api.name}: ${api.spec} not found, skipped`);

clearModels(outDir);
const specsByName = new Map<string, any>();
for (const api of present) {
  const spec = JSON.parse(fs.readFileSync(path.join(root, api.spec), "utf8"));
  const documentPatches = patchDocument(spec, api.name);
  const hostVariables = addHostVariables(spec);
  const envelopes = flattenEnvelopes(spec, api.name);
  const model = convertOpenApiToSmithy(spec, {
    namespace: NAMESPACE,
    serviceName: api.serviceName,
    operationNaming: "as-is",
    deferNaming: true,
    successStatuses: SUCCESS_STATUSES,
    // Better Stack documents 401/429 on every operation; they are service
    // errors (`src/sdk/errors.ts`), so only the rest become per-op classes.
    defaultErrorStatuses: ["401", "429", "500", "502", "503", "504"],
  });
  const { paginated, enveloped } = stampModel(model, spec, envelopes);
  const errorCodes = addErrorCodes(model, spec, api.name);
  model.metadata = { ...model.metadata, "betterstack#api": api.name };
  writeModel(path.join(outDir, `${api.name}.json`), model);
  specsByName.set(api.name, spec);
  const ops = Object.values<any>(model.shapes).filter((s) => s.type === "operation").length;
  console.log(
    `   ✅ ${api.name}: ${ops} operations (${enveloped} enveloped, ${paginated} paginated), ${Object.keys(model.shapes).length} shapes, ${documentPatches} document patch ops${hostVariables > 0 ? `, ${hostVariables} host-variable members` : ""}${errorCodes > 0 ? `, ${errorCodes} error codes` : ""}`,
  );
}

await finalizeConvert({
  root,
  outDir,
  patchesDir: fs.existsSync(smithyPatchesDir) ? smithyPatchesDir : false,
  patchesFor: (resource: string) =>
    fs.existsSync(path.join(smithyPatchesDir, resource)) ? resource : undefined,
  onStalePatch: "fail",
  operationNaming: "as-is",
  include: (resource: string) => specsByName.has(resource),
});

// Sanity: every model finalize wrote is readable.
for (const api of present) readModel(path.join(outDir, `${api.name}.json`));
