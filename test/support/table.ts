/**
 * Table-driven lifecycle checks over every resource in `spec/catalog.json`
 * (`test/<Namespace>/Plan.test.ts`, `test/<Namespace>/Drift.test.ts`), offline.
 *
 * - `expectNoop(stack, program)`: the plan of an unchanged program must be
 *   `noop` for every node; the failure lists the nodes that are not.
 * - `minimalProps(resource, account)`: the props of a minimal valid instance,
 *   synthesized from the operation's request schema the way the mock's sweep
 *   builds bodies (required members only), with parents created first through
 *   the SDK and take-over targets seeded. `SPECIAL` holds the resources that
 *   need their own props, each with the reason.
 *
 * Offline only: the mock's modules are imported lazily, inside the tests, so
 * a live run never loads them.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Drift from "alchemy/Drift";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import type { BetterStackOpContext } from "../../src/sdk/protocol.ts";
import type * as Mock from "../mock/index.ts";
import { OFFLINE_ZONE, mock, mode, providers, sdk } from "./index.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");

/** A catalog row (the members the tables use). */
export interface CatalogRow {
  readonly typeId: string;
  readonly namespace: string;
  readonly name: string;
  readonly api: Mock.ApiName;
  readonly idKey: string;
  readonly operations: Record<"create" | "read" | "update" | "delete" | "list", string | null>;
  readonly parents: ReadonlyArray<{ field: string; target: string | null; via: string }>;
  readonly references: ReadonlyArray<{ field: string; target: string; via: string }>;
  readonly requiredFields: readonly string[];
  readonly updateFields: readonly string[];
  readonly createOnlyFields: readonly string[];
  readonly writeOnlyFields: readonly string[];
  readonly inPlaceFields: readonly string[];
  readonly lifecycle: Record<string, any>;
}

let rows: CatalogRow[] | undefined;

/** Every catalog resource of a namespace, in catalog order. */
export const catalogRows = (namespace: string): CatalogRow[] => {
  rows ??= JSON.parse(fs.readFileSync(path.join(ROOT, "spec/catalog.json"), "utf8")).resources;
  return rows!.filter((r) => r.namespace === namespace);
};

/** The Alchemy resource class of a catalog row (`BetterStack.Cloud.Network`). */
export const resourceOf = (
  row: CatalogRow,
): ((id: string, props: any) => Effect.Effect<any, any, any>) => {
  const ns = (BetterStack as any)[row.namespace];
  const resource = ns?.[row.name];
  if (typeof resource !== "function") {
    throw new Error(`test/support/table: no BetterStack.${row.namespace}.${row.name}`);
  }
  return resource;
};

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

/** A stack as the test runner hands it to a test (the members used here). */
export interface PlanStack {
  readonly plan: (program: Effect.Effect<any, any, any>) => Effect.Effect<any, any, any>;
}

/**
 * Plan `program` against the stack's state and fail, listing them, when any
 * resource node is not `noop` or anything would be deleted: an unchanged
 * program must plan no work (a perpetual `update` is a bug).
 */
export const expectNoop = (stack: PlanStack, program: Effect.Effect<any, any, any>) =>
  Effect.gen(function* () {
    const plan = yield* stack.plan(program);
    const busy: string[] = [];
    for (const [fqn, node] of Object.entries<any>(plan.resources ?? {})) {
      if (node?.action !== "noop") busy.push(`${fqn}: ${String(node?.action)}`);
    }
    for (const [fqn, node] of Object.entries<any>(plan.deletions ?? {})) {
      if (node !== undefined) busy.push(`${fqn}: ${String(node.action ?? "delete")}`);
    }
    if (busy.length > 0) {
      return yield* Effect.die(
        new Error(`expected an unchanged plan to be all noop, but:\n  ${busy.join("\n  ")}`),
      );
    }
    return plan;
  });

// ---------------------------------------------------------------------------
// Minimal props
// ---------------------------------------------------------------------------

/** The account the props are built in: its `sdk` and `mock`. */
export interface Account {
  readonly sdk: <A, E>(effect: Effect.Effect<A, E, BetterStackOpContext>) => Effect.Effect<A, E>;
  readonly mock: {
    readonly seed: (
      api: Mock.ApiName,
      resource: string,
      attrs: Record<string, unknown>,
      options?: Mock.SeedOptions,
    ) => { id: string };
  };
}

/** Values the schemas give no valid example for (constraints the descriptions state). */
const VALUES: Record<string, unknown> = {
  public_key:
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIG81tqI+zB0rr7Ev1uyJdlbOIMcC5MV2ClanuIYlS6V0 table",
  ip_prefix: "10.20.0.0",
  ip_prefix_length: 16,
  ip_addresses: ["10.0.0.0/8"],
  size_gb: 10,
  team_id: "t1",
};

/**
 * Resources the generic synthesis can't drive, with their own props (merged
 * over the synthesized ones) and why.
 */
export const SPECIAL: Record<
  string,
  {
    readonly why: string;
    /** Path variables the props carry under another name (`{ id: "scheduleId" }`). */
    readonly keyProps?: Record<string, string>;
    readonly props?: (
      account: Account,
      base: Record<string, unknown>,
    ) => Effect.Effect<Record<string, unknown>, unknown>;
  }
> = {
  "BetterStack.Incidents.OnCallRotation": {
    why: "a singleton at its schedule's address: the schedule is the `scheduleId` prop",
    keyProps: { id: "scheduleId" },
    props: (_account, base) => Effect.succeed({ scheduleId: base.id, id: undefined }),
  },
  "BetterStack.Cloud.ServerPrivateIp": {
    why: "the server must already be attached to the network (documented): attach it first",
    props: (account, base) =>
      Effect.gen(function* () {
        const Cloud = yield* Effect.promise(() => import("../../src/sdk/services/cloud.ts"));
        yield* account.sdk(
          Cloud.attachNetwork({ id: String(base.networkId), serverId: String(base.serverId) }),
        );
        return {};
      }),
  },
  "BetterStack.Cloud.Server": {
    why: "bootstrap (deploy key + SSH readiness probe) needs a reachable host: off for a plain server",
    props: () => Effect.succeed({ bootstrap: false, sshKeys: [] }),
  },
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Props of a minimal valid instance of `row` in `account`: parents and
 * referenced objects are created first through the SDK; a take-over
 * resource's target is created (a parent) or seeded.
 */
export const minimalProps = (row: CatalogRow, account: Account, tag: string, full = false) =>
  Effect.gen(function* () {
    const sweep = yield* Effect.promise(() => import("../mock/sweep.ts"));
    const schemaMod = yield* Effect.promise(() => import("../mock/schema.ts"));
    const modelMod = yield* Effect.promise(() => import("../mock/model.ts"));
    const specMod = yield* Effect.promise(() => import("../mock/spec.ts"));
    const { camel } = specMod;
    let n = 0;

    const sampleBody = (api: Mock.ApiName, schema: unknown, unique: string, every = false) => {
      const schemas = modelMod.loadModels().get(api)!.doc.schemas;
      const overrides = { ...VALUES };
      let body = schemaMod.sample(schemas, schema ?? {}, every, { unique, overrides }) as Record<
        string,
        unknown
      >;
      if (every) body = schemaMod.repairSample(schemas, schema ?? {}, body);
      // Members that reference other objects stay out of a full sample (they'd need real ones).
      if (every) {
        const required = new Set(schemaMod.objectView(schemas, schema ?? {}).required);
        const kept = { ...body };
        for (const k of Object.keys(body)) {
          if (/_ids?$/.test(k) && !(k in VALUES) && !required.has(k)) delete body[k];
        }
        // A rule across members may need one of them (an alert's dashboard or exploration).
        if (schemaMod.validate(schemas, schema ?? {}, body).length > 0) body = kept;
        body = schemaMod.repairSample(schemas, schema ?? {}, body);
      }
      return sweep.toInput(schemas, schema, body) as Record<string, unknown>;
    };

    /** Create an object of a catalog resource through the SDK; its id. */
    const ensure = (typeId: string): Effect.Effect<string | undefined, unknown> =>
      Effect.gen(function* () {
        const target = sweep.catalogResources().find((r) => r.typeId === typeId);
        const create = target ? sweep.opOf(target.api, target.operations.create) : undefined;
        if (target === undefined || create === undefined) return undefined;
        const input: Record<string, unknown> = sampleBody(
          target.api,
          create.requestSchema,
          `${tag}-p${++n}`,
        );
        for (const p of target.parents) {
          if (p.via !== "path" || !p.target) continue;
          input[camel(p.field)] = yield* ensure(p.target);
        }
        const out: any = yield* account.sdk(
          sweep.MODULES[target.api][camel(create.operationId)](input) as Effect.Effect<
            any,
            unknown,
            any
          >,
        );
        const store = modelMod.loadModels().get(target.api)!.resources.get(create.resource)!;
        const listed = isRecord(out)
          ? (Object.values(out).find((v) => Array.isArray(v) && isRecord(v[0])) as
              | any[]
              | undefined)
          : undefined;
        return String(out?.[camel(store.idKey)] ?? out?.id ?? listed?.[0]?.id);
      });

    const props: Record<string, unknown> = {};
    const create = sweep.opOf(row.api, row.operations.create);
    for (const p of row.parents) {
      if (p.via !== "path") continue;
      if (p.target) props[camel(p.field)] = yield* ensure(p.target);
    }
    if (create !== undefined) {
      Object.assign(props, sampleBody(row.api, create.requestSchema, tag, full));
      // References the catalog requires (a release's application).
      const schemas = modelMod.loadModels().get(row.api)!.doc.schemas;
      const declared = schemaMod.objectView(schemas, create.requestSchema ?? {}).properties;
      for (const ref of row.references) {
        if (ref.via !== "body" || !row.requiredFields.includes(ref.field)) continue;
        if (typeof ref.target !== "string" || !ref.target.startsWith("BetterStack.")) continue;
        if (ref.target === "BetterStack.Account.Team") continue;
        const id = yield* ensure(ref.target);
        if (id === undefined) continue;
        const type = specMod.resolve(schemas, declared[ref.field])?.type;
        const integer = type === "integer" || (Array.isArray(type) && type.includes("integer"));
        props[camel(ref.field)] = integer ? Number(id) : id;
      }
    } else {
      // A take-over resource: its target is a parent (a source) or a seeded object.
      const parent = row.parents.find((p) => p.field === row.idKey && p.target);
      if (parent?.target) {
        props[camel(row.idKey)] = yield* ensure(parent.target);
      } else {
        const read = sweep.opOf(row.api, row.operations.read)!;
        const seeded = account.mock.seed(row.api, read.resource, { name: `takeover-${tag}` });
        // Integrations connected in the app are taken over by `integrationId`.
        props.integrationId = seeded.id;
      }
    }
    delete props.availabilityZone;
    if (row.api === "cloud" && props.teamId === undefined) props.teamId = "t1";
    const special = SPECIAL[row.typeId]?.props;
    if (special !== undefined) Object.assign(props, yield* special(account, props));
    for (const [k, v] of Object.entries(props)) if (v === undefined) delete props[k];
    return props;
  });

// ---------------------------------------------------------------------------
// The suites
// ---------------------------------------------------------------------------

/** Fast waits offline: the mock settles a wait within a poll or two. */
const waits = Layer.succeed(WaitBudgets, { "*": { timeout: "20 seconds", interval: "5 millis" } });

const slug = (row: CatalogRow) =>
  row.typeId
    .replace(/^BetterStack\./, "")
    .replace(/\./g, "-")
    .toLowerCase();

const unit = (row: CatalogRow) => ({
  tags: ["unit", `provider:betterstack:${row.namespace.toLowerCase()}`, "table"],
  timeout: 60_000,
});

/**
 * Register, for every catalog resource of `namespace`: deploy a minimal
 * instance, then an unchanged re-plan must be all `noop`. Call it from
 * `test/<Namespace>/Plan.test.ts` (registration binds that file's account).
 */
export const planSuite = (namespace: string) => {
  const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });
  for (const row of catalogRows(namespace)) {
    test.provider.skipIf(mode !== "offline")(
      `${row.typeId}: an unchanged deploy plans noop`,
      (stack) =>
        Effect.gen(function* () {
          yield* stack.destroy();
          const props = yield* minimalProps(row, { sdk, mock }, `plan-${slug(row)}`);
          const program = resourceOf(row)("Subject", props);
          yield* stack.deploy(program);
          yield* expectNoop(stack, program);
          yield* stack.destroy();
        }),
      unit(row),
    );
    test.provider.skipIf(mode !== "offline" || !row.operations.create)(
      `${row.typeId}: with every writable member set, an unchanged deploy plans noop`,
      (stack) =>
        Effect.gen(function* () {
          yield* stack.destroy();
          const props = yield* minimalProps(row, { sdk, mock }, `planfull-${slug(row)}`, true);
          const program = resourceOf(row)("Subject", props);
          yield* stack.deploy(program);
          yield* expectNoop(stack, program);
          yield* stack.destroy();
        }),
      unit(row),
    );
  }
};

/** The SDK input that addresses `attrs` for operation `operationId` (path members and key). */
const addressOf = (
  row: CatalogRow,
  op: { vars: readonly string[]; segments: readonly string[] },
  attrs: Record<string, any>,
  props: Record<string, any>,
  camel: (s: string) => string,
) => {
  const input: Record<string, unknown> = {};
  const last = op.segments[op.segments.length - 1];
  const alias = SPECIAL[row.typeId]?.keyProps ?? {};
  for (const v of op.vars) {
    const own = attrs[camel(v)] ?? props[camel(v)] ?? (alias[v] ? props[alias[v]] : undefined);
    input[camel(v)] = `{${v}}` === last ? String(own ?? attrs[camel(row.idKey)] ?? attrs.id) : own;
  }
  const keyedBy = row.lifecycle?.keyedBy as string | undefined;
  if (keyedBy !== undefined) input[camel(keyedBy)] = attrs[camel(keyedBy)] ?? props[camel(keyedBy)];
  for (const [k, v] of Object.entries(
    (row.lifecycle?.deleteQuery as Record<string, string>) ?? {},
  )) {
    input[camel(k)] = v === "true" ? true : v;
  }
  if (row.api === "cloud") input.availabilityZone = OFFLINE_ZONE;
  return input;
};

/**
 * Register, for every catalog resource of `namespace`, the drift cases that
 * apply: deleted out of band → an unchanged deploy writes nothing →
 * `Drift.repair` recreates it with the same props; edited out of band (an
 * updatable member) → `Drift.repair` resets it.
 */
export const driftSuite = (namespace: string) => {
  const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });
  for (const row of catalogRows(namespace)) {
    test.provider.skipIf(mode !== "offline")(
      `${row.typeId}: out-of-band delete and edit are left alone by deploy and repaired by drift repair`,
      (stack) =>
        Effect.gen(function* () {
          const sweep = yield* Effect.promise(() => import("../mock/sweep.ts"));
          const { camel } = yield* Effect.promise(() => import("../mock/spec.ts"));
          yield* stack.destroy();
          const drift = { name: stack.name, stage: stack.stage };
          const repair = Drift.repair(drift).pipe(Effect.provide(stack.state));
          const props = yield* minimalProps(row, { sdk, mock }, `drift-${slug(row)}`);
          // One updatable string member the edit case can drift (a `name` the minimal props
          // leave out), when the props carry none.
          {
            const models0 = yield* Effect.promise(() => import("../mock/model.ts"));
            const schemaMod0 = yield* Effect.promise(() => import("../mock/schema.ts"));
            const specMod0 = yield* Effect.promise(() => import("../mock/spec.ts"));
            const op0 = sweep.opOf(row.api, row.operations.update);
            const schemas0 = models0.loadModels().get(row.api)!.doc.schemas;
            const view0 = schemaMod0.objectView(schemas0, op0?.requestSchema ?? {}).properties;
            const has = Object.entries(props).some(
              ([k, v]) =>
                typeof v === "string" &&
                row.updateFields.includes(k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)),
            );
            const candidate = ["name", "description", "pronounceable_name", "url"].find(
              (f) =>
                row.updateFields.includes(f) &&
                !row.createOnlyFields.includes(f) &&
                !row.writeOnlyFields.includes(f) &&
                f in view0 &&
                specMod0.resolve(schemas0, view0[f])?.type !== undefined &&
                String(specMod0.resolve(schemas0, view0[f])?.type).includes("string") &&
                specMod0.resolve(schemas0, view0[f])?.format === undefined,
            );
            if (!has && candidate !== undefined && props[camel(candidate)] === undefined) {
              props[camel(candidate)] =
                candidate === "url"
                  ? `https://example.com/drift-${slug(row)}`
                  : `drift-${slug(row)}`;
            }
          }
          const program = resourceOf(row)("Subject", props);
          const created: Record<string, any> = yield* stack.deploy(program);
          const read = sweep.opOf(row.api, row.operations.read ?? row.operations.list);
          const store = sweep.opOf(row.api, row.operations.read ?? row.operations.create)!.resource;
          const models = yield* Effect.promise(() => import("../mock/model.ts"));
          const storeKey = models.loadModels().get(row.api)!.resources.get(store)!.idKey;
          const alias = SPECIAL[row.typeId]?.keyProps ?? {};
          const recordId = (attrs: Record<string, any>) =>
            String(
              attrs[camel(storeKey)] ??
                attrs[camel(row.idKey)] ??
                attrs.id ??
                (alias.id ? props[alias.id] : undefined),
            );
          const createOp = sweep.opOf(row.api, row.operations.create ?? row.operations.update);
          const schemas = models.loadModels().get(row.api)!.doc.schemas;
          const { objectView } = yield* Effect.promise(() => import("../mock/schema.ts"));
          const wire = new Set(
            Object.keys(objectView(schemas, createOp?.requestSchema ?? {}).properties),
          );
          /** The live object, as the mock holds it (undefined when gone). */
          const live = (attrs: Record<string, any>) => {
            const record = mock.get(row.api, store, recordId(attrs));
            return record === undefined || record.deleted || record.deleting
              ? undefined
              : record.attributes;
          };
          const writes = () => mock.requests({ writes: true }).length;
          /** Props the API answers back as sent: scalars, compared on the wire (snake_case). */
          const echoed = Object.entries(props).filter(
            ([k, v]) =>
              ["string", "number", "boolean"].includes(typeof v) &&
              !row.writeOnlyFields.map(camel).includes(k) &&
              !row.parents.some((p) => camel(p.field) === k) &&
              k !== "teamId" &&
              k !== camel(row.idKey) &&
              wire.has(k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)),
          );
          const snake = (k: string) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
          void read;

          let current = created;
          const del = sweep.opOf(row.api, row.operations.delete);
          if (del !== undefined) {
            // Fields the catalog says to release first (a volume's server_id): their unset action.
            for (const field of (row.lifecycle?.releaseBeforeDelete as string[] | undefined) ??
              []) {
              const unset = (row as any).inPlaceOperations?.find(
                (c: any) => c.field === field && !c.items,
              )?.unset;
              const unsetOp = sweep.opOf(row.api, unset);
              if (unsetOp !== undefined) {
                yield* sdk(
                  sweep.MODULES[row.api][camel(unsetOp.operationId)](
                    addressOf(row, unsetOp, current, props, camel),
                  ) as Effect.Effect<unknown, unknown, any>,
                );
                mock.settle();
              }
            }
            // Deleted out of band: an unchanged deploy plans noop and writes nothing.
            yield* sdk(
              sweep.MODULES[row.api][camel(del.operationId)](
                addressOf(row, del, current, props, camel),
              ) as Effect.Effect<unknown, unknown, any>,
            );
            const before = writes();
            yield* stack.deploy(program);
            expect(writes()).toEqual(before);
            expect(live(current)).toBeUndefined();
            // Time passes: the API finishes the (asynchronous) delete before drift repair runs.
            mock.settle();
            const recreated = yield* repair;
            expect(recreated.resources.Subject?.action).toEqual("recreated");
            current = recreated.resources.Subject?.attr as Record<string, any>;
            const again = live(current);
            expect(again).toBeDefined();
            for (const [k, v] of echoed) expect([k, again?.[snake(k)]]).toEqual([k, v]);
          }

          // Edited out of band: repair resets an updatable member.
          const editable = echoed.find(
            ([k, v]) =>
              row.updateFields.includes(snake(k)) &&
              !row.createOnlyFields.includes(snake(k)) &&
              !row.inPlaceFields.includes(snake(k)) &&
              (typeof v === "string" || typeof v === "boolean"),
          );
          if (process.env.BETTERSTACK_TABLE_STATS) {
            fs.appendFileSync(
              process.env.BETTERSTACK_TABLE_STATS,
              `${row.typeId}\tdelete=${del !== undefined}\tedit=${editable?.[0] ?? "-"}\n`,
            );
          }
          if (editable !== undefined) {
            const [k, v] = editable;
            mock.update(row.api, store, recordId(current), {
              [snake(k)]: typeof v === "boolean" ? !v : `${String(v)}-by-hand`,
            });
            const repaired = yield* repair;
            expect(repaired.resources.Subject?.action).toEqual("repaired");
            expect(live(current)?.[snake(k)]).toEqual(v);
          }
          yield* stack.destroy();
        }),
      unit(row),
    );
  }
};
