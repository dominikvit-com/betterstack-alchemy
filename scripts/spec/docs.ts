/**
 * Better Stack's human API reference pages (mirrored by fetch-docs.ts) parsed into structured
 * operations, and turned into JSON Schema in the official documents' dialect.
 *
 * Page grammar (every Cloud and account reference page):
 *
 *   # <title>
 *   <summary paragraphs>
 *   [endpoint] method = "…" base_url = "…" path = "…"
 *     [[path_param]] / [[query_param]] / [[body_param]] / [[header]]  name, type, required, default, description
 *   [/endpoint]
 *   [info] … [/info]                              (free text, optional)
 *   [responses] [[response]] status, description, body = '''<json example>''' [/responses]
 *   [params] title = "Response attributes" [[param]] name, type, description [/params]
 *
 * Nested names are dotted: `lock.reason`, `ip_addresses[].ip`, `cloudflare_records[].ttl`.
 * Types: string, integer, number, boolean, datetime, object, array, `array of strings|objects`,
 * each optionally `… or null`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { root } from "./lib.ts";

export const docsDir = path.join(root, "spec/manual/source/docs");

export interface DocParam {
  name: string;
  type: string;
  required: boolean;
  default?: string;
  description: string;
}

export interface DocResponse {
  status: number;
  description: string;
  body?: string;
}

export interface DocOp {
  api: "cloud" | "account";
  group: string;
  page: string;
  url: string;
  file: string;
  title: string;
  summary: string;
  info: string[];
  method: string;
  baseUrl: string;
  path: string;
  pathParams: DocParam[];
  queryParams: DocParam[];
  bodyParams: DocParam[];
  responses: DocResponse[];
  attributes: DocParam[];
}

const unquote = (v: string) => {
  const t = v.trim();
  if (t.startsWith('"')) return JSON.parse(t) as string;
  return t;
};

/** Parse `key = value` lines of one `[[block]]` (values are TOML basic strings or '''…'''). */
const parseFields = (lines: string[]): Record<string, string> => {
  const out: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const m = /^([a-z_]+) = (.*)$/.exec(lines[i]!);
    if (!m) continue;
    const [, key, rest] = m;
    if (rest!.startsWith("'''")) {
      const buf: string[] = [];
      let first = rest!.slice(3);
      if (first.endsWith("'''")) {
        out[key!] = first.slice(0, -3);
        continue;
      }
      if (first) buf.push(first);
      for (i++; i < lines.length && !lines[i]!.endsWith("'''"); i++) buf.push(lines[i]!);
      if (i < lines.length) {
        const last = lines[i]!.slice(0, -3);
        if (last) buf.push(last);
      }
      out[key!] = buf.join("\n");
    } else {
      out[key!] = unquote(rest!);
    }
  }
  return out;
};

/** Split a section into `[[name]]` blocks. */
const blocks = (lines: string[]): { kind: string; fields: Record<string, string> }[] => {
  let cur: { kind: string; lines: string[] } = { kind: "", lines: [] };
  const out = [cur];
  for (const l of lines) {
    const m = /^\[\[([a-z_]+)\]\]$/.exec(l);
    if (m) {
      cur = { kind: m[1]!, lines: [] };
      out.push(cur);
    } else cur.lines.push(l);
  }
  return out.map((b) => ({ kind: b.kind, fields: parseFields(b.lines) }));
};

const section = (lines: string[], name: string): string[] | undefined => {
  const start = lines.indexOf(`[${name}]`);
  if (start < 0) return undefined;
  const end = lines.indexOf(`[/${name}]`, start);
  return lines.slice(start + 1, end < 0 ? undefined : end);
};

const toParam = (f: Record<string, string>): DocParam => ({
  name: f.name ?? "",
  type: f.type ?? "string",
  required: f.required === "true",
  ...(f.default !== undefined ? { default: f.default } : {}),
  description: (f.description ?? "").trim(),
});

export const parsePage = (
  text: string,
  meta: { api: "cloud" | "account"; group: string; page: string; url: string; file: string },
): DocOp | undefined => {
  const lines = text.split("\n");
  if (!lines[0]?.startsWith("# ") || !lines.includes("[endpoint]")) return undefined;
  const title = lines[0].slice(2).trim();
  const firstBlock = lines.findIndex((l, i) => i > 0 && /^\[[a-z]/.test(l));
  const summary = lines.slice(1, firstBlock).join("\n").trim();
  const ep = section(lines, "endpoint")!;
  const epBlocks = blocks(ep);
  const head = epBlocks[0]!.fields;
  const byKind = (k: string) => epBlocks.filter((b) => b.kind === k).map((b) => toParam(b.fields));
  const responses: DocResponse[] = blocks(section(lines, "responses") ?? [])
    .filter((b) => b.kind === "response")
    .map((b) => ({
      status: Number(b.fields.status),
      description: (b.fields.description ?? "").trim(),
      ...(b.fields.body !== undefined ? { body: b.fields.body } : {}),
    }));
  const attributes = blocks(section(lines, "params") ?? [])
    .filter((b) => b.kind === "param")
    .map((b) => toParam(b.fields));
  const info: string[] = [];
  for (let i = lines.indexOf("[info]"); i >= 0; i = lines.indexOf("[info]", i + 1)) {
    const end = lines.indexOf("[/info]", i);
    info.push(
      lines
        .slice(i + 1, end)
        .join("\n")
        .trim(),
    );
  }
  return {
    ...meta,
    title,
    summary,
    info,
    method: head.method!,
    baseUrl: head.base_url!,
    path: head.path!,
    pathParams: byKind("path_param"),
    queryParams: byKind("query_param"),
    bodyParams: byKind("body_param"),
    responses,
    attributes,
  };
};

/** Every parsed reference page, in manifest order (sorted by group/page). */
export const loadDocs = (): { ops: DocOp[]; noReference: string[] } => {
  const manifestPath = path.join(docsDir, "manifest.json");
  if (!fs.existsSync(manifestPath))
    throw new Error(`${manifestPath} missing -- run: bun scripts/spec/fetch-docs.ts`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const ops: DocOp[] = [];
  const noReference: string[] = [];
  for (const p of manifest.pages) {
    if (p.obtained === "no-reference") {
      noReference.push(p.url);
      continue;
    }
    if (!p.file.endsWith(".md")) continue;
    const text = fs.readFileSync(path.join(docsDir, p.file), "utf8");
    const op = parsePage(text, {
      api: p.api,
      group: p.group,
      page: p.page,
      url: p.url,
      file: p.file,
    });
    if (!op) throw new Error(`${p.file}: not a reference page`);
    ops.push(op);
  }
  return { ops, noReference };
};

// ---------------------------------------------------------------------------
// Docs types -> JSON Schema
// ---------------------------------------------------------------------------

/** `Possible values: `a`, `b`.` / `One of `a`, `b`` in a description. */
export const enumOf = (description: string): string[] | undefined => {
  const m = /Possible values: ((?:`[^`]+`(?:, | or | and )?)+)/.exec(description);
  if (!m) return undefined;
  return [...m[1]!.matchAll(/`([^`]+)`/g)].map((x) => x[1]!);
};

export const baseTypeSchema = (type: string): { schema: any; nullable: boolean } => {
  let t = type.trim();
  const nullable = t.endsWith(" or null");
  if (nullable) t = t.slice(0, -" or null".length);
  const scalar: Record<string, any> = {
    string: { type: "string" },
    integer: { type: "integer", format: "int64" },
    number: { type: "number" },
    boolean: { type: "boolean" },
    datetime: { type: "string", format: "date-time" },
    object: { type: "object" },
    array: { type: "array" },
    "array of strings": { type: "array", items: { type: "string" } },
    "array of objects": { type: "array", items: { type: "object" } },
    "array of integers": { type: "array", items: { type: "integer", format: "int64" } },
  };
  const schema = scalar[t];
  if (!schema) throw new Error(`docs type ${type}`);
  return { schema: structuredClone(schema), nullable };
};

export const nullableSchema = (s: any): any => {
  if (s.type === undefined) return s;
  const types = Array.isArray(s.type) ? s.type : [s.type];
  const out = { ...s, type: types.includes("null") ? types : [...types, "null"] };
  if (out.enum && !out.enum.includes(null)) out.enum = [...out.enum, null];
  return out;
};

export interface SchemaOpts {
  /** Mark a top-level or nested field as a secret (x-sensitive). */
  sensitive?: (dotted: string) => boolean;
  mode: "input" | "output";
  /** The page's example body for this object: decides whether a dot nests or is part of a key. */
  example?: unknown;
}

/** The value at a docs path (`a.b`, `a[].b`, first array element) in an example, or undefined. */
const atExample = (example: unknown, dotted: string): unknown => {
  let v: any = example;
  if (!dotted) return v;
  for (const seg of dotted.split(".")) {
    const isArray = seg.endsWith("[]");
    v = v?.[isArray ? seg.slice(0, -2) : seg];
    if (isArray) v = Array.isArray(v) ? v[0] : undefined;
    if (v === undefined) return undefined;
  }
  return v;
};

/** Build an object schema from dotted docs params (`a`, `a.b`, `a[].b`). */
export const objectFromParams = (params: DocParam[], opts: SchemaOpts): any => {
  const rootSchema: any = { type: "object", properties: {} as Record<string, any> };
  const required: Record<string, string[]> = {};
  const containerOf = (parentPath: string): any => {
    // Walk to the object schema that holds the children of `parentPath`.
    let node = rootSchema;
    if (!parentPath) return node;
    for (const seg of parentPath.split(".")) {
      const isArray = seg.endsWith("[]");
      const key = isArray ? seg.slice(0, -2) : seg;
      let child = node.properties[key];
      if (!child) {
        child = isArray
          ? { type: "array", items: { type: "object", properties: {} } }
          : { type: "object", properties: {} };
        node.properties[key] = child;
      }
      const target = isArray ? itemsOf(child) : objectOf(child);
      node = target;
    }
    return node;
  };
  // A dot nests (`lock.reason`, `endpoints.private.network_id`) unless the example body shows it is
  // part of a literal key (Kafka's client `properties` map: `properties.sasl.password` is the key
  // `sasl.password` under `properties`).
  const declared = new Set(params.map((p) => p.name));
  for (const p of params) {
    let parent = p.name.includes(".") ? p.name.slice(0, p.name.lastIndexOf(".")) : "";
    for (const d of declared) {
      if (!p.name.startsWith(`${d}.`) || d.length >= parent.length) continue;
      const rest = p.name.slice(d.length + 1);
      const holderExample = atExample(opts.example, d);
      if (holderExample && typeof holderExample === "object" && rest in holderExample) parent = d;
    }
    const key = parent ? p.name.slice(parent.length + 1) : p.name;
    const holder = containerOf(parent);
    const { schema, nullable } = baseTypeSchema(p.type);
    const e = enumOf(p.description);
    if (e) {
      if (schema.type === "array") schema.items = { ...schema.items, enum: e };
      else if (schema.type === "string") schema.enum = e;
    }
    const existing = holder.properties[key];
    let s: any = {
      ...schema,
      ...(existing?.properties ? { properties: existing.properties } : {}),
    };
    if (existing?.items?.properties && s.type === "array")
      s.items = { ...s.items, properties: existing.items.properties };
    if (p.description) s.description = p.description;
    if (opts.sensitive?.(p.name)) s["x-sensitive"] = true;
    if (opts.mode === "input" && p.default !== undefined) s["x-docs-default"] = p.default;
    if (nullable) s = nullableSchema(s);
    holder.properties[key] = s;
    if (opts.mode === "input" && p.required) (required[parent] ??= []).push(key);
  }
  for (const [parent, keys] of Object.entries(required)) {
    const holder = containerOf(parent);
    holder.required = [...new Set(keys)];
  }
  return rootSchema;
};

const objectOf = (s: any) => {
  s.properties ??= {};
  return s;
};
const itemsOf = (s: any) => {
  s.items ??= { type: "object" };
  if (typeof s.items.type === "string" && s.items.type !== "object") s.items = { type: "object" };
  s.items.properties ??= {};
  return s.items;
};

/** The first documented 2xx response. */
export const successOf = (op: DocOp) => op.responses.find((r) => r.status >= 200 && r.status < 300);

/** Parse a response example body (JSON), or undefined. */
export const exampleOf = (r: DocResponse | undefined): any => {
  if (!r?.body) return undefined;
  try {
    return JSON.parse(r.body);
  } catch {
    return undefined;
  }
};

/** Error codes named in response descriptions and examples: `code` `x` / "the code `x`" / "code": "x". */
export const errorCodesOf = (
  op: DocOp,
): { status: number; code: string; description: string }[] => {
  const out: { status: number; code: string; description: string }[] = [];
  for (const r of op.responses) {
    if (r.status < 400) continue;
    const codes = new Set<string>();
    for (const m of r.description.matchAll(
      /(?:code(?:s)?(?: is)?|with the code|returns(?: the code)?) `([a-z][a-z0-9_]+)`/g,
    ))
      codes.add(m[1]!);
    for (const m of r.description.matchAll(/`([a-z][a-z0-9_]+)`(?:,? or `([a-z][a-z0-9_]+)`)?/g)) {
      // Only backticked words the sentence calls a code.
      const before = r.description.slice(Math.max(0, m.index! - 40), m.index!);
      if (/code[s]?(?: is)?\s*$|code `?$|the code\s*$/.test(before)) {
        codes.add(m[1]!);
        if (m[2]) codes.add(m[2]);
      }
    }
    // A list of codes by condition: "`server_destroyed` for a deleted server and `server_rescaling`
    // while it's rescaling".
    if (/error code/.test(r.description))
      for (const m of r.description.matchAll(/`([a-z]+_[a-z0-9_]+)` (?:while|for) /g))
        codes.add(m[1]!);
    // `details` is the error's detail member, named next to a code ("the code is `x`, and `details` ...").
    codes.delete("details");
    const ex = exampleOf(r);
    if (ex?.error?.code) codes.add(ex.error.code);
    for (const c of codes) out.push({ status: r.status, code: c, description: r.description });
  }
  return out;
};
