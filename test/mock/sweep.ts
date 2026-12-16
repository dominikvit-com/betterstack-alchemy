/**
 * The sweep: for one catalog resource, drive create -> get -> list (find
 * it) -> update -> delete -> get (NotFound) through the SDK operations the
 * catalog names, with bodies synthesized from the request schemas (required
 * members only, then every member), against the mock under strict response
 * validation. It cross-checks spec <-> generated SDK <-> mock.
 *
 * Returns every step that failed, in a stable one-line form, so the test can
 * compare it with the known spec/SDK inconsistencies.
 */
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as Account from "../../src/sdk/services/account.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import * as Errors from "../../src/sdk/services/errors.ts";
import * as Heartbeat from "../../src/sdk/services/heartbeat.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import * as Ingest from "../../src/sdk/services/ingest.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { loadSources, type CatalogResource } from "./bindings.ts";
import { freshTenant } from "./harness.ts";
import { APPLIED_TO_WORKERS } from "./live-rules.ts";
import { loadModels } from "./model.ts";
import { objectView, repairSample, sample, validate } from "./schema.ts";
import { camel, resolve, schemaAt, type ApiName, type Json, type OperationSpec } from "./spec.ts";

export const MODULES: Record<ApiName, Record<string, any>> = {
  incidents: Incidents,
  telemetry: Telemetry,
  errors: Errors,
  cloud: Cloud,
  account: Account,
  ingest: Ingest,
  heartbeat: Heartbeat,
};

export interface StepFailure {
  readonly pass: "required" | "full";
  readonly step: string;
  readonly operationId: string;
  readonly sent: unknown;
  readonly error: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** snake_case wire value -> the SDK's camelCase input, schema-aware (map keys stay). */
export const toInput = (schemas: Record<string, Json>, schema: Json, value: unknown): unknown => {
  const s = resolve(schemas, schema);
  if (Array.isArray(value)) return value.map((v) => toInput(schemas, s?.items, v));
  if (!isRecord(value)) return value;
  const view = objectView(schemas, s ?? {});
  const declared = { ...view.branchProperties, ...view.properties };
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (key in declared) out[camel(key)] = toInput(schemas, declared[key], v);
    else out[key] = toInput(schemas, view.additional === true ? undefined : view.additional, v);
  }
  return out;
};

const describe = (error: unknown): string => {
  const e = error as any;
  const tag = e?._tag ?? e?.name ?? "Error";
  const cause = e?.cause?.message ?? e?.cause?.toString?.();
  const message = e?.message ?? String(error);
  const body = e?.body !== undefined ? ` body=${JSON.stringify(e.body)}` : "";
  return `${tag}: ${message}${cause && cause !== message ? ` (${cause})` : ""}${body}`.slice(
    0,
    900,
  );
};

export const catalogResources = (): CatalogResource[] => loadSources().catalog;

export const opOf = (
  api: ApiName,
  operationId: string | null | undefined,
): OperationSpec | undefined =>
  operationId == null
    ? undefined
    : loadModels()
        .get(api)
        ?.doc.operations.find((o) => o.operationId === operationId);

let unique = 0;

const plain = (v: unknown): unknown => {
  if (Redacted.isRedacted(v)) return Redacted.value(v as Redacted.Redacted<unknown>);
  if (Array.isArray(v)) return v.map(plain);
  if (isRecord(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
};

/** `sent` is contained in `got` (objects: every sent key; scalars: equal up to number/string). */
const contains = (sent: unknown, got: unknown): boolean => {
  if (Array.isArray(sent)) {
    return (
      Array.isArray(got) && sent.length === got.length && sent.every((s, i) => contains(s, got[i]))
    );
  }
  if (isRecord(sent)) {
    return isRecord(got) && Object.entries(sent).every(([k, v]) => contains(v, got[k]));
  }
  if (typeof sent === "number" || typeof got === "number") return String(sent) === String(got);
  return sent === got;
};

/** Members create sent that the read declares, but answers differently. */
const roundTrip = (
  schemas: Record<string, Json>,
  read: OperationSpec,
  body: Record<string, unknown>,
  got: Record<string, unknown>,
  writeOnly: ReadonlySet<string>,
): string[] => {
  const env = read.envelope;
  const resource = env?.item_path?.length
    ? schemaAt(schemas, read.responseSchema, env.item_path)
    : read.responseSchema;
  const attrs = env?.attributes_path?.length
    ? schemaAt(schemas, resource, env.attributes_path)
    : resource;
  const declared = objectView(schemas, attrs ?? {}).properties;
  const out: string[] = [];
  for (const [key, value] of Object.entries(body)) {
    if (!(key in declared) || writeOnly.has(key) || value === null) continue;
    const sent = plain(toInput(schemas, declared[key], value));
    const answered = plain(got[camel(key)]);
    if (!contains(sent, answered)) {
      out.push(
        `${key}: sent ${JSON.stringify(sent)}, read ${JSON.stringify(answered)} as ${camel(key)}`,
      );
    }
  }
  return out;
};

/**
 * Children a parent's create takes inline (a load balancer's `services`). The resources leave
 * them to the child resources, so the mock makes none from them.
 */
const INLINE_CHILDREN = ["buckets", "node_pools", "services", "targets", "topics"];

/** Run the sweep for one resource; [] when every step passed. */
export const sweepResource = (resource: CatalogResource) =>
  Effect.gen(function* () {
    const { run, tenant } = freshTenant(`sweep-${resource.name}`);
    // The sweep checks the documents' own constraints; the prose-only rules
    // (`semantics.ts`) need values no schema example gives, and have unit tests.
    tenant.configure({ polls: 0, semanticValidation: false });
    const failures: StepFailure[] = [];
    for (const pass of ["required", "full"] as const) {
      yield* sweepPass(resource, pass, run, tenant, failures);
    }
    return failures;
  });

const sweepPass = (
  resource: CatalogResource,
  pass: "required" | "full",
  run: <A, E, R>(e: Effect.Effect<A, E, R>) => Effect.Effect<A, E, never>,
  tenant: ReturnType<typeof freshTenant>["tenant"],
  failures: StepFailure[],
) =>
  Effect.gen(function* () {
    const api = resource.api;
    const mod = MODULES[api];
    const model = loadModels().get(api)!;
    const schemas = model.doc.schemas;
    const full = pass === "full";
    const tag = `${++unique}`;

    const call = (step: string, op: OperationSpec, input: Record<string, unknown>) =>
      Effect.gen(function* () {
        const fn = mod[camel(op.operationId)];
        if (typeof fn !== "function") {
          failures.push({
            pass,
            step,
            operationId: op.operationId,
            sent: input,
            error: `SDK has no ${camel(op.operationId)}`,
          });
          return undefined;
        }
        const result = yield* Effect.result(run(fn(input) as Effect.Effect<unknown, unknown>));
        if (result._tag === "Failure") {
          failures.push({
            pass,
            step,
            operationId: op.operationId,
            sent: input,
            error: describe(result.failure),
          });
          return undefined;
        }
        return result.success as any;
      });

    /** Path/query inputs for an operation: path vars from `vars`, required query params sampled. */
    const paramsFor = (op: OperationSpec, vars: Record<string, string>) => {
      const input: Record<string, unknown> = {};
      for (const p of op.parameters) {
        if (p.in === "path") {
          input[camel(p.name)] =
            vars[p.name] ??
            (op.segments[op.segments.length - 1] === `{${p.name}}` || p.name === "id"
              ? vars.id
              : sample(schemas, p.schema, false, { unique: tag, overrides: {} }, p.name));
        } else if (p.in === "query" && p.required) {
          input[camel(p.name)] =
            vars[p.name] ??
            sample(schemas, p.schema, false, { unique: tag, overrides: {} }, p.name);
        }
      }
      return input;
    };

    /** Create a parent through its own catalog entry; its id. */
    const ensureParent = (typeId: string): Effect.Effect<string | undefined> =>
      Effect.gen(function* () {
        const parent = catalogResources().find((r) => r.typeId === typeId);
        if (parent === undefined) return undefined;
        const create = opOf(parent.api, parent.operations.create);
        if (create === undefined) return undefined;
        const vars: Record<string, string> = {};
        for (const v of create.vars) {
          const grand = parent.parents.find((p: Json) => p.field === v && p.via === "path")?.target;
          if (grand) vars[v] = (yield* ensureParent(grand)) ?? "missing";
        }
        const body = sample(
          schemas,
          create.requestSchema ?? {},
          false,
          { unique: `${tag}p`, overrides: { team_id: "t1" } },
          undefined,
        ) as Record<string, unknown>;
        const out = yield* call(`parent ${parent.name}`, create, {
          ...paramsFor(create, vars),
          ...(toInput(schemas, create.requestSchema, body) as object),
        });
        if (out === undefined) return undefined;
        const store = loadModels().get(parent.api)!.resources.get(create.resource)!;
        return String(out[camel(store.idKey)] ?? out.id);
      });

    const create = opOf(api, resource.operations.create);
    const read = opOf(api, resource.operations.read);
    const list = opOf(api, resource.operations.list);
    const update = opOf(api, resource.operations.update);
    const del = opOf(api, resource.operations.delete);
    const anyOp = create ?? read ?? update;
    const store = anyOp ? model.resources.get(anyOp.resource) : undefined;
    const idKey = store?.idKey ?? "id";

    // Parent path variables.
    const vars: Record<string, string> = {};
    for (const p of resource.parents) {
      if (p.via !== "path" || !p.target) continue;
      const id = yield* ensureParent(p.target);
      if (id !== undefined) vars[p.field] = id;
    }

    // Create (or seed a take-over resource).
    let id: string | undefined;
    let createBody: Record<string, unknown> = {};
    if (create !== undefined) {
      createBody = sample(schemas, create.requestSchema ?? {}, full, {
        unique: tag,
        overrides: { team_id: "t1" },
      }) as Record<string, unknown>;
      if (full) createBody = repairSample(schemas, create.requestSchema ?? {}, createBody);
      // Objects the body references (a release's application): real ones, created first.
      const declared = objectView(schemas, create.requestSchema ?? {}).properties;
      for (const ref of (resource.references as Json[] | undefined) ?? []) {
        if (
          ref.via !== "body" ||
          !(ref.field in declared) ||
          !String(ref.target).startsWith("BetterStack.")
        )
          continue;
        // Only references the body carries anyway (or the catalog requires): two
        // alternatives (an alert's dashboard or exploration) must not both be set,
        // and an in-place list (an SSH key's servers) would hold the object.
        if (!(ref.field in createBody) && !resource.requiredFields.includes(ref.field)) continue;
        if ((resource.inPlaceFields as string[]).includes(ref.field)) continue;
        if (ref.target === "BetterStack.Account.Team") continue;
        const refId = yield* ensureParent(ref.target);
        if (refId === undefined) continue;
        const target = resolve(schemas, declared[ref.field]);
        const types: string[] = Array.isArray(target?.type) ? target.type : [target?.type];
        const item = resolve(schemas, target?.items);
        createBody[ref.field] = types.includes("array")
          ? [item?.type === "integer" ? Number(refId) : refId]
          : types.includes("integer")
            ? Number(refId)
            : refId;
        // The reference replaces a sampled list of the same ids (`applications`).
        const plural = `${String(ref.field).replace(/_id$/, "")}s`;
        if (plural in createBody) delete createBody[plural];
      }
      const local = validate(schemas, create.requestSchema ?? {}, createBody);
      if (local.length > 0) {
        failures.push({
          pass,
          step: "sample",
          operationId: create.operationId,
          sent: createBody,
          error: `sampler built an invalid body: ${local.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`,
        });
      }
      const created = yield* call("create", create, {
        ...paramsFor(create, vars),
        ...(toInput(schemas, create.requestSchema, createBody) as object),
      });
      if (created === undefined) return;
      // A create that answers a list of what it made (an Errors release): the first item.
      const listed = Object.values(created).find(
        (v): v is any[] => Array.isArray(v) && isRecord(v[0]) && "id" in v[0],
      );
      id = String(created[camel(idKey)] ?? created.id ?? listed?.[0]?.id ?? vars.id);
    } else if (store !== undefined) {
      const seeded = tenant.seed(api, store.name, { name: `seeded-${tag}` }, { scope: {} });
      id = seeded.id;
    } else {
      return;
    }
    const memberVars: Record<string, string> = { ...vars, id: id!, [idKey]: id! };
    const keyedBy = resource.lifecycle?.keyedBy as string | undefined;
    if (keyedBy && createBody[keyedBy] !== undefined)
      memberVars[keyedBy] = String(createBody[keyedBy]);
    if (store?.singleton) memberVars.id = vars.id ?? id!;

    // Get.
    if (read !== undefined) {
      const input = paramsFor(read, memberVars);
      if (read === list && resource.lifecycle?.keyedBy) {
        input[camel(resource.lifecycle.keyedBy)] = createBody[resource.lifecycle.keyedBy];
      }
      const got = yield* call("get", read, input);
      if (got !== undefined && read !== list) {
        const gotId = got[camel(idKey)] ?? got.id;
        if (String(gotId) !== id && !store?.singleton) {
          failures.push({
            pass,
            step: "get",
            operationId: read.operationId,
            sent: input,
            error: `answered id ${String(gotId)}, created ${id}`,
          });
        }
        // Round trip: what create sent comes back under the same (camelCase) name.
        const mismatches = roundTrip(
          schemas,
          read,
          createBody,
          got,
          // Not echoed by a read: write-only fields, and what a create drops by the rules of
          // the live API (a cluster's networks and firewalls, which only its workers take).
          new Set([
            ...resource.writeOnlyFields,
            ...INLINE_CHILDREN,
            // Answered as the DNS records made from them.
            "cloudflare_records",
            ...(APPLIED_TO_WORKERS[create?.operationId.replace(/^create_/, "") ?? ""] ?? []),
          ]),
        );
        if (mismatches.length > 0) {
          failures.push({
            pass,
            step: "round trip",
            operationId: read.operationId,
            sent: createBody,
            error: mismatches.join("; "),
          });
        }
      }
    }

    // List (find it).
    if (list !== undefined) {
      const input = paramsFor(list, vars);
      const fn = mod[camel(list.operationId)];
      let items: any[] | undefined;
      if (fn && typeof fn.items === "function") {
        const result = yield* Effect.result(
          run(Stream.runCollect(fn.items({ ...input, perPage: 2 }) as Stream.Stream<any, any>)),
        );
        if (result._tag === "Failure") {
          failures.push({
            pass,
            step: "list",
            operationId: list.operationId,
            sent: input,
            error: describe(result.failure),
          });
        } else items = Array.from(result.success as Iterable<any>);
      } else {
        const out = yield* call("list", list, input);
        if (out !== undefined)
          items = Array.isArray(out.data) ? out.data : Array.isArray(out) ? out : [];
      }
      if (items !== undefined && !items.some((i) => String(i[camel(idKey)] ?? i.id) === id)) {
        failures.push({
          pass,
          step: "list",
          operationId: list.operationId,
          sent: input,
          error: `the created ${id} is not in the list (${items.length} items)`,
        });
      }
    }

    // Update (a replacing create is the update).
    if (update !== undefined) {
      let body = sample(schemas, update.requestSchema ?? {}, full, {
        unique: `${tag}u`,
        overrides: { team_id: "t1" },
      }) as Record<string, unknown>;
      if (full) body = repairSample(schemas, update.requestSchema ?? {}, body);
      const input = {
        ...paramsFor(update, memberVars),
        ...(toInput(schemas, update.requestSchema, body) as object),
      };
      yield* call("update", update, input);
    }

    // Delete, then the get answers NotFound (or the terminal "gone" status).
    if (del !== undefined) {
      // Fields the catalog says to release first (a volume's server_id): their unset action.
      for (const field of (resource.lifecycle?.releaseBeforeDelete as string[] | undefined) ?? []) {
        const unset = (resource.inPlaceOperations as Json[] | undefined)?.find(
          (c) => c.field === field && !c.items,
        )?.unset;
        const unsetOp = opOf(api, unset);
        if (unsetOp !== undefined) yield* call("release", unsetOp, paramsFor(unsetOp, memberVars));
      }
      const input = paramsFor(del, memberVars);
      for (const [k, v] of Object.entries(
        (resource.lifecycle?.deleteQuery as Record<string, string>) ?? {},
      )) {
        input[camel(k)] = v === "true" ? true : v;
      }
      if (del.parameters.some((p) => p.in === "query" && p.name === resource.lifecycle?.keyedBy)) {
        input[camel(resource.lifecycle.keyedBy)] = createBody[resource.lifecycle.keyedBy];
      }
      const deleted = yield* Effect.result(
        run(mod[camel(del.operationId)](input) as Effect.Effect<unknown, unknown>),
      );
      if (deleted._tag === "Failure") {
        failures.push({
          pass,
          step: "delete",
          operationId: del.operationId,
          sent: input,
          error: describe(deleted.failure),
        });
        return;
      }
      if (read !== undefined) {
        const getInput = paramsFor(read, memberVars);
        if (read === list && resource.lifecycle?.keyedBy) {
          // Keyed reads answer the one object, or 404 once it is gone.
          const after = yield* Effect.result(
            run(
              mod[camel(read.operationId)]({
                ...getInput,
                [camel(resource.lifecycle.keyedBy)]: createBody[resource.lifecycle.keyedBy],
              }) as Effect.Effect<any, any>,
            ),
          );
          const found = after._tag === "Success" ? after.success : undefined;
          if (after._tag === "Failure" && (after.failure as any)?._tag !== "NotFound") {
            failures.push({
              pass,
              step: "get after delete",
              operationId: read.operationId,
              sent: getInput,
              error: describe(after.failure),
            });
          }
          if (found !== undefined && found.data?.length) {
            failures.push({
              pass,
              step: "get after delete",
              operationId: read.operationId,
              sent: getInput,
              error: "still listed",
            });
          }
          return;
        }
        const after = yield* Effect.result(
          run(mod[camel(read.operationId)](getInput) as Effect.Effect<any, any>),
        );
        const gone = resource.lifecycle?.goneWhen as
          | { field: string; values: string[] }
          | undefined;
        if (after._tag === "Success") {
          if (!(gone && gone.values.includes(after.success[camel(gone.field)]))) {
            failures.push({
              pass,
              step: "get after delete",
              operationId: read.operationId,
              sent: getInput,
              error: "still answers",
            });
          }
        } else if ((after.failure as any)?._tag !== "NotFound") {
          failures.push({
            pass,
            step: "get after delete",
            operationId: read.operationId,
            sent: getInput,
            error: describe(after.failure),
          });
        }
      }
    }
  });

// ---------------------------------------------------------------------------
// Extra operations
// ---------------------------------------------------------------------------

/**
 * Every `extraOperations` entry of a catalog resource, called through the SDK
 * on an object the sweep created (strict response validation): each must be
 * routable and answer a body that decodes. A documented 409 (a state the
 * action refuses, such as starting a running server) counts as answered.
 */
export const sweepExtras = (resource: CatalogResource) =>
  Effect.gen(function* () {
    const { run, tenant } = freshTenant(`extras-${resource.name}`);
    tenant.configure({ polls: 0, semanticValidation: false });
    const failures: StepFailure[] = [];
    const api = resource.api;
    const mod = MODULES[api];
    const schemas = loadModels().get(api)!.doc.schemas;
    let n = 0;

    const call = (op: OperationSpec, input: Record<string, unknown>) =>
      Effect.gen(function* () {
        const fn = mod[camel(op.operationId)];
        if (typeof fn !== "function") {
          failures.push({
            pass: "required",
            step: "extra",
            operationId: op.operationId,
            sent: input,
            error: "no SDK operation",
          });
          return undefined;
        }
        const result = yield* Effect.result(run(fn(input) as Effect.Effect<any, unknown>));
        if (result._tag === "Success") return result.success;
        const tag = (result.failure as any)?._tag;
        const documented = Object.keys(op.op.responses ?? {}).includes("409");
        if (!(documented && (result.failure as any)?.code === 409) && tag !== "Conflict") {
          failures.push({
            pass: "required",
            step: "extra",
            operationId: op.operationId,
            sent: input,
            error: describe(result.failure),
          });
        }
        return undefined;
      });

    /** Create an object of a catalog resource (and its parents); its id and path variables. */
    const ensure = (
      typeId: string,
    ): Effect.Effect<
      { id: string; vars: Record<string, string>; attrs: Record<string, unknown> } | undefined
    > =>
      Effect.gen(function* () {
        const target = catalogResources().find((r) => r.typeId === typeId);
        const create = target ? opOf(target.api, target.operations.create) : undefined;
        if (target === undefined || create === undefined) return undefined;
        const vars: Record<string, string> = {};
        for (const p of target.parents) {
          if (p.via !== "path" || !p.target) continue;
          const parent = yield* ensure(p.target);
          if (parent !== undefined) vars[p.field] = parent.id;
        }
        const body = sample(schemas, create.requestSchema ?? {}, false, {
          unique: `x${++n}`,
          overrides: { team_id: "t1" },
        }) as Record<string, unknown>;
        const input: Record<string, unknown> = {
          ...(toInput(schemas, create.requestSchema, body) as object),
        };
        for (const v of create.vars) input[camel(v)] = vars[v];
        const out = yield* call(create, input);
        if (out === undefined) return undefined;
        const store = loadModels().get(target.api)!.resources.get(create.resource)!;
        return { id: String(out[camel(store.idKey)] ?? out.id), vars, attrs: out };
      });

    const owner = resource.operations.create ? yield* ensure(resource.typeId) : undefined;
    if (owner === undefined && resource.operations.create) {
      return failures.length
        ? failures
        : [
            {
              pass: "required" as const,
              step: "setup",
              operationId: resource.operations.create!,
              sent: {},
              error: "could not create the object",
            },
          ];
    }
    const extras = ((resource.extraOperations as Json[] | undefined) ?? [])
      .map((e) => opOf(api, e.operationId))
      .filter((op): op is OperationSpec => op !== undefined)
      // Deletes last: the other operations need the object.
      .sort((a, b) => Number(a.verb === "delete") - Number(b.verb === "delete"));
    // An address is assigned, and a network or firewall attached, to a server that exists.
    const SERVER = "BetterStack.Cloud.Server";
    let server: string | undefined;
    for (const op of extras) {
      const body = sample(schemas, op.requestSchema ?? {}, false, {
        unique: `x${++n}`,
        overrides: { team_id: "t1" },
      }) as Record<string, unknown>;
      const input: Record<string, unknown> = {
        ...(toInput(schemas, op.requestSchema, body) as object),
      };
      // A flat create names its parent in the body.
      for (const [field, value] of Object.entries(owner?.vars ?? {})) {
        if (
          camel(field) in input ||
          objectView(schemas, op.requestSchema ?? {}).properties[field]
        ) {
          input[camel(field)] = value;
        }
      }
      for (const v of op.vars) {
        input[camel(v)] =
          owner?.vars[v] ??
          (v === "id" ||
          op.segments.indexOf(`{${v}}`) === op.segments.length - 1 ||
          /^(id|slug|email)$/.test(v)
            ? owner?.id
            : undefined) ??
          `n${++n}`;
      }
      const named =
        op.vars.includes("server_id") ||
        "server_id" in objectView(schemas, op.requestSchema ?? {}).properties;
      if (named && resource.typeId !== SERVER && owner?.vars.server_id === undefined) {
        server ??= (yield* ensure(SERVER))?.id;
        input.serverId = server;
      }
      if (op.verb === "create" && owner !== undefined) {
        // The flat create of a snapshot of the owner's parent instance.
        const parent = Object.entries(owner.vars)[0];
        if (parent !== undefined) input[camel(parent[0])] = parent[1];
      }
      // A required query parameter that addresses the object (delete by `email`): the owner's.
      for (const p of op.parameters) {
        if (p.in !== "query" || !p.required || input[camel(p.name)] !== undefined) continue;
        const value = owner?.attrs[camel(p.name)];
        if (value !== undefined) input[camel(p.name)] = value;
      }
      if (op.operationId === "get_team_member") input.id = owner?.id;
      yield* call(op, input);
    }
    return failures;
  });
