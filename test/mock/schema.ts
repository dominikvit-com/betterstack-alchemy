/**
 * JSON Schema (OpenAPI 3.1) helpers for the mock: request validation, the
 * response synthesis that makes every answer satisfy its declared schema,
 * and sample bodies for the sweep.
 *
 * Supported: `$ref`, `type` (single or list, `null`), `enum`, `const`,
 * `required`, `properties`, `additionalProperties`, `items`, `allOf`,
 * `anyOf`, `oneOf`, `not`, `if`/`then`/`else`, `pattern`, length, item and
 * numeric bounds, `default`, `examples`, `readOnly`/`writeOnly`. `format` is
 * used only to synthesize values (date-time, date, time-zone).
 */
import { resolve, type Json } from "./spec.ts";

type Schemas = Record<string, Json>;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Not a schema object (a JSON Schema here is always an object); keeps `any` un-narrowed. */
const notSchema = (s: Json): boolean => s === null || typeof s !== "object" || Array.isArray(s);

export const typesOf = (schema: Json): string[] | undefined => {
  if (schema?.type === undefined) return undefined;
  return Array.isArray(schema.type) ? schema.type : [schema.type];
};

export const isNullable = (schema: Json): boolean =>
  schema?.nullable === true ||
  (typesOf(schema)?.includes("null") ?? false) ||
  (Array.isArray(schema?.enum) && schema.enum.includes(null));

/** Properties, required keys and additionalProperties of an object schema, through allOf. */
export interface ObjectView {
  readonly properties: Record<string, Json>;
  readonly required: string[];
  /** `false`, `true`, a schema, or undefined (= allowed). */
  readonly additional: Json;
  /** Property names any anyOf / oneOf branch adds. */
  readonly branchProperties: Record<string, Json>;
}

export const objectView = (schemas: Schemas, schema: Json, depth = 0): ObjectView => {
  const s = resolve(schemas, schema);
  const properties: Record<string, Json> = {};
  const required: string[] = [];
  const branchProperties: Record<string, Json> = {};
  let additional: Json = s?.additionalProperties;
  if (notSchema(s) || depth > 16) return { properties, required, additional, branchProperties };
  for (const part of s.allOf ?? []) {
    const view = objectView(schemas, part, depth + 1);
    Object.assign(properties, view.properties);
    for (const r of view.required) if (!required.includes(r)) required.push(r);
    Object.assign(branchProperties, view.branchProperties);
    if (additional === undefined) additional = view.additional;
  }
  Object.assign(properties, s.properties ?? {});
  for (const r of s.required ?? []) if (!required.includes(r)) required.push(r);
  for (const branch of [...(s.anyOf ?? []), ...(s.oneOf ?? [])]) {
    const view = objectView(schemas, branch, depth + 1);
    Object.assign(branchProperties, view.properties, view.branchProperties);
  }
  for (const branch of [s.then, s.else]) {
    if (branch === undefined) continue;
    const view = objectView(schemas, branch, depth + 1);
    Object.assign(branchProperties, view.properties);
  }
  return { properties, required, additional, branchProperties };
};

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export type IssueKind = "required" | "type" | "enum" | "unknown" | "invalid";

export interface Issue {
  readonly path: readonly string[];
  readonly kind: IssueKind;
  readonly message: string;
  readonly allowed?: readonly unknown[];
}

const jsonType = (value: unknown): string =>
  value === null
    ? "null"
    : Array.isArray(value)
      ? "array"
      : typeof value === "number"
        ? Number.isInteger(value)
          ? "integer"
          : "number"
        : typeof value;

const typeMatches = (types: readonly string[], value: unknown): boolean => {
  const actual = jsonType(value);
  return types.some((t) => t === actual || (t === "number" && actual === "integer") || t === "any");
};

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export interface ValidateOptions {
  /** Report keys the schema does not declare (unless additionalProperties allows them), at the top level only. */
  readonly rejectUnknown?: boolean;
}

/** Every way `value` breaks `schema`; [] when it conforms. */
export const validate = (
  schemas: Schemas,
  schema: Json,
  value: unknown,
  options: ValidateOptions = {},
  path: readonly string[] = [],
  depth = 0,
): Issue[] => {
  const s = resolve(schemas, schema);
  if (notSchema(s) || value === undefined || depth > 32) return [];
  const issues: Issue[] = [];
  const at = (kind: IssueKind, message: string, allowed?: readonly unknown[]) =>
    issues.push({ path, kind, message, ...(allowed ? { allowed } : {}) });

  for (const part of s.allOf ?? [])
    issues.push(...validate(schemas, part, value, {}, path, depth + 1));
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches: Json[] | undefined = s[key];
    if (!branches?.length) continue;
    const results = branches.map((b) => validate(schemas, b, value, {}, path, depth + 1));
    if (!results.some((r) => r.length === 0)) {
      issues.push(...results.reduce((a, b) => (b.length < a.length ? b : a)));
    }
  }
  if (s.not !== undefined && validate(schemas, s.not, value, {}, path, depth + 1).length === 0) {
    at("invalid", "is invalid");
  }
  if (s.if !== undefined) {
    const holds = validate(schemas, s.if, value, {}, path, depth + 1).length === 0;
    const branch = holds ? s.then : s.else;
    if (branch !== undefined) issues.push(...validate(schemas, branch, value, {}, path, depth + 1));
  }

  const types = typesOf(s);
  if (types !== undefined && !typeMatches(types, value)) {
    at("type", `must be ${types.join(" or ")}`);
    return issues;
  }
  if (value === null) {
    if (types === undefined && s.enum === undefined && s.const === undefined) return issues;
    if (types !== undefined || (Array.isArray(s.enum) && s.enum.includes(null))) return issues;
  }
  if ("const" in s && !sameJson(s.const, value))
    at("enum", "is not included in the list", [s.const]);
  if (Array.isArray(s.enum) && !s.enum.some((e: unknown) => sameJson(e, value))) {
    at("enum", "is not included in the list", s.enum);
  }
  if (typeof value === "string") {
    if (typeof s.pattern === "string") {
      try {
        if (!new RegExp(s.pattern, "u").test(value)) at("invalid", "is invalid");
      } catch {
        // A pattern JS cannot compile is not checked.
      }
    }
    if (typeof s.minLength === "number" && value.length < s.minLength)
      at("invalid", "is too short");
    if (typeof s.maxLength === "number" && value.length > s.maxLength) at("invalid", "is too long");
  }
  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum)
      at("invalid", `must be at least ${s.minimum}`);
    if (typeof s.maximum === "number" && value > s.maximum)
      at("invalid", `must be at most ${s.maximum}`);
    if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum)
      at("invalid", "is too small");
    if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum)
      at("invalid", "is too large");
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems)
      at("invalid", "has too few items");
    if (typeof s.maxItems === "number" && value.length > s.maxItems)
      at("invalid", "has too many items");
    if (s.items !== undefined) {
      value.forEach((item, i) =>
        issues.push(...validate(schemas, s.items, item, {}, [...path, String(i)], depth + 1)),
      );
    }
  }
  if (isRecord(value)) {
    for (const key of s.required ?? []) {
      if (value[key] === undefined) {
        issues.push({ path: [...path, key], kind: "required", message: "can't be blank" });
      }
    }
    const properties: Record<string, Json> = s.properties ?? {};
    for (const [key, v] of Object.entries(value)) {
      const prop = properties[key];
      if (prop !== undefined) {
        issues.push(...validate(schemas, prop, v, {}, [...path, key], depth + 1));
      } else if (isRecord(s.additionalProperties)) {
        issues.push(...validate(schemas, s.additionalProperties, v, {}, [...path, key], depth + 1));
      }
    }
    if (options.rejectUnknown || s.additionalProperties === false) {
      const view = objectView(schemas, s);
      const allowed = view.additional !== undefined && view.additional !== false;
      if (!allowed || s.additionalProperties === false) {
        for (const key of Object.keys(value)) {
          if (!(key in view.properties) && !(key in view.branchProperties)) {
            issues.push({
              path: [...path, key],
              kind: "unknown",
              message: "is not a known attribute",
            });
          }
        }
      }
    }
  }
  return issues;
};

// ---------------------------------------------------------------------------
// Synthesis
// ---------------------------------------------------------------------------

export interface SynthContext {
  readonly now: string;
  readonly teamId: string;
  readonly teamName: string;
  /** A fresh id for nested readOnly `id` members. */
  readonly nextId: () => string;
}

const firstType = (schema: Json): string | undefined => typesOf(schema)?.find((t) => t !== "null");

const validExample = (schemas: Schemas, schema: Json): unknown => {
  for (const example of schema?.examples ??
    (schema?.example !== undefined ? [schema.example] : [])) {
    if (example !== null && validate(schemas, schema, example).length === 0) {
      return structuredClone(example);
    }
  }
  return undefined;
};

/**
 * A value for a member the response must carry but nothing stored: its
 * const, default, `null` when nullable, a team/time value by name or
 * format, an enum member, a valid example, else a value of its type.
 */
export const generate = (
  schemas: Schemas,
  schema: Json,
  key: string | undefined,
  ctx: SynthContext,
  depth = 0,
): unknown => {
  const s = resolve(schemas, schema);
  if (notSchema(s)) return null;
  if ("const" in s) return structuredClone(s.const);
  if ("default" in s) return structuredClone(s.default);
  const types = typesOf(s) ?? [];
  // Addresses the API always fills in for a ready object, nullable or not: the
  // private host of an instance or cluster endpoint, a source's ingesting host
  // (live: `s123.eu-nbg-2.betterstackdata.com`).
  if (types.includes("string") && key !== undefined) {
    if (key === "ingesting_host") return `s${ctx.nextId()}.eu-nbg-2.betterstackdata.com`;
    if (key === "hostname" || key === "host" || key === "private_hostname") {
      return `h${ctx.nextId()}.us-west-2a.mock.betterstackcloud.com`;
    }
  }
  // A port the description names (`6379`, `on port 6443`).
  if (
    key !== undefined &&
    key.endsWith("port") &&
    (types.includes("integer") || types.includes("number"))
  ) {
    const named = /`(\d{2,5})`/.exec(String(s.description ?? ""));
    if (named !== null && !isNullable(s)) return Number(named[1]);
  }
  if (isNullable(s)) return null;
  const type = firstType(s);
  if (type === "string" || type === undefined) {
    if (key === "team_id" || key === "organization_id") return key === "team_id" ? ctx.teamId : "1";
    if (key === "team_name") return ctx.teamName;
    if (s.format === "date-time") return ctx.now;
    if (s.format === "date") return ctx.now.slice(0, 10);
    if (s.format === "time-zone") return "UTC";
  }
  if (Array.isArray(s.enum)) {
    const member = s.enum.find((e: unknown) => e !== null);
    if (member !== undefined) return structuredClone(member);
  }
  // Examples of a collection or an object show objects that don't exist here (a replica among an
  // instance's `members`): a collection starts empty, an object is built from its own members.
  // Nor is an example flag (`default_user: true`) true of every object.
  // Nor does an example id name an object here.
  const example =
    type === "array" ||
    type === "boolean" ||
    s.properties ||
    (type === "string" && key !== undefined && /(^|_)id$/.test(key))
      ? undefined
      : validExample(schemas, s);
  if (example !== undefined) return example;
  if (s.allOf || s.anyOf || s.oneOf) {
    const branch = s.allOf?.[0] ?? s.anyOf?.[0] ?? s.oneOf?.[0];
    if (type === undefined && branch !== undefined)
      return generate(schemas, branch, key, ctx, depth + 1);
  }
  switch (type) {
    case "string":
      return key === "id" ? ctx.nextId() : "mock";
    case "integer":
      return typeof s.minimum === "number" ? Math.max(s.minimum, 1) : 1;
    case "number":
      return typeof s.minimum === "number" ? Math.max(s.minimum, 1) : 1;
    case "boolean":
      return false;
    case "array":
      return [];
    case "object":
      return depth > 8 ? {} : fill(schemas, s, undefined, ctx, depth + 1);
    default:
      return null;
  }
};

/**
 * The value as `schema` declares it: object keys the schema does not model
 * are dropped (unless additionalProperties allows them), and every member
 * the response must carry is synthesized when absent -- required members,
 * readOnly (computed) members, members with a default, and nullable members
 * (as `null`). An object nothing is stored for (an instance's `endpoint`) gets all
 * its members. Strict response validation in the SDK accepts the result.
 */
export const fill = (
  schemas: Schemas,
  schema: Json,
  stored: unknown,
  ctx: SynthContext,
  depth = 0,
): unknown => {
  const s = resolve(schemas, schema);
  if (notSchema(s) || depth > 24) return stored;
  if (stored === null) return stored;
  const type = firstType(s);
  const types = typesOf(s) ?? [];
  // The API stores what it is sent in its own type: "1234" sent, 1234 answered.
  if (typeof stored === "string" && !types.includes("string") && /^-?\d+(\.\d+)?$/.test(stored)) {
    if (types.includes("integer") && /^-?\d+$/.test(stored)) return Number(stored);
    if (types.includes("number")) return Number(stored);
  }
  if (
    typeof stored === "number" &&
    types.length > 0 &&
    !types.includes("number") &&
    !types.includes("integer") &&
    types.includes("string")
  ) {
    return String(stored);
  }
  // A structured value where the schema documents its JSON text (a target's `selector`).
  if (
    stored !== undefined &&
    typeof stored === "object" &&
    types.length > 0 &&
    types.every((t) => t === "string")
  ) {
    return JSON.stringify(stored);
  }
  if (Array.isArray(stored)) {
    if (s.items === undefined) return stored;
    return stored.map((item) => fill(schemas, s.items, item, ctx, depth + 1));
  }
  const isObject = type === "object" || (type === undefined && (s.properties || s.allOf));
  if (!isObject) return stored;
  if (stored !== undefined && !isRecord(stored)) return stored;
  const view = objectView(schemas, s);
  const declared = { ...view.branchProperties, ...view.properties };
  const out: Record<string, unknown> = {};
  const given = (stored ?? {}) as Record<string, unknown>;
  const open = view.additional !== undefined && view.additional !== false;
  const closed = Object.keys(declared).length > 0 || view.additional === false;
  for (const [key, value] of Object.entries(given)) {
    if (value === undefined) continue;
    // A null the schema does not allow (derived or seeded data) is left out, or synthesized when required.
    if (
      value === null &&
      key in declared &&
      !isNullable(resolve(schemas, declared[key])) &&
      resolve(schemas, declared[key])?.type !== undefined
    ) {
      continue;
    }
    if (key in declared) out[key] = fill(schemas, declared[key], value, ctx, depth + 1);
    else if (open)
      out[key] = isRecord(view.additional)
        ? fill(schemas, view.additional, value, ctx, depth + 1)
        : value;
    else if (!closed) out[key] = value;
  }
  for (const [key, prop] of Object.entries(view.properties)) {
    if (key in out) continue;
    const p = resolve(schemas, prop);
    if (notSchema(p)) continue;
    if (p.writeOnly === true && !view.required.includes(key)) continue;
    if (
      stored === undefined ||
      view.required.includes(key) ||
      p.readOnly === true ||
      "default" in p ||
      isNullable(p)
    ) {
      const value = generate(schemas, p, key, ctx, depth + 1);
      if (value !== undefined) out[key] = value;
    }
  }
  return out;
};

// ---------------------------------------------------------------------------
// Samples (the sweep's request bodies)
// ---------------------------------------------------------------------------

export interface SampleContext {
  /** Unique per call so names/slugs never collide. */
  readonly unique: string;
  /** Values for members by name (ids of parents, the team, ...). */
  readonly overrides: Record<string, unknown>;
}

/** Strings tried, in order, for a `pattern` the schema gives no example for. */
const PATTERN_CANDIDATES = ["t1", "u1", "09:00", "09:00:00", "mock@example.com", "mock", "1"];

const sampleString = (s: Json, key: string | undefined, ctx: SampleContext): string => {
  if (typeof s.pattern === "string") {
    try {
      const re = new RegExp(s.pattern, "u");
      const unique = `mock-${ctx.unique}`;
      if (re.test(unique)) return unique;
      const found = PATTERN_CANDIDATES.find((c) => re.test(c));
      if (found !== undefined) return found;
    } catch {
      // Fall through to the generic value.
    }
  }
  if (s.format === "date-time") return "2030-01-01T00:00:00Z";
  if (s.format === "date") return "2030-01-01";
  if (s.format === "time-zone") return "UTC";
  const k = key ?? "";
  if (/email/.test(k)) return `mock-${ctx.unique}@example.com`;
  if (/url|host|endpoint/.test(k)) return `https://example.com/${ctx.unique}`;
  if (/(^|_)(name|slug|title|key)$/.test(k)) return `mock-${ctx.unique}`;
  // References are numeric ids on these APIs.
  if (/(^|_)id$/.test(k)) return String(1000 + (hash(ctx.unique) % 1000));
  return `mock-${ctx.unique}`;
};

/**
 * A request value for `schema`: required members only (`full: false`), or
 * every writable member (`full: true`). Values come from `overrides` by
 * name, then const, an enum member, a valid example, the default, the
 * format, else the type.
 */
export const sample = (
  schemas: Schemas,
  schema: Json,
  full: boolean,
  ctx: SampleContext,
  key?: string,
  depth = 0,
): unknown => {
  const s = resolve(schemas, schema);
  if (notSchema(s) || depth > 10) return undefined;
  if (key !== undefined && key in ctx.overrides) return structuredClone(ctx.overrides[key]);
  if ("const" in s) return structuredClone(s.const);
  if (Array.isArray(s.enum)) {
    const member = s.enum.find((e: unknown) => e !== null);
    if (member !== undefined) return structuredClone(member);
  }
  const type = firstType(s);
  if (type !== "object" && type !== "array") {
    // The example id of another object points at nothing here.
    const reference = type === "string" && key !== undefined && /(^|_)id$/.test(key);
    const example = reference ? undefined : validExample(schemas, s);
    if (example !== undefined) {
      if (
        typeof example !== "string" ||
        key === undefined ||
        !/(^|_)(name|slug|subdomain)$/.test(key)
      )
        return example;
      const unique = `${example}-${ctx.unique}`
        .replace(/[^A-Za-z0-9_.-]/g, "-")
        .replace(/^-+|-+$/g, "");
      return (
        [unique, unique.replace(/[^A-Za-z0-9_]/g, "_")].find(
          (v) => validate(schemas, s, v).length === 0,
        ) ?? example
      );
    }
    if ("default" in s && s.default !== null) return structuredClone(s.default);
  }
  if (type === undefined && (s.anyOf || s.oneOf || s.allOf) && !s.properties) {
    const branch = (s.anyOf ?? s.oneOf ?? [])[0];
    if (branch !== undefined && !s.allOf) return sample(schemas, branch, full, ctx, key, depth + 1);
  }
  switch (type) {
    case "string":
      return sampleString(s, key, ctx);
    case "integer":
    case "number": {
      if (typeof s.minimum === "number") return s.minimum;
      if (typeof s.maximum === "number" && s.maximum < 1) return s.maximum;
      return 1;
    }
    case "boolean":
      return true;
    case "array": {
      if (!full && !(typeof s.minItems === "number" && s.minItems > 0)) return [];
      const item = sample(schemas, s.items ?? {}, full, ctx, undefined, depth + 1);
      return item === undefined ? [] : [item];
    }
    default: {
      const view = objectView(schemas, s);
      const out: Record<string, unknown> = {};
      const keys = full
        ? Object.keys(view.properties)
        : [...view.required, ...firstBranchRequired(schemas, s)];
      for (const k of keys) {
        const prop = view.properties[k] ?? view.branchProperties[k];
        if (prop === undefined) continue;
        // The first branch can narrow a member (`ssh_keys`: at least one).
        const p = { ...resolve(schemas, prop), ...firstBranch(schemas, s)?.properties[k] };
        if (p?.readOnly === true) continue;
        const value = sample(schemas, p, full, ctx, k, depth + 1);
        if (value !== undefined) out[k] = value;
      }
      if (Object.keys(view.properties).length === 0 && isRecord(view.additional) && full) {
        out[`key_${ctx.unique}`] = sample(
          schemas,
          view.additional,
          full,
          ctx,
          undefined,
          depth + 1,
        );
      }
      return out;
    }
  }
};

const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

/**
 * A full sample that breaks a cross-member rule (`not`, `if`/`then`, two
 * members that exclude each other) is repaired by dropping optional members
 * while that lowers the number of issues.
 */
export const repairSample = (
  schemas: Schemas,
  schema: Json,
  value: Record<string, unknown>,
): Record<string, unknown> => {
  const required = new Set(objectView(schemas, schema).required);
  let current = { ...value };
  let issues = validate(schemas, schema, current).length;
  while (issues > 0) {
    let best: { next: Record<string, unknown>; issues: number } | undefined;
    for (const key of Object.keys(current)) {
      if (required.has(key)) continue;
      const { [key]: _dropped, ...next } = current;
      const n = validate(schemas, schema, next).length;
      if (n < issues && (best === undefined || n < best.issues)) best = { next, issues: n };
    }
    if (best === undefined) break;
    current = best.next;
    issues = best.issues;
  }
  return current;
};

/** The required members of the first anyOf/oneOf branch (an object needs one branch to hold). */
const firstBranchRequired = (schemas: Schemas, schema: Json): string[] =>
  firstBranch(schemas, schema)?.required ?? [];

const firstBranch = (schemas: Schemas, schema: Json): ObjectView | undefined => {
  const branch = schema.anyOf?.[0] ?? schema.oneOf?.[0];
  return branch === undefined ? undefined : objectView(schemas, branch);
};
