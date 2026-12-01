#!/usr/bin/env bun
/**
 * live-check -- read-only grounding of spec/manual/cloud.json against the real Cloud API.
 *
 * Calls every Cloud GET operation that needs no path parameter (lists and reference data), with
 * BETTERSTACK_API_TOKEN, in one zone, and checks each answer against the document: the documented
 * success status, and every key of the body (and of each list item, one level down) declared by
 * the response schema -- what the SDK's strict decoding needs. GET only; never writes.
 *
 *   BETTERSTACK_API_TOKEN=... BETTERSTACK_AVAILABILITY_ZONE=us-west-2a bun scripts/spec/live-check.ts
 *
 * Prints one line per operation; never prints the token or response values, only key names.
 */
import * as path from "node:path";
import { readJson, root } from "./lib.ts";

const token = process.env.BETTERSTACK_API_TOKEN;
if (!token) throw new Error("BETTERSTACK_API_TOKEN is not set");
const zone = process.env.BETTERSTACK_AVAILABILITY_ZONE ?? "us-west-2a";
const doc = readJson(path.join(root, "spec/manual/cloud.json"));
const schemas: Record<string, any> = doc.components.schemas;

const resolve = (s: any): any => {
  for (let i = 0; i < 16 && s?.$ref; i++) s = schemas[String(s.$ref).split("/").pop()!];
  return s;
};

/** Keys of `value` the schema doesn't declare, one level into arrays/objects. */
const undeclared = (value: any, schema: any, where: string, out: string[]) => {
  const s = resolve(schema);
  if (!s || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    if (s.items && value.length) undeclared(value[0], s.items, `${where}[]`, out);
    return;
  }
  if (!s.properties || s.additionalProperties) return;
  for (const k of Object.keys(value)) {
    if (!(k in s.properties)) out.push(`${where}.${k}`);
    else if (where.split(".").length < 3)
      undeclared(value[k], s.properties[k], `${where}.${k}`, out);
  }
};

const ops: { id: string; path: string; op: any }[] = [];
for (const [p, item] of Object.entries<any>(doc.paths))
  if (item.get && !p.includes("{")) ops.push({ id: item.get.operationId, path: p, op: item.get });
ops.sort((a, b) => a.id.localeCompare(b.id));

let failures = 0;
for (const { id, path: p, op } of ops) {
  const res = await fetch(`https://${zone}.betterstackcloud.com${p}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await res.text();
  const expected = Object.keys(op.responses).find((c) => c.startsWith("2"))!;
  let body: any;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  const schema = op.responses[expected]?.content?.["application/json"]?.schema;
  const extra: string[] = [];
  if (body !== undefined && schema) undeclared(body, schema, "$", extra);
  const ok = String(res.status) === expected && extra.length === 0;
  if (!ok) failures++;
  const size = Array.isArray(body?.data) ? ` items=${body.data.length}` : "";
  const src = (op["x-source"] ?? []).join("+");
  console.log(
    `${ok ? "ok  " : "FAIL"} ${id} GET ${p} -> ${res.status} (expected ${expected})${size} [${src}]${extra.length ? ` undeclared: ${extra.join(", ")}` : ""}${String(res.status) !== expected && body?.error ? ` error: ${JSON.stringify(body.error).slice(0, 160)}` : ""}`,
  );
}
console.log(`${ops.length} operations, ${failures} failing`);
