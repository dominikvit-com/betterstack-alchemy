/**
 * The API documents, as every consumer reads them: Better Stack's document (or ours, for the data
 * plane), fixed by `spec/patches/openapi/<api>/*.json` in name order, with the extensions the SDK
 * converter and the mock work from added:
 *
 * - `x-response-envelope`, `x-pagination`: read off the response schemas (`envelope.ts`);
 * - `x-error-codes` (Cloud): read off the error descriptions (`cloud-errors.ts`);
 * - `x-wait` (Cloud): when an asynchronous change has finished, which only the Terraform provider
 *   knows (`spec/manual/source/terraform-dump.json`).
 *
 * The files in `spec/openapi/` stay exactly as published.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { APIS, type ApiEntry } from "../sdk/apis.ts";
import { cloudErrorCodes } from "./cloud-errors.ts";
import { envelopeOf, paginationOf } from "./envelope.ts";
import { applyPatch } from "./json-patch.ts";
import { HTTP_METHODS, loadDump, normPath, readJson, root, wiresOf } from "./lib.ts";

type Json = any;

/** The documents Better Stack publishes; the data plane (`ingest`, `heartbeat`) is ours. */
const isOfficial = (api: ApiEntry) => api.spec.startsWith("spec/openapi/");

const operationsOf = (doc: Json): { method: string; path: string; op: Json }[] =>
  Object.entries<Json>(doc.paths ?? {}).flatMap(([route, item]) =>
    HTTP_METHODS.filter((m) => item?.[m]?.operationId).map((m) => ({
      method: m.toUpperCase(),
      path: route,
      op: item[m],
    })),
  );

const addWaits = (doc: Json) => {
  const byKey = new Map(
    operationsOf(doc).map((o) => [`${o.method} ${normPath(o.path)}`, o.op] as const),
  );
  for (const db of loadDump().bindings) {
    const b = db.binding;
    if (!b.BaseURL.endsWith(".betterstackcloud.com")) continue;
    for (const w of wiresOf(b)) {
      const inPlace = w.change
        ? (db.inPlaceParsed ?? []).find((p) => p.field === w.change!.Field)
        : undefined;
      const wait = w.change
        ? w.slot.startsWith("set:")
          ? inPlace?.wait
          : inPlace?.unsetWait
        : db.waitsParsed?.[w.slot];
      const op = byKey.get(`${w.ep.Method} ${normPath(w.ep.Path)}`);
      if (wait && op) op["x-wait"] = wait;
    }
  }
};

/** One API's document, patched and annotated. A fresh copy every call. */
export const loadDocument = (api: ApiEntry): { doc: Json; patches: number } => {
  const doc = readJson(path.join(root, api.spec));
  const dir = path.join(root, "spec/patches/openapi", api.name);
  let patches = 0;
  for (const file of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
    if (!file.endsWith(".json")) continue;
    const where = `spec/patches/openapi/${api.name}/${file}`;
    const parsed = readJson(path.join(dir, file));
    if (typeof parsed.description !== "string" || !Array.isArray(parsed.patches))
      throw new Error(`${where}: expected { description, patches }`);
    try {
      applyPatch(doc, parsed.patches);
    } catch (cause) {
      throw new Error(`${where}: ${String(cause)}`, { cause });
    }
    patches += parsed.patches.length;
  }
  if (!isOfficial(api)) return { doc, patches };
  for (const { op } of operationsOf(doc)) {
    const envelope = envelopeOf(doc, op);
    if (envelope !== undefined) op["x-response-envelope"] ??= envelope;
    const pagination = paginationOf(doc, op);
    if (pagination !== undefined) op["x-pagination"] ??= pagination;
  }
  if (api.name === "cloud") {
    doc["x-error-codes"] = cloudErrorCodes(doc);
    addWaits(doc);
  }
  return { doc, patches };
};

export const loadDocumentOf = (name: ApiEntry["name"]): Json =>
  loadDocument(APIS.find((a) => a.name === name)!).doc;
