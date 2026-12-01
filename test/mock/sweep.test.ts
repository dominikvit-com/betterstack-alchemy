/**
 * The sweep: every resource in `spec/catalog.json`, create -> get -> list
 * -> update -> delete -> get (NotFound) through the SDK operations the
 * catalog names, with bodies synthesized from the request schemas (required
 * members, then every member), against the mock under strict response
 * validation (every answer must decode through the generated schemas, and
 * what create sent must read back under the same name).
 *
 * A failure is a mock bug (fix the mock) or a spec/SDK inconsistency: those
 * are listed in KNOWN with the reason, and the test fails when the list is
 * stale in either direction.
 */
import { expect, it } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import { loadSources } from "./bindings.ts";
import { loadModels } from "./model.ts";
import { objectView } from "./schema.ts";
import { camel } from "./spec.ts";
import { catalogResources, MODULES, sweepExtras, sweepResource } from "./sweep.ts";

const options = { tags: ["unit", "provider:betterstack:mock", "sweep"], timeout: 60_000 };

/** `typeId` -> failures (`[pass] step operationId`) that are spec/SDK inconsistencies, with why. */
const KNOWN: Record<string, Record<string, string>> = {};

for (const resource of catalogResources()) {
  it.live(
    `sweep ${resource.typeId}`,
    () =>
      Effect.gen(function* () {
        const failures = yield* sweepResource(resource);
        const got = failures.map((f) => `[${f.pass}] ${f.step} ${f.operationId}`);
        const known = Object.keys(KNOWN[resource.typeId] ?? {});
        const unexpected = failures.filter(
          (f) => !known.includes(`[${f.pass}] ${f.step} ${f.operationId}`),
        );
        expect(
          unexpected.map(
            (f) =>
              `[${f.pass}] ${f.step} ${f.operationId}: ${f.error} -- sent ${JSON.stringify(f.sent)}`,
          ),
        ).toEqual([]);
        expect(known.filter((k) => !got.includes(k))).toEqual([]);
      }),
    options,
  );
}

/**
 * Fields the catalog (from the Terraform bindings) sends that the request
 * schema does not declare: with `rejectUnknownFields` the mock refuses them,
 * so a resource built on the catalog fails offline until the spec is patched.
 */
const KNOWN_FIELD_GAPS: ReadonlyArray<string> = [];

it(
  "every field the catalog sends is declared by the operation's request schema",
  () => {
    const gaps: string[] = [];
    const models = loadModels();
    for (const r of loadSources().catalog) {
      const api = models.get(r.api)!;
      for (const [slot, fields] of [
        ["create", r.createFields],
        ["update", r.updateFields],
      ] as const) {
        const op = api.doc.operations.find((o) => o.operationId === r.operations[slot]);
        if (op?.requestSchema === undefined) continue;
        const view = objectView(api.doc.schemas, op.requestSchema);
        for (const field of fields) {
          if (field in view.properties || field in view.branchProperties) continue;
          if (op.vars.includes(field) || (r.pathParams as string[]).includes(field)) continue;
          gaps.push(`${r.typeId} ${op.operationId}: ${field}`);
        }
      }
    }
    expect(gaps).toEqual(KNOWN_FIELD_GAPS);
  },
  { tags: ["unit", "provider:betterstack:mock"], timeout: 30_000 },
);

it(
  "every operationId of every document is a generated SDK operation",
  () => {
    const missing: string[] = [];
    for (const [name, api] of loadModels()) {
      const module = MODULES[name];
      for (const op of api.doc.operations) {
        if (typeof module[camel(op.operationId)] !== "function")
          missing.push(`${name}:${op.operationId}`);
      }
    }
    expect(missing).toEqual([]);
  },
  { tags: ["unit", "provider:betterstack:mock"], timeout: 30_000 },
);

/** `typeId` -> extra operations failing for a spec/SDK reason, with why. */
const KNOWN_EXTRAS: Record<string, Record<string, string>> = {};

for (const resource of catalogResources()) {
  if (!(resource.extraOperations as unknown[] | undefined)?.length) continue;
  it.live(
    `extra operations ${resource.typeId}`,
    () =>
      Effect.gen(function* () {
        const failures = yield* sweepExtras(resource);
        const known = Object.keys(KNOWN_EXTRAS[resource.typeId] ?? {});
        expect(
          failures
            .filter((f) => !known.includes(f.operationId))
            .map((f) => `${f.step} ${f.operationId}: ${f.error} -- sent ${JSON.stringify(f.sent)}`),
        ).toEqual([]);
      }),
    options,
  );
}
