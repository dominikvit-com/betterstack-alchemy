/**
 * The offline Better Stack mock: one in-process HTTP server (Bun.serve on an
 * ephemeral port) answering all five APIs, routed from the patched OpenAPI
 * documents (see `spec.ts`, `model.ts`).
 *
 *   /incidents/...                    Incidents API (uptime.betterstack.com)
 *   /telemetry/...                    Telemetry API
 *   /errors/...                       Errors API
 *   /account/...                      Account API (betterstack.com)
 *   /cloud/{availability_zone}/...    Cloud API, one host per zone
 *
 * State is per *tenant*: every bearer token the test support registers gets
 * its own store, request log, injected failures and knobs, so suites running
 * concurrently in one process never see each other's objects. An unknown
 * token answers 401 in the API's own error shape.
 */
import { factsFor, type Binding, type InPlaceChange } from "./bindings.ts";
import {
  acceptsMetrics,
  emptyIngested,
  MAX_INGEST_BYTES,
  text,
  type HeartbeatPing,
  type Ingested,
  type OtlpProtobufRecord,
} from "./dataplane.ts";
import {
  BLANK_NAME_REFUSED,
  coerce,
  FREE_PLAN_REFUSALS,
  IGNORED_NULLS,
  preCoercionIssues,
  SECOND_SCHEDULE_REFUSAL,
  UPDATE_REQUIRES_NAME,
} from "./live-rules.ts";
import {
  loadModels,
  resourceAtPrefix,
  typeConstOf,
  type ApiModel,
  type ResourceModel,
} from "./model.ts";
import { fill, objectView, validate, type Issue, type SynthContext } from "./schema.ts";
import { RULES } from "./semantics.ts";
import {
  propertyOf,
  resolve,
  schemaAt,
  type ApiName,
  type Json,
  type OperationSpec,
} from "./spec.ts";
import { UNIQUE } from "./uniqueness.ts";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface MockOptions {
  /** GETs that still answer the in-progress state after an async write (`x-wait`). Default 1. */
  polls: number;
  /** Per-operationId override of {@link polls} (`{ create_server: 3 }`). */
  pollsByOperation: Record<string, number>;
  /**
   * Reads a deleted "gone while still answering" resource (catalog `goneWhen`,
   * e.g. a Cloud server answering `status: "destroyed"`) keeps answering
   * before it is a 404. Default `Infinity` (it keeps answering).
   */
  goneReads: number;
  /** Creates refused (422) while a value freed by a delete stays reserved (catalog `reservedAfterDelete`). Default 1. */
  reservedCreates: number;
  /** Deletes refused with the catalog's delete retry code after the holder went away. Default 1. */
  reservationInUseDeletes: number;
  /** Reject request-body keys the operation's schema does not declare (422). Default true. */
  rejectUnknownFields: boolean;
  /** Refuse a delete the catalog says must send a query (`force=true`) when it does not. Default true. */
  requireDeleteQuery: boolean;
  /** Enforce the constraints the documents state only in prose (`semantics.ts`). Default true. */
  semanticValidation: boolean;
  /**
   * Cast request values the way the Incidents/Telemetry/Errors APIs do (`1.5` -> `1`,
   * `"abc"` -> `0`, `"yes"` -> `true`; observed live) instead of refusing them with a
   * 422. Default true; false validates strictly against the schema.
   */
  coerce: boolean;
  /** The account's plan: `"free"` refuses the paid features with the live 403s. Default "paid". */
  plan: "free" | "paid";
  /** Teams that exist: a `team_id` outside it answers 404 (live). Default undefined = any team. */
  knownTeams: readonly string[] | undefined;
  /**
   * List responses that don't show an object yet after its create (real lists can
   * lag behind writes). Default 0.
   */
  listLag: number;
  /**
   * Refused deletes of an item (an SSH key) that only a DESTROYED holder (a server)
   * still lists. Default 0, as the API answers since 2026-12-16; it used to refuse until
   * the destroyed record was purged (`Infinity`).
   */
  destroyedHolderPurge: number;
  /**
   * Lists include deleted objects that still answer their terminal status
   * (catalog `goneWhen`: a `destroyed` server), as the live Cloud API's lists
   * do for a long time after a delete. Default false.
   */
  listDestroyed: boolean;
  /** Wire type of ids the schema allows as string or integer (Cloud). Default "string". */
  cloudIdType: "string" | "integer";
  /**
   * Requests a NEW source's ingesting host refuses with the live
   * `401 {"error": "Unauthorized"}` before it accepts the token (live: about
   * 1-4 s after create). Default 0.
   */
  ingestWarmup: number;
  /** The team the token belongs to (`team_id` in responses). */
  teamId: string;
  teamName: string;
}

export const DEFAULT_OPTIONS: MockOptions = {
  polls: 1,
  pollsByOperation: {},
  goneReads: Number.POSITIVE_INFINITY,
  reservedCreates: 1,
  reservationInUseDeletes: 1,
  rejectUnknownFields: true,
  requireDeleteQuery: true,
  semanticValidation: true,
  coerce: true,
  listLag: 0,
  destroyedHolderPurge: 0,
  listDestroyed: false,
  plan: "paid",
  ingestWarmup: 0,
  knownTeams: undefined,
  cloudIdType: "string",
  teamId: "t1",
  teamName: "Mock team",
};

export interface RecordedRequest {
  readonly seq: number;
  readonly api: ApiName | undefined;
  readonly method: string;
  /** The path within the API (no `/incidents` prefix, no zone). */
  readonly path: string;
  readonly query: Record<string, string>;
  readonly body: unknown;
  readonly operationId: string | undefined;
  /** `list` / `create` / `get` / `update` / `delete` / `other`. */
  readonly verb: string | undefined;
  /** The resource (store) the operation belongs to. */
  readonly resource: string | undefined;
  readonly zone: string | undefined;
  readonly status: number;
}

export interface RequestFilter {
  readonly api?: ApiName;
  readonly method?: string;
  readonly operationId?: string | RegExp;
  readonly resource?: string;
  readonly verb?: string;
  /** Only non-GET requests (true) or only GETs (false). */
  readonly writes?: boolean;
  /** Only requests after this sequence number (see `mark()`). */
  readonly since?: number;
}

export interface FailureMatch {
  readonly api?: ApiName;
  readonly operationId?: string | RegExp;
  readonly method?: string;
  readonly path?: string | RegExp;
  readonly resource?: string;
}

export type InjectedResponse =
  | {
      readonly status: number;
      /** Default: the API's own error body for the status. */
      readonly body?: unknown;
      readonly headers?: Record<string, string>;
      /** How many matching requests to answer this way. Default 1. */
      readonly times?: number;
      /** Apply the request first, then answer this (a create the server made but answered 5xx). */
      readonly afterApply?: boolean;
    }
  | { readonly delayMs: number; readonly times?: number };

export interface MockRecord {
  readonly id: string;
  readonly attributes: Record<string, unknown>;
  readonly scope: Record<string, string>;
  readonly zone: string | undefined;
  readonly deleted: boolean;
  /** An asynchronous delete is in progress (it answers until the API is done). */
  readonly deleting: boolean;
}

export interface SeedOptions {
  /** Use this id instead of a generated one. */
  readonly id?: string;
  /** Parent path variables (`{ firewall_id: "12" }`). */
  readonly scope?: Record<string, string>;
  /** Cloud zone. Default the support's zone. */
  readonly zone?: string;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface Pending {
  remaining: number;
  final: Record<string, unknown>;
}

interface Secret {
  version: number;
  rotatedAt: string | null;
  previous: string | null;
  graceSeconds?: number;
}

interface Rec {
  secret?: Secret;
  /** JSON:API relationships: related object per name (its `attributes` go to `included`). */
  relationships?: Record<string, { id: string; type: string; attributes: Record<string, unknown> }>;
  id: string;
  wireId: string | number;
  attrs: Record<string, unknown>;
  scope: Record<string, string>;
  zone: string | undefined;
  teamId: string;
  deleted: boolean;
  goneReadsLeft: number;
  pending?: Pending;
  /** Refused deletes of items this destroyed record still holds (knob `destroyedHolderPurge`). */
  purgeRefusals?: number;
  /** An asynchronous delete in progress: reads left before it is gone. */
  deleting?: number;
  /** List responses that still don't show a new object (knob `listLag`). */
  hiddenFromLists?: number;
  /** Reserved IPs a server booted with (`reserved_ip_ids` at create): unassigning one is `ip_is_primary`. */
  bootReservedIpIds?: ReadonlyArray<string>;
}

interface Reservation {
  store: string;
  /** The parent scope the value is unique in (a node pool name within its cluster). */
  scope: string;
  field: string;
  value: unknown;
  message: string;
  remaining: number;
}

interface Failure {
  match: FailureMatch;
  response: InjectedResponse;
  remaining: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  status === 204 || body === undefined
    ? new Response(null, { status, headers })
    : new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...headers },
      });

const wrap = (path: readonly string[] | undefined, value: unknown): unknown => {
  let out = value;
  for (const key of [...(path ?? [])].reverse()) out = { [key]: out };
  return out;
};

const getPath = (value: unknown, path: readonly string[]): unknown => {
  let current = value;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
};

/** `stored` with the members only `filled` has (nested read-only ids), recursively. */
const mergeMissing = (stored: unknown, filled: unknown): unknown => {
  if (Array.isArray(stored) && Array.isArray(filled) && stored.length === filled.length) {
    return stored.map((item, i) => mergeMissing(item, filled[i]));
  }
  if (isRecord(stored) && isRecord(filled)) {
    const out: Record<string, unknown> = { ...stored };
    for (const [k, v] of Object.entries(filled))
      out[k] = k in stored ? mergeMissing(stored[k], v) : v;
    return out;
  }
  return stored;
};

const asString = (v: unknown) => (v === null || v === undefined ? "" : String(v));

const STATUS_TEXT: Record<number, string> = {
  400: "Bad request",
  401: "Invalid Team API token.",
  403: "Forbidden: the token can't do this.",
  404: "Resource with provided ID was not found",
  409: "The request conflicts with the object's current state.",
  422: "Validation failed",
  429: "Too many requests",
  500: "Internal server error",
  503: "Service unavailable",
};

const CLOUD_CODE: Record<number, string> = {
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  422: "validation_failed",
  429: "too_many_requests",
};

/** The API's own error body. */
export const errorBody = (
  api: ApiName | undefined,
  status: number,
  message?: string,
  extra: { code?: string; details?: unknown; issues?: readonly Issue[] } = {},
): unknown => {
  const text = message ?? STATUS_TEXT[status] ?? `HTTP ${status}`;
  if (api === "cloud") {
    const details =
      extra.details ??
      (extra.issues && extra.issues.length > 0 ? issuesByField(extra.issues) : undefined);
    return {
      error: {
        code: extra.code ?? CLOUD_CODE[status] ?? "error",
        message: text,
        ...(details !== undefined ? { details } : {}),
      },
    };
  }
  if (extra.issues && extra.issues.length > 0) {
    const required = extra.issues.filter((i) => i.kind === "required").map(fieldOf);
    const invalid = extra.issues.filter((i) => i.kind !== "required").map(fieldOf);
    const allowed: Record<string, unknown> = {};
    for (const i of extra.issues) if (i.allowed) allowed[fieldOf(i)] = i.allowed;
    return {
      errors: issuesByField(extra.issues),
      ...(required.length ? { required_attributes: [...new Set(required)] } : {}),
      ...(invalid.length ? { invalid_attributes: [...new Set(invalid)] } : {}),
      ...(Object.keys(allowed).length ? { allowed_values: allowed } : {}),
    };
  }
  return { errors: text };
};

const fieldOf = (issue: Issue) =>
  issue.path.length === 0 ? "base" : issue.path.filter((p) => !/^\d+$/.test(p)).join(".");

const issuesByField = (issues: readonly Issue[]) => {
  const out: Record<string, string[]> = {};
  for (const issue of issues) (out[fieldOf(issue)] ??= []).push(issue.message);
  return out;
};

/**
 * Attributes a free-plan team may not set (live, probed 2026-12-01 on a
 * paused monitor: `teamWait`, `ipVersion`, the maintenance window and the
 * proxy were accepted). Live body: `{"errors": PLAN_GATED_MESSAGE,
 * "unauthorizedAttributes": {"domain_expiration": "Your plan doesn't include …"}}`.
 */
const PLAN_GATED_MESSAGE = "Please upgrade your account before using these attributes";
const MONITOR_GATED: Record<string, string> = {
  domain_expiration:
    "Your plan doesn't include domain expiration checks. Upgrade your plan to use them.",
  ssl_expiration:
    "Your plan doesn't include SSL certificate expiration checks. Upgrade your plan to use them.",
};
const PLAN_GATED_ATTRIBUTES: Record<string, Record<string, string>> = {
  create_monitor: MONITOR_GATED,
  update_monitor: MONITOR_GATED,
};

class HttpError {
  constructor(
    readonly status: number,
    readonly message?: string,
    readonly extra: {
      code?: string;
      details?: unknown;
      issues?: readonly Issue[];
      body?: unknown;
    } = {},
  ) {}
}

const BASE_TIME = Date.parse("2026-12-01T00:00:00.000Z");

// ---------------------------------------------------------------------------
// Tenant
// ---------------------------------------------------------------------------

/** One isolated account: its objects, request log, injected failures and knobs. */
export class Tenant {
  options: MockOptions = { ...DEFAULT_OPTIONS };
  /** Warm-up refusals left per source id (see {@link MockOptions.ingestWarmup}). */
  private readonly warmupLeft = new Map<string, number>();
  private stores = new Map<string, Map<string, Rec>>();
  private log: RecordedRequest[] = [];
  private failures: Failure[] = [];
  private reservations: Reservation[] = [];
  /** Holder-released counters: `${store}#${id}` -> refusals left. */
  private releasing = new Map<string, number>();
  private counter = 0;
  private clock = 0;
  private ingestedBySource = new Map<string, Ingested>();
  private pingsByHeartbeat = new Map<string, HeartbeatPing[]>();

  constructor(
    readonly token: string,
    private readonly server: MockServer,
    readonly defaultZone: string,
  ) {}

  // ---- control surface ----------------------------------------------------

  /** Forget every object, request, injected failure and knob. */
  reset(options: Partial<MockOptions> = {}): void {
    this.stores.clear();
    this.log = [];
    this.failures = [];
    this.reservations = [];
    this.releasing.clear();
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  configure(options: Partial<MockOptions>): void {
    this.options = { ...this.options, ...options };
  }

  /** Async-provisioning polls: one number for every `x-wait`, or per operationId. */
  setPolls(polls: number | Record<string, number>): void {
    if (typeof polls === "number") this.options = { ...this.options, polls };
    else
      this.options = {
        ...this.options,
        pollsByOperation: { ...this.options.pollsByOperation, ...polls },
      };
  }

  /** The current sequence number, to filter `requests({ since })`. */
  mark(): number {
    return this.server.seq;
  }

  requests(filter: RequestFilter = {}): RecordedRequest[] {
    return this.log.filter(
      (r) =>
        (filter.api === undefined || r.api === filter.api) &&
        (filter.method === undefined || r.method === filter.method.toUpperCase()) &&
        (filter.verb === undefined || r.verb === filter.verb) &&
        (filter.resource === undefined || r.resource === filter.resource) &&
        (filter.since === undefined || r.seq > filter.since) &&
        (filter.writes === undefined || (r.method !== "GET") === filter.writes) &&
        (filter.operationId === undefined ||
          (typeof filter.operationId === "string"
            ? r.operationId === filter.operationId
            : r.operationId !== undefined && filter.operationId.test(r.operationId))),
    );
  }

  failNext(match: FailureMatch, response: InjectedResponse): void {
    this.failures.push({ match, response, remaining: response.times ?? 1 });
  }

  /** A stored object (deleted-but-answering ones included), by resource and id. */
  get(api: ApiName, resource: string, id: string): MockRecord | undefined {
    const rec = this.find(api, resource, id);
    return rec === undefined ? undefined : this.view(rec);
  }

  /** Every stored object of a resource. */
  all(api: ApiName, resource: string): MockRecord[] {
    const name = this.server.resourceName(api, resource);
    const out: MockRecord[] = [];
    for (const [key, store] of this.stores) {
      if (!key.startsWith(`${api}/`) || !key.endsWith(`/${name}`)) continue;
      for (const rec of store.values()) out.push(this.view(rec));
    }
    return out;
  }

  /** Place an object as if it existed already (take-over resources, out-of-band state). */
  seed(api: ApiName, resource: string, attrs: Record<string, unknown>, options: SeedOptions = {}) {
    const model = this.server.model(api, resource);
    const zone = api === "cloud" ? (options.zone ?? this.defaultZone) : undefined;
    const idValue =
      options.id ??
      (model.idKey !== "id" && attrs[model.idKey] !== undefined
        ? String(attrs[model.idKey])
        : this.nextId(model));
    const rec = this.newRecord(
      model,
      idValue,
      attrs,
      options.scope ?? {},
      zone,
      this.options.teamId,
    );
    const op = model.get ?? model.list ?? model.create ?? model.update;
    if (op !== undefined) this.persistComputed(model, op, rec);
    this.dataPlaneEffects(model, rec);
    this.store(model, zone).set(rec.id, rec);
    return { id: rec.id };
  }

  /** Delete an object out of band (no request, no gone period). */
  remove(api: ApiName, resource: string, id: string): void {
    const rec = this.find(api, resource, id);
    if (rec === undefined) return;
    const model = this.server.model(api, resource);
    this.purge(model, rec);
  }

  /**
   * Let time pass: every asynchronous write in the account finishes now (waits
   * settle, deletes in progress are gone), as if the API had caught up.
   */
  settle(): void {
    for (const [key, store] of this.stores) {
      const [api, zone, name] = key.split("/");
      const model = this.server.api(api as ApiName).resources.get(name ?? "");
      if (model === undefined) continue;
      // A copy: finishing a delete removes it from the store.
      for (const rec of Array.from(store.values())) {
        if (rec.pending !== undefined) {
          Object.assign(rec.attrs, rec.pending.final);
          rec.pending = undefined;
          this.settled(this.server.api(model.api), model, rec);
        }
        if (rec.deleting !== undefined)
          this.finishDelete(model, rec, zone === "" ? undefined : zone);
      }
    }
  }

  /** What a source's ingesting host received: log events, metrics, OTLP requests. */
  ingested(sourceId: string): Ingested {
    return structuredClone(this.ingestedBySource.get(String(sourceId)) ?? emptyIngested());
  }

  /** The pings a heartbeat's URL received, in order. */
  heartbeatPings(heartbeatId: string): HeartbeatPing[] {
    return structuredClone(this.pingsByHeartbeat.get(String(heartbeatId)) ?? []);
  }

  /** Change an object's attributes out of band (drift). */
  update(api: ApiName, resource: string, id: string, attrs: Record<string, unknown>): void {
    const rec = this.find(api, resource, id);
    if (rec === undefined) throw new Error(`mock: no ${api} ${resource} ${id}`);
    Object.assign(rec.attrs, attrs);
  }

  // ---- internals ------------------------------------------------------------

  private view(rec: Rec): MockRecord {
    return {
      id: rec.id,
      attributes: structuredClone(rec.attrs),
      scope: { ...rec.scope },
      zone: rec.zone,
      deleted: rec.deleted,
      deleting: rec.deleting !== undefined,
    };
  }

  private find(api: ApiName, resource: string, id: string): Rec | undefined {
    const name = this.server.resourceName(api, resource);
    for (const [key, store] of this.stores) {
      if (!key.startsWith(`${api}/`) || !key.endsWith(`/${name}`)) continue;
      const rec = store.get(String(id));
      if (rec !== undefined) return rec;
    }
    return undefined;
  }

  private storeKey(model: ResourceModel, zone: string | undefined) {
    return `${model.api}/${zone ?? ""}/${model.name}`;
  }

  private store(model: ResourceModel, zone: string | undefined): Map<string, Rec> {
    const key = this.storeKey(model, zone);
    let store = this.stores.get(key);
    if (store === undefined) {
      store = new Map();
      this.stores.set(key, store);
    }
    return store;
  }

  /**
   * A fresh id, unique in the account across every resource type. Team ids are
   * `t`-prefixed (such as `t123456`), as the Account API answers them.
   */
  private nextId(model?: ResourceModel): string {
    this.counter += 1;
    return model?.name === "team" ? `t${1000 + this.counter}` : String(1000 + this.counter);
  }

  private now(): string {
    this.clock += 1;
    return new Date(BASE_TIME + this.clock * 1000).toISOString();
  }

  private synth(teamId: string): SynthContext {
    return {
      now: new Date(BASE_TIME + this.clock * 1000).toISOString(),
      teamId,
      teamName: this.options.teamName,
      nextId: () => this.nextId(),
    };
  }

  private wireIdType(model: ResourceModel, op: OperationSpec): "string" | "integer" {
    const doc = this.server.api(model.api).doc;
    const env = op.envelope;
    let idSchema: Json;
    if (env?.attributes_path?.length) {
      const resource = env.item_path?.length
        ? schemaAt(doc.schemas, op.responseSchema, env.item_path)
        : op.responseSchema;
      idSchema = schemaAt(doc.schemas, resource, env.id_path ?? ["id"]);
    } else {
      idSchema = propertyOf(doc.schemas, this.resourceSchema(op), model.idKey);
    }
    const types = resolve(doc.schemas, idSchema)?.type;
    const list: string[] = Array.isArray(types) ? types : types ? [types] : ["string"];
    if (list.includes("integer") && list.includes("string")) return this.options.cloudIdType;
    return list.includes("integer") ? "integer" : "string";
  }

  private newRecord(
    model: ResourceModel,
    id: string,
    attrs: Record<string, unknown>,
    scope: Record<string, string>,
    zone: string | undefined,
    teamId: string,
  ): Rec {
    const op = model.get ?? model.create ?? model.list;
    const type = op ? this.wireIdType(model, op) : "string";
    const wireId = type === "integer" && /^\d+$/.test(id) ? Number(id) : id;
    return {
      id,
      wireId,
      attrs: structuredClone(attrs),
      scope,
      zone,
      teamId,
      deleted: false,
      goneReadsLeft: this.options.goneReads,
    };
  }

  /** The schema of one resource object of an item response (the envelope's resource). */
  private resourceSchema(op: OperationSpec): Json {
    const doc = this.server.api(op.api).doc;
    const env = op.envelope;
    if (op.responseSchema === undefined) return undefined;
    if (op.verb === "list" || (env?.item_path === undefined && env?.list_path !== undefined)) {
      return resolve(
        doc.schemas,
        schemaAt(doc.schemas, op.responseSchema, env?.list_path ?? ["data"]),
      )?.items;
    }
    return env?.item_path?.length
      ? schemaAt(doc.schemas, op.responseSchema, env.item_path)
      : op.responseSchema;
  }

  /** Attributes as the wire shows them: stored, plus parent scope and derived fields, minus write-only. */
  private publicAttrs(model: ResourceModel, rec: Rec): Record<string, unknown> {
    const out: Record<string, unknown> = { ...rec.scope, ...rec.attrs };
    if (out.team_id === undefined) out.team_id = rec.teamId;
    Object.assign(out, this.derived(model, rec));
    for (const field of model.writeOnly) delete out[field];
    return out;
  }

  /** The wire object of one record for an operation's response. */
  private wireResource(model: ResourceModel, op: OperationSpec, rec: Rec): unknown {
    const env = op.envelope;
    const attrs = this.publicAttrs(model, rec);
    if (env?.attributes_path?.length) {
      const doc = this.server.api(model.api).doc;
      const { id: _id, ...rest } = attrs;
      const resource: Record<string, unknown> = {
        id: rec.wireId,
        type: typeConstOf(doc, op) ?? model.name,
      };
      // Attributes at attributes_path (always ["attributes"] in these documents).
      Object.assign(resource, wrap(env.attributes_path, rest) as object);
      if (rec.relationships !== undefined) {
        resource.relationships = Object.fromEntries(
          Object.entries(rec.relationships).map(([k, v]) => [
            k,
            { data: { id: v.id, type: v.type } },
          ]),
        );
      }
      return resource;
    }
    return { ...attrs, [model.idKey]: rec.wireId };
  }

  /** An item response body, every member the schema declares synthesized when missing. */
  private renderItem(model: ResourceModel, op: OperationSpec, rec: Rec): unknown {
    const doc = this.server.api(model.api).doc;
    const env = op.envelope;
    const resource = this.wireResource(model, op, rec);
    // A write that answers a list of what it made (an Errors release, one per application).
    const body =
      env !== undefined && env.item_path === undefined && env.list_path !== undefined
        ? { ...this.publicAttrs(model, rec), ...(wrap(env.list_path, [resource]) as object) }
        : wrap(env?.item_path, resource);
    if (op.responseSchema === undefined) return body;
    return fill(doc.schemas, op.responseSchema, body, this.synth(rec.teamId));
  }

  /** Store the computed members a create response synthesizes, so later reads agree. */
  private persistComputed(model: ResourceModel, op: OperationSpec, rec: Rec): void {
    const doc = this.server.api(model.api).doc;
    const schema = this.resourceSchema(op);
    if (schema === undefined) return;
    const wire = this.wireResource(model, op, rec);
    const filled = fill(doc.schemas, schema, wire, this.synth(rec.teamId)) as Record<
      string,
      unknown
    >;
    const env = op.envelope;
    const attrs = env?.attributes_path?.length ? getPath(filled, env.attributes_path) : filled;
    if (!isRecord(attrs)) return;
    for (const [k, v] of Object.entries(attrs)) {
      if (k === model.idKey && !env?.attributes_path?.length) continue;
      if (k in rec.scope) continue;
      rec.attrs[k] = k in rec.attrs ? mergeMissing(rec.attrs[k], v) : v;
    }
  }

  /** Read-only collections the API derives from other objects (Cloud core). */
  private derived(model: ResourceModel, rec: Rec): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const api = this.server.api(model.api);
    const op = model.get ?? model.list;
    if (op === undefined) return out;
    const view = objectView(api.doc.schemas, this.resourceSchema(op));
    const attrsSchema = op.envelope?.attributes_path?.length
      ? objectView(
          api.doc.schemas,
          schemaAt(api.doc.schemas, this.resourceSchema(op), op.envelope.attributes_path),
        )
      : view;
    for (const [field, prop] of Object.entries(attrsSchema.properties)) {
      const p = resolve(api.doc.schemas, prop);
      if (p?.readOnly !== true) continue;
      // `header_names` of an OTLP export: the names of the (write-only) `headers` sent,
      // in alphabetical order (live: `["Authorization"]`).
      const named = /^(.+)_names$/.exec(field);
      if (named !== null && isRecord(rec.attrs[`${named[1]}s`])) {
        out[field] = Object.keys(rec.attrs[`${named[1]}s`] as object).sort();
        continue;
      }
      // `rules` of a firewall, `services`/`targets` of a load balancer, `private_ips` of a server, ...
      if (p.type === "array" || (Array.isArray(p.type) && p.type.includes("array"))) {
        const child = [...api.resources.values()].find(
          (m) =>
            [...m.parents.values()].includes(model.name) &&
            m.name.endsWith(field.replace(/s$/, "")),
        );
        if (child !== undefined) {
          const parentVar = [...child.parents.entries()].find(([, r]) => r === model.name)![0];
          out[field] = this.live(child, rec.zone)
            .filter((c) => c.scope[parentVar] === rec.id)
            .map((c) => ({ ...this.publicAttrs(child, c), [child.idKey]: c.wireId }));
          continue;
        }
        // `server_ids` of a placement group: the servers naming it.
        const match = /^(.+)_ids$/.exec(field);
        const other = match ? api.resources.get(match[1]!) : undefined;
        if (other !== undefined) {
          out[field] = this.live(other, rec.zone)
            .filter((o) => asString(o.attrs[`${model.name}_id`]) === rec.id)
            .map((o) => String(o.wireId));
        }
      }
      // `server_id` of a reserved IP: the server holding it.
      if (field.endsWith("_id")) {
        const holder = this.holderOf(model, rec);
        if (holder !== undefined) out[field] = String(holder.rec.wireId);
      }
    }
    return out;
  }

  /** The record (of another resource) whose in-place item list holds this record. */
  private holderOf(model: ResourceModel, rec: Rec): { model: ResourceModel; rec: Rec } | undefined {
    const api = this.server.api(model.api);
    for (const other of api.resources.values()) {
      for (const change of other.binding?.InPlace ?? []) {
        if (!change.Items || !change.SelfParam) continue;
        const itemResource = change.Set ? this.itemResourceOf(api, change) : undefined;
        if (itemResource !== model) continue;
        for (const holder of this.live(other, rec.zone)) {
          const items = holder.attrs[change.Field];
          if (Array.isArray(items) && items.map(String).includes(rec.id)) {
            return { model: other, rec: holder };
          }
        }
      }
    }
    return undefined;
  }

  /** The resource an in-place change's items are (`/v1/ssh-keys/{slug}/attach` -> ssh_key). */
  private itemResourceOf(api: ApiModel, change: InPlaceChange): ResourceModel | undefined {
    const path = (change.Set ?? change.Unset)!.Path.replace(/^\//, "").split("/");
    const at = path.findIndex((s) => s === `{${change.ItemVar}}`);
    return at < 0 ? undefined : resourceAtPrefix(api, path.slice(0, at + 1));
  }

  private live(model: ResourceModel, zone: string | undefined): Rec[] {
    return [...this.store(model, zone).values()].filter((r) => !r.deleted);
  }

  private purge(model: ResourceModel, rec: Rec): void {
    this.store(model, rec.zone).delete(rec.id);
    this.removeChildren(model, rec);
  }

  private removeChildren(model: ResourceModel, rec: Rec): void {
    const api = this.server.api(model.api);
    for (const child of api.resources.values()) {
      for (const [variable, parent] of child.parents) {
        if (parent !== model.name) continue;
        // A copy: purging deletes from the store being walked.
        for (const c of Array.from(this.store(child, rec.zone).values())) {
          if (c.scope[variable] === rec.id) this.purge(child, c);
        }
      }
    }
  }

  // ---- request handling ------------------------------------------------------

  async handle(
    request: Request,
    url: URL,
    apiName: ApiName,
    zone: string | undefined,
    path: string,
  ): Promise<Response> {
    const api = this.server.api(apiName);
    const query = Object.fromEntries(url.searchParams);
    const text = await request.text();
    let body: unknown;
    let badJson = false;
    try {
      body = text === "" ? undefined : JSON.parse(text);
    } catch {
      badJson = true;
    }
    const routed = this.server.route(api, request.method, path);
    const op = routed?.op;
    const model = op ? (api.resources.get(op.resource) ?? this.server.ownerOf(api, op)) : undefined;
    const record = (status: number) => {
      if (process.env.BETTERSTACK_MOCK_TRACE === "1") {
        console.error(
          `[mock ${this.token}] ${request.method} /${apiName}${zone ? `/${zone}` : ""}${path}${url.search} -> ${status} ${op?.operationId ?? "(no route)"}`,
        );
      }
      return this.log.push({
        seq: ++this.server.seq,
        api: apiName,
        method: request.method,
        path,
        query,
        body,
        operationId: op?.operationId,
        verb: op?.verb,
        resource: model?.name,
        zone,
        status,
      });
    };

    // Injected responses first.
    const failure = this.failures.find((f) =>
      this.matches(f.match, apiName, request.method, path, op, model),
    );
    if (failure !== undefined) {
      failure.remaining -= 1;
      if (failure.remaining <= 0) this.failures.splice(this.failures.indexOf(failure), 1);
      if ("delayMs" in failure.response) {
        await Bun.sleep(failure.response.delayMs);
      } else {
        const { status, headers } = failure.response;
        if (failure.response.afterApply && op !== undefined && routed !== undefined && !badJson) {
          try {
            this.dispatch(api, op, model, routed.vars, query, body, zone);
          } catch (error) {
            if (!(error instanceof HttpError)) throw error;
          }
        }
        record(status);
        const injected =
          failure.response.body !== undefined ? failure.response.body : errorBody(apiName, status);
        return json(status, injected, headers ?? (status === 429 ? { "retry-after": "0" } : {}));
      }
    }

    let status = 500;
    try {
      if (op === undefined || routed === undefined) {
        throw new HttpError(404, `no described endpoint matches ${request.method} ${path}`);
      }
      if (badJson) throw new HttpError(400, "The request body is not valid JSON.");
      const result = this.dispatch(api, op, model, routed.vars, query, body, zone);
      status = result.status;
      record(status);
      return json(status, result.body);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      status = error.status;
      record(status);
      return json(
        status,
        error.extra.body ?? errorBody(apiName, status, error.message, error.extra),
      );
    }
  }

  private matches(
    match: FailureMatch,
    api: ApiName,
    method: string,
    path: string,
    op: OperationSpec | undefined,
    model: ResourceModel | undefined,
  ): boolean {
    return (
      (match.api === undefined || match.api === api) &&
      (match.method === undefined || match.method.toUpperCase() === method) &&
      (match.resource === undefined || match.resource === model?.name) &&
      (match.path === undefined ||
        (typeof match.path === "string" ? match.path === path : match.path.test(path))) &&
      (match.operationId === undefined ||
        (op !== undefined &&
          (typeof match.operationId === "string"
            ? match.operationId === op.operationId
            : match.operationId.test(op.operationId))))
    );
  }

  private dispatch(
    api: ApiModel,
    op: OperationSpec,
    model: ResourceModel | undefined,
    vars: Record<string, string>,
    query: Record<string, string>,
    body: unknown,
    zone: string | undefined,
  ): { status: number; body?: unknown } {
    const teamId = query.team_id ?? this.options.teamId;
    // An unknown team is a 404 (live), when the test declares which teams exist.
    const teams = this.options.knownTeams;
    if (teams !== undefined && query.team_id !== undefined && !teams.includes(query.team_id)) {
      throw new HttpError(404, "Team not found");
    }
    if (op.verb !== "other" && model !== undefined) {
      switch (op.verb) {
        case "create":
          return this.create(api, model, op, vars, query, body, zone, teamId);
        case "get":
          return this.read(model, op, vars, query, zone);
        case "list":
          return this.list(api, model, op, vars, query, zone);
        case "update":
          return this.updateOp(model, op, vars, query, body, zone);
        case "delete":
          return this.deleteOp(api, model, op, vars, query, zone);
      }
    }
    return this.other(api, op, vars, query, body, zone, teamId);
  }

  // ---- scope / lookup -------------------------------------------------------

  /** The parent scope of a request: path variables naming a parent, each checked to exist. */
  private scopeOf(
    model: ResourceModel,
    vars: Record<string, string>,
    zone: string | undefined,
  ): Record<string, string> {
    const api = this.server.api(model.api);
    const scope: Record<string, string> = {};
    for (const [variable, parentName] of model.parents) {
      const value = vars[variable];
      if (value === undefined) continue;
      scope[variable] = value;
      const parent = api.resources.get(parentName)!;
      const found = this.store(parent, zone).get(value);
      if (found === undefined || found.deleted) {
        throw new HttpError(404, `The parent ${parentName} ${value} was not found.`);
      }
    }
    return scope;
  }

  private locate(
    model: ResourceModel,
    op: OperationSpec,
    vars: Record<string, string>,
    query: Record<string, string>,
    zone: string | undefined,
    includeDeleted = false,
  ): Rec {
    const scope = this.scopeOf(model, vars, zone);
    const facts = factsFor(op);
    const inScope = [...this.store(model, zone).values()].filter((r) =>
      Object.entries(scope).every(([k, v]) => r.scope[k] === v),
    );
    let rec: Rec | undefined;
    if (facts.keyField) {
      const param = Object.entries(facts.queryVars ?? {}).find(
        ([, f]) => f === facts.keyField,
      )?.[0];
      // A path variable carries the key, under its own name or as `{id}` (a team member's e-mail).
      const value =
        vars[facts.keyField] ??
        (param ? query[param] : vars[op.segments.find((s) => s === "{id}")?.slice(1, -1) ?? ""]);
      if (value === undefined || value === "") {
        throw new HttpError(422, `${facts.keyField} is required`, {
          issues: [{ path: [facts.keyField], kind: "required", message: "can't be blank" }],
        });
      }
      rec = inScope.find(
        (r) =>
          !r.deleted &&
          (r.id === value ||
            asString(r.attrs[facts.keyField!]).toLowerCase() === value.toLowerCase()),
      );
    } else if (model.singleton) {
      rec = inScope.find((r) => !r.deleted);
    } else {
      const variable = op.segments[op.segments.length - 1]!.slice(1, -1);
      rec = this.store(model, zone).get(vars[variable] ?? "");
      if (rec !== undefined && !Object.entries(scope).every(([k, v]) => rec!.scope[k] === v)) {
        rec = undefined;
      }
    }
    if (rec === undefined || (rec.deleted && !includeDeleted)) throw new HttpError(404);
    // A token that reaches several teams sees an object only through its own team.
    if (query.team_id !== undefined && query.team_id !== rec.teamId) throw new HttpError(404);
    return rec;
  }

  // ---- CRUD -----------------------------------------------------------------

  private checkBody(
    api: ApiModel,
    op: OperationSpec,
    body: unknown,
    vars: Record<string, string> = {},
    zone?: string,
  ): Record<string, unknown> {
    const semantic = (value: Record<string, unknown>) => {
      const rule = this.options.semanticValidation ? RULES[op.operationId] : undefined;
      if (rule === undefined || api.doc.name !== op.api) return value;
      const issues = rule(value, {
        vars,
        find: (resource, id) => {
          const model = api.resources.get(resource);
          const rec = model === undefined ? undefined : this.store(model, zone).get(id);
          return rec === undefined || rec.deleted ? undefined : rec.attrs;
        },
      });
      if (issues.length > 0) {
        const summary = issues.map((i) => `${fieldOf(i)} ${i.message}`).join("; ");
        throw new HttpError(422, op.api === "cloud" ? `Validation failed: ${summary}` : undefined, {
          issues,
        });
      }
      return value;
    };
    if (op.requestSchema === undefined) return semantic(isRecord(body) ? body : {});
    if (this.options.coerce && op.api !== "cloud" && body !== undefined) {
      const early = preCoercionIssues(op.operationId, body);
      if (early.length > 0) {
        throw new HttpError(422, undefined, {
          issues: early.map((i) => ({
            path: [i.field],
            kind: "invalid" as const,
            message: i.message,
          })),
        });
      }
      body = coerce(api.doc.schemas, op.requestSchema, body);
    }
    if (body === undefined && op.op.requestBody?.required) {
      throw new HttpError(422, "The request body is missing.", {
        issues: [{ path: [], kind: "required", message: "can't be blank" }],
      });
    }
    const issues = validate(api.doc.schemas, op.requestSchema, body ?? {}, {
      rejectUnknown: this.options.rejectUnknownFields,
    });
    if (issues.length > 0) {
      const summary = issues.map((i) => `${fieldOf(i)} ${i.message}`).join("; ");
      throw new HttpError(422, op.api === "cloud" ? `Validation failed: ${summary}` : undefined, {
        issues,
      });
    }
    return semantic(isRecord(body) ? body : {});
  }

  private create(
    api: ApiModel,
    model: ResourceModel,
    op: OperationSpec,
    vars: Record<string, string>,
    query: Record<string, string>,
    body: unknown,
    zone: string | undefined,
    teamId: string,
  ): { status: number; body?: unknown } {
    const scope = this.scopeOf(model, vars, zone);
    const attrs = this.checkBody(api, op, body, vars, zone);
    if (op.operationId === "create_release")
      return this.createRelease(api, model, op, attrs, teamId);
    this.createRules(api, model, op, attrs, scope, zone, teamId);
    // An object addressed without its parent (`create_flat_postgres_snapshot`) names it in the body.
    for (const [variable, parentName] of model.parents) {
      if (scope[variable] !== undefined || attrs[variable] === undefined) continue;
      const parent = api.resources.get(parentName)!;
      const found = this.store(parent, zone).get(String(attrs[variable]));
      if (found === undefined || found.deleted) {
        throw new HttpError(404, `The ${parentName} ${String(attrs[variable])} was not found.`);
      }
      scope[variable] = String(attrs[variable]);
    }
    this.uniqueCheck(api, model, attrs, scope, zone, teamId, undefined);
    const store = this.store(model, zone);
    const inScope = [...store.values()].filter(
      (r) => !r.deleted && Object.entries(scope).every(([k, v]) => r.scope[k] === v),
    );

    // Values a recent delete still holds (catalog reservedAfterDelete).
    const key = this.storeKey(model, zone);
    for (const reservation of this.reservations) {
      if (reservation.store !== key || reservation.scope !== JSON.stringify(scope)) continue;
      const sent = attrs[reservation.field];
      const values = Array.isArray(sent)
        ? sent.map(String)
        : sent === undefined
          ? []
          : [String(sent)];
      if (!values.includes(String(reservation.value))) continue;
      reservation.remaining -= 1;
      if (reservation.remaining <= 0) {
        this.reservations.splice(this.reservations.indexOf(reservation), 1);
      }
      const message = reservation.message.replace("{value}", String(reservation.value));
      throw new HttpError(422, `${reservation.field} ${message}`, {
        issues: [{ path: [reservation.field], kind: "invalid", message }],
      });
    }

    // A create that answers the existing object (team members by e-mail).
    const keyedBy = model.lifecycle.keyedBy as string | undefined;
    if (model.lifecycle.createReturnsExisting && keyedBy && attrs[keyedBy] !== undefined) {
      // Per team (live): the same e-mail in another team is another member.
      const existing = inScope.find(
        (r) =>
          r.teamId === teamId &&
          asString(r.attrs[keyedBy]).toLowerCase() === asString(attrs[keyedBy]).toLowerCase(),
      );
      if (existing !== undefined) {
        return { status: 200, body: this.renderItem(model, op, existing) };
      }
    }

    let id: string;
    if (model.singleton) {
      // Lives at its parent's address; its id is the parent's id (on-call rotation).
      const existing = inScope[0];
      if (existing !== undefined) {
        if (!model.lifecycle.replacingCreate) throw new HttpError(409, "It exists already.");
        store.delete(existing.id);
      }
      const last = op.vars[op.vars.length - 1];
      id = last !== undefined ? vars[last]! : this.nextId(model);
    } else if (model.idKey !== "id") {
      id = String(attrs[model.idKey]);
      if (store.get(id) !== undefined && !store.get(id)!.deleted) {
        throw new HttpError(422, `${model.idKey} has already been taken`, {
          issues: [{ path: [model.idKey], kind: "invalid", message: "has already been taken" }],
        });
      }
    } else {
      id = this.nextId(model);
    }
    // A fixed private address is unique in its network (documented `ip_already_assigned`).
    if (op.operationId === "create_server_private_ip" && attrs.ip_address != null) {
      const taken = this.live(model, zone).some(
        (r) =>
          String(r.attrs.network_id) === String(attrs.network_id) &&
          r.attrs.ip_address === attrs.ip_address,
      );
      if (taken) {
        throw new HttpError(409, "The address is already assigned in this network.", {
          code: "ip_already_assigned",
        });
      }
    }
    const now = this.now();
    const rec = this.newRecord(model, id, attrs, scope, zone, teamId);
    // A new cluster has no workers (live: `nodes_total: 0`).
    if (model.name === "kubernetes_cluster") {
      rec.attrs.nodes_ready = 0;
      rec.attrs.nodes_total = 0;
    }
    rec.attrs.created_at ??= now;
    rec.attrs.updated_at ??= now;
    store.set(id, rec);
    if (model.name === "server" && Array.isArray(attrs.reserved_ip_ids)) {
      rec.bootReservedIpIds = attrs.reserved_ip_ids.map(String);
    }
    this.nestedRelationships(model, rec);
    this.persistComputed(model, op, rec);
    this.applyCreateSideEffects(api, model, rec);
    this.cloudCreateEffects(api, model, rec);
    this.dataPlaneEffects(model, rec);
    this.startWait(api, model, op, rec, attrs, undefined);
    this.documentedReadiness(api, model, op, rec);
    if (this.options.listLag > 0) rec.hiddenFromLists = this.options.listLag;
    const answer = this.renderItem(model, op, rec);
    // `root_password: true` asks for a password, answered beside the server, this once.
    if (model.name === "server" && attrs.root_password === true) {
      (answer as Record<string, unknown>).root_password = this.secretValue(model, rec, "root");
    }
    return { status: op.successStatus, body: answer };
  }

  /**
   * `create_release` registers one release per application and answers
   * `{ releases: [{ id, application_id }], version, applications, environment }`.
   * Live (2026-12-01): an unknown application is a 422, not a 404; the same
   * version on the same application answers the existing release.
   */
  private createRelease(
    api: ApiModel,
    model: ResourceModel,
    op: OperationSpec,
    attrs: Record<string, unknown>,
    teamId: string,
  ): { status: number; body?: unknown } {
    const apps = (
      Array.isArray(attrs.applications)
        ? attrs.applications
        : attrs.application_id !== undefined
          ? [attrs.application_id]
          : []
    ).map(String);
    const appModel = api.resources.get("application")!;
    const unknown = apps.filter((id) => {
      const app = this.store(appModel, undefined).get(id);
      return app === undefined || app.deleted;
    });
    if (unknown.length > 0) {
      throw new HttpError(422, undefined, {
        issues: [
          { path: ["applications"], kind: "invalid", message: `${unknown.join(", ")} not found` },
        ],
      });
    }
    const envs = Array.isArray(attrs.environment)
      ? attrs.environment.map(String)
      : typeof attrs.environment === "string"
        ? [attrs.environment]
        : [];
    const store = this.store(model, undefined);
    const releases: Rec[] = [];
    for (const app of apps) {
      const existing = [...store.values()].find(
        (r) => String(r.attrs.application_id) === app && r.attrs.version === attrs.version,
      );
      if (existing !== undefined) {
        const had = Array.isArray(existing.attrs.environments) ? existing.attrs.environments : [];
        existing.attrs.environments = [...new Set([...had.map(String), ...envs])];
        releases.push(existing);
        continue;
      }
      const id = this.nextId(model);
      const now = this.now();
      const rec = this.newRecord(
        model,
        id,
        {
          version: attrs.version,
          application_id: app,
          environments: envs,
          origin: "reported",
          created_at: now,
          updated_at: now,
        },
        {},
        undefined,
        teamId,
      );
      store.set(id, rec);
      this.persistComputed(model, model.get!, rec);
      releases.push(rec);
    }
    return {
      status: op.successStatus,
      body: fill(
        api.doc.schemas,
        op.responseSchema,
        {
          releases: releases.map((r) => ({
            id: r.id,
            application_id: r.attrs.application_id,
          })),
          version: attrs.version,
          applications: apps,
          environment: attrs.environment ?? null,
        },
        this.synth(teamId),
      ),
    };
  }

  /**
   * The data-plane addresses of a new object, pointing at this mock: a Telemetry
   * source's `ingesting_host` and `token`, an Incidents heartbeat's `url` (and
   * its `status`: `pending` until the first ping).
   */
  private dataPlaneEffects(model: ResourceModel, rec: Rec): void {
    if (model.api === "telemetry" && model.name === "source") {
      const key = `s${rec.id}-${this.hash(rec.id).slice(0, 8)}`;
      rec.attrs.token = `src_${this.hash(`token/${rec.id}`).slice(0, 24)}`;
      rec.attrs.ingesting_host = `${this.server.url}/ingest/${key}`;
      this.server.registerSource(key, this, rec.id);
    }
    if (model.api === "incidents" && model.name === "heartbeat") {
      const token = `hb_${this.hash(`heartbeat/${rec.id}`).slice(0, 24)}`;
      rec.attrs.url = `${this.server.url}/api/v1/heartbeat/${token}`;
      rec.attrs.status = rec.attrs.paused === true ? "paused" : "pending";
      this.server.registerHeartbeat(token, this, rec.id);
    }
  }

  private hash(value: string): string {
    return new Bun.CryptoHasher("sha256").update(`${this.token}/${value}`).digest("hex");
  }

  /** A request to a source's ingesting host (`path` is below the host). */
  async ingest(request: Request, sourceId: string, path: string): Promise<Response> {
    const model = this.server.api("telemetry").resources.get("source")!;
    const source = this.store(model, undefined).get(sourceId);
    if (source === undefined || source.deleted) return text(403, "Unauthorized");
    const token = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
    if (token !== source.attrs.token) return text(403, "Unauthorized");
    const warmup = this.warmupLeft.get(sourceId) ?? this.options.ingestWarmup;
    if (warmup > 0) {
      this.warmupLeft.set(sourceId, warmup - 1);
      return json(401, { error: "Unauthorized" });
    }
    this.warmupLeft.set(sourceId, 0);
    const raw = await request.arrayBuffer();
    if (raw.byteLength > MAX_INGEST_BYTES) return text(413, "payload reached size limit");
    // OTLP/HTTP protobuf (what Effect's exporter sends for metrics through
    // Alchemy's runtime): recorded as received, undecoded (no decoder in deps).
    const contentType = request.headers.get("content-type") ?? "";
    if (
      request.method === "POST" &&
      /^\/v1\/(logs|traces|metrics)$/.test(path) &&
      contentType.includes("protobuf")
    ) {
      const got = this.ingestedBySource.get(sourceId) ?? emptyIngested();
      this.ingestedBySource.set(sourceId, got);
      const record: OtlpProtobufRecord = {
        contentType,
        size: raw.byteLength,
        bytes: new Uint8Array(raw),
      };
      got.otlp[path.slice(4) as "logs" | "traces" | "metrics"].push(record);
      return new Response(null, {
        status: 200,
        headers: { "content-type": "application/x-protobuf" },
      });
    }
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return text(406, "Couldn't parse JSON content.");
    }
    const got = this.ingestedBySource.get(sourceId) ?? emptyIngested();
    this.ingestedBySource.set(sourceId, got);
    const events = Array.isArray(body) ? body : [body];
    source.attrs.last_data_on = new Date(BASE_TIME + this.clock * 1000).toISOString().slice(0, 10);
    switch (request.method === "POST" ? path : "") {
      case "/":
      case "":
        got.logs.push(...events);
        return new Response(null, { status: 202 });
      case "/metrics":
        if (!acceptsMetrics(source.attrs.platform)) return text(403, "Unauthorized");
        got.metrics.push(...events);
        return new Response(null, { status: 202 });
      case "/v1/logs":
        got.otlp.logs.push(body);
        return json(200, {});
      case "/v1/traces":
        got.otlp.traces.push(body);
        return json(200, {});
      case "/v1/metrics":
        got.otlp.metrics.push(body);
        return json(200, {});
      default:
        return text(404, "Not Found");
    }
  }

  /** A request to a heartbeat's URL (`path` below it: "", "/fail" or "/<exit code>"). */
  async heartbeat(request: Request, heartbeatId: string, path: string): Promise<Response> {
    const model = this.server.api("incidents").resources.get("heartbeat")!;
    const rec = this.store(model, undefined).get(heartbeatId);
    if (rec === undefined || rec.deleted) return text(404, "Not Found");
    const output = request.method === "POST" ? await request.text() : undefined;
    let ping: HeartbeatPing | undefined;
    const at = new Date(BASE_TIME + this.clock * 1000).toISOString();
    if (
      path === "" &&
      (request.method === "GET" || request.method === "HEAD" || request.method === "POST")
    ) {
      ping = { kind: "success", exitCode: undefined, output: output || undefined, at };
    } else if (path === "/fail") {
      ping = { kind: "fail", exitCode: undefined, output: output || undefined, at };
    } else if (/^\/\d+$/.test(path) && request.method === "POST") {
      ping = { kind: "exit", exitCode: Number(path.slice(1)), output: output ?? undefined, at };
    }
    if (ping === undefined) return text(404, "Not Found");
    const pings = this.pingsByHeartbeat.get(heartbeatId) ?? [];
    pings.push(ping);
    this.pingsByHeartbeat.set(heartbeatId, pings);
    // Status per the description: pending until the first request, then up; a
    // reported failure (`/fail`, a non-zero exit code) is down.
    if (rec.attrs.paused !== true) {
      const failed = ping.kind === "fail" || (ping.kind === "exit" && ping.exitCode !== 0);
      rec.attrs.status = failed ? "down" : rec.attrs.status === "down" ? "validating" : "up";
    }
    return text(200, "OK");
  }

  /** What a Cloud create does besides storing the object (observed live). */
  private cloudCreateEffects(api: ApiModel, model: ResourceModel, rec: Rec): void {
    if (api.doc.name !== "cloud") return;
    // A new firewall comes with an allow-all OUTBOUND rule.
    if (model.name === "firewall") {
      const rules = api.resources.get("firewall_rule");
      if (rules === undefined) return;
      const id = this.nextId(rules);
      const rule = this.newRecord(
        rules,
        id,
        {
          direction: "outbound",
          protocol: "any",
          port_from: 0,
          port_to: 65535,
          ip_addresses: ["0.0.0.0/0", "::/0"],
        },
        { firewall_id: rec.id },
        rec.zone,
        rec.teamId,
      );
      rule.attrs.created_at = rule.attrs.updated_at = rec.attrs.created_at;
      this.store(rules, rec.zone).set(id, rule);
    }
    // An `icmp` rule keeps the `port_from` sent and answers `port_to: null`.
    if (model.name === "firewall_rule" && rec.attrs.protocol === "icmp") rec.attrs.port_to = null;
  }

  /** Every store of a resource in this account (all zones). */
  storesOf(api: ApiName, resource: string): Array<[zone: string, store: Map<string, Rec>]> {
    const out: Array<[string, Map<string, Rec>]> = [];
    for (const [key, store] of this.stores) {
      const [a, zone, name] = key.split("/");
      if (a === api && name === resource) out.push([zone ?? "", store]);
    }
    return out;
  }

  /** The unique-name rules of `uniqueness.ts`: a value another live object holds is a 422. */
  private uniqueCheck(
    api: ApiModel,
    model: ResourceModel,
    attrs: Record<string, unknown>,
    scope: Record<string, string>,
    zone: string | undefined,
    teamId: string,
    self: Rec | undefined,
  ): void {
    for (const rule of UNIQUE) {
      if (rule.api !== api.doc.name || rule.resource !== model.name) continue;
      const value = attrs[rule.field];
      if (value === undefined || value === null || value === "") continue;
      const norm = (v: unknown) => (rule.ignoreCase ? String(v).toLowerCase() : String(v));
      if (self !== undefined && norm(self.attrs[rule.field]) === norm(value)) continue;
      const tenants = rule.scope === "global" ? this.server.allTenants() : [this];
      const taken = tenants.some((tenant) =>
        tenant
          .storesOf(api.doc.name, model.name)
          .some(
            ([z, store]) =>
              (rule.scope === "organization" || rule.scope === "global" || z === (zone ?? "")) &&
              [...store.values()].some(
                (r) =>
                  r !== self &&
                  !r.deleted &&
                  !(rule.except ?? []).includes(String(r.attrs.status)) &&
                  (rule.scope !== "team" || r.teamId === teamId) &&
                  (rule.scope !== "parent" || JSON.stringify(r.scope) === JSON.stringify(scope)) &&
                  r.attrs[rule.field] !== undefined &&
                  norm(r.attrs[rule.field]) === norm(value),
              ),
          ),
      );
      if (!taken) continue;
      // Live wording for firewalls; elsewhere Rails' "has already been taken".
      const message =
        model.name === "firewall"
          ? "has already been taken in this organization"
          : "has already been taken";
      const label = rule.field.charAt(0).toUpperCase() + rule.field.slice(1).replace(/_/g, " ");
      throw new HttpError(422, api.doc.name === "cloud" ? `${label} ${message}` : undefined, {
        issues: [{ path: [rule.field], kind: "invalid", message }],
      });
    }
  }

  /**
   * An asynchronous create without an `x-wait` whose status description says
   * when it is ready ("get it until its `status` is `available`"): the first
   * listed in-progress status for the operation's polls, then that one.
   */
  private documentedReadiness(
    api: ApiModel,
    model: ResourceModel,
    op: OperationSpec,
    rec: Rec,
  ): void {
    if (op.wait !== undefined || op.successStatus !== 202) return;
    const schema = model.get ? this.resourceSchema(model.get) : this.resourceSchema(op);
    const status = resolve(api.doc.schemas, propertyOf(api.doc.schemas, schema, "status"));
    const text = String(status?.description ?? "");
    const meanings = Object.entries<string>(status?.["x-enum-descriptions"] ?? {});
    const ready =
      /until its `?status`? is `([a-z_]+)`/.exec(text)?.[1] ??
      /ready (?:once|when) it's `([a-z_]+)`/.exec(text)?.[1] ??
      meanings.find(([, meaning]) => /^The [a-z ]+ is ready/.test(meaning))?.[0];
    if (ready === undefined) return;
    const listed = [...text.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]!);
    listed.push(...meanings.map(([value]) => value));
    const interim =
      listed.find((v) => v !== ready && /^(pending|creating|provisioning|queued)$/.test(v)) ??
      "pending";
    this.transition(op, rec, interim, { status: ready });
  }

  /** Rules a create obeys beyond its schema (plan gating, names, firewall limits). */
  private createRules(
    api: ApiModel,
    model: ResourceModel,
    op: OperationSpec,
    attrs: Record<string, unknown>,
    scope: Record<string, string>,
    zone: string | undefined,
    teamId: string,
  ): void {
    if (this.options.plan === "free") {
      const refusal = FREE_PLAN_REFUSALS[op.operationId];
      if (refusal !== undefined) throw new HttpError(403, refusal);
      if (
        op.operationId === "create_on_call_schedule" &&
        this.live(model, zone).some((r) => r.teamId === teamId)
      ) {
        throw new HttpError(403, SECOND_SCHEDULE_REFUSAL);
      }
    }
    this.writeRules(api, model, op, attrs, undefined, zone);
    // At most one firewall (attach_firewall / attach_<x>_firewall answer
    // `firewall_limit_reached`); a create naming two is invalid.
    if (
      this.firewallLimited(model) &&
      Array.isArray(attrs.firewall_ids) &&
      attrs.firewall_ids.length > 1
    ) {
      throw new HttpError(422, "Validation failed: firewall_ids can have at most one firewall", {
        issues: [
          { path: ["firewall_ids"], kind: "invalid", message: "can have at most one firewall" },
        ],
      });
    }
    void scope;
  }

  /** Whether the resource carries at most one firewall (servers, databases, clusters, load balancers). */
  private firewallLimited(model: ResourceModel): boolean {
    return (model.binding?.InPlace ?? []).some((c) => c.Field === "firewall_ids" && c.Items);
  }

  /** Name rules of creates and updates, observed live. */
  private writeRules(
    api: ApiModel,
    model: ResourceModel,
    op: OperationSpec,
    attrs: Record<string, unknown>,
    rec: Rec | undefined,
    zone: string | undefined,
  ): void {
    if (this.options.plan === "free") {
      const gated = PLAN_GATED_ATTRIBUTES[op.operationId] ?? {};
      const used = Object.entries(gated).filter(
        ([key]) => attrs[key] !== undefined && attrs[key] !== null,
      );
      if (used.length > 0) {
        throw new HttpError(422, PLAN_GATED_MESSAGE, {
          body: { errors: PLAN_GATED_MESSAGE, unauthorized_attributes: Object.fromEntries(used) },
        });
      }
    }
    const blank = (v: unknown) => v === null || (typeof v === "string" && v.trim() === "");
    if (BLANK_NAME_REFUSED.has(op.operationId) && "name" in attrs && blank(attrs.name)) {
      // Live body, exactly: {"errors":{"name":["can't be blank"]}}.
      throw new HttpError(422, undefined, { body: { errors: { name: ["can't be blank"] } } });
    }
    if (UPDATE_REQUIRES_NAME.has(op.operationId) && attrs.name === undefined) {
      throw new HttpError(422, "Your request is missing some required attributes: name", {
        issues: [{ path: ["name"], kind: "required", message: "can't be blank" }],
      });
    }
    // Firewalls (live): empty name -> 422 "Name can't be blank" (a name another firewall
    // has -> 422 "has already been taken in this organization": see `uniqueness.ts`).
    if (model.name === "firewall" && api.doc.name === "cloud" && "name" in attrs) {
      if (blank(attrs.name)) {
        throw new HttpError(422, "Name can't be blank", {
          issues: [{ path: ["name"], kind: "required", message: "can't be blank" }],
        });
      }
    }
    void zone;
  }

  /**
   * Nested attributes a create/update may carry for a JSON:API relationship
   * (`custom_webhook_template_attributes` -> `relationships.custom_webhook_template`):
   * saved as the related object, linked by id, and edited in place when the id is sent.
   */
  private nestedRelationships(model: ResourceModel, rec: Rec): void {
    const api = this.server.api(model.api);
    const op = model.get ?? model.list;
    if (op === undefined) return;
    const declared = objectView(api.doc.schemas, this.resourceSchema(op)).properties.relationships;
    if (declared === undefined) return;
    for (const relation of Object.keys(objectView(api.doc.schemas, declared).properties)) {
      const nested = rec.attrs[`${relation}_attributes`];
      if (!isRecord(nested)) continue;
      const current = rec.relationships?.[relation];
      const id = String(nested.id ?? current?.id ?? this.nextId());
      const { id: _sent, ...attributes } = nested;
      rec.relationships = { ...rec.relationships, [relation]: { id, type: relation, attributes } };
    }
  }

  /** A create that names items another object tracks (a server created with SSH keys). */
  private applyCreateSideEffects(api: ApiModel, model: ResourceModel, rec: Rec): void {
    for (const change of model.binding?.InPlace ?? []) {
      if (!change.Items || !Array.isArray(rec.attrs[change.Field])) continue;
      // SSH key server_ids on create: the servers get the key.
      if (!change.SelfParam && change.ItemList) {
        for (const other of api.resources.values()) {
          for (const c of other.binding?.InPlace ?? []) {
            if (c.Set?.Path !== change.Set?.Path || c === change) continue;
            for (const serverId of rec.attrs[change.Field] as unknown[]) {
              const holder = this.store(other, rec.zone).get(String(serverId));
              if (holder === undefined) continue;
              const items = Array.isArray(holder.attrs[c.Field])
                ? (holder.attrs[c.Field] as unknown[])
                : [];
              if (!items.map(String).includes(rec.id)) holder.attrs[c.Field] = [...items, rec.id];
            }
          }
        }
      }
    }
  }

  private pollsFor(op: OperationSpec): number {
    return this.options.pollsByOperation[op.operationId] ?? this.options.polls;
  }

  /** Simulate an `x-wait`: answer the in-progress state for `polls` reads, then the settled one. */
  private startWait(
    api: ApiModel,
    model: ResourceModel,
    op: OperationSpec,
    rec: Rec,
    request: Record<string, unknown>,
    before: Record<string, unknown> | undefined,
  ): void {
    const policy = op.wait;
    if (policy?.success === undefined || policy.disappearance) return;
    const leaves: Json[] = policy.success.all ?? [policy.success];
    const final: Record<string, unknown> = {};
    for (const leaf of leaves) {
      if (leaf.path?.length !== 1) continue;
      const key: string = leaf.path[0];
      if (leaf.expected) {
        const source = leaf.expected.source;
        const value =
          source === "literal"
            ? leaf.expected.value
            : source === "request"
              ? getPath(request, leaf.expected.path)
              : source === "before"
                ? getPath(before, leaf.expected.path)
                : undefined;
        if (value !== undefined || source === "literal") final[key] = value;
      } else if (Array.isArray(leaf.in)) {
        final[key] = leaf.in.includes(rec.attrs[key]) ? rec.attrs[key] : leaf.in[0];
      }
    }
    // A volume without a server settles `available`, not `attached`.
    if (final.status === "attached" && "server_id" in final && final.server_id == null) {
      final.status = "available";
    }
    if (final.status === "attached" && !("server_id" in final) && rec.attrs.server_id == null) {
      final.status = "available";
    }
    const polls = this.pollsFor(op);
    if (polls <= 0) {
      Object.assign(rec.attrs, final);
      this.settled(api, model, rec);
      return;
    }
    if ("status" in final) {
      rec.attrs.status = this.interimStatus(api, model, op, final.status, policy);
    }
    rec.pending = { remaining: polls, final };
  }

  /** The in-progress status the resource's documentation lists for this kind of write. */
  private interimStatus(
    api: ApiModel,
    model: ResourceModel,
    op: OperationSpec,
    settled: unknown,
    policy: Json,
  ): string {
    const schema = model.get ? this.resourceSchema(model.get) : undefined;
    const status = resolve(api.doc.schemas, propertyOf(api.doc.schemas, schema, "status"));
    const failing = new Set<string>(
      (policy.failure ?? []).flatMap((f: Json) => (Array.isArray(f.in) ? f.in : [])),
    );
    const listed: string[] = Array.isArray(status?.enum)
      ? status.enum
      : [...String(status?.description ?? "").matchAll(/`([a-z_]+)`/g)].map((m) => m[1]!);
    const candidates = listed.filter((s) => s !== settled && !failing.has(s));
    const stem = (op.verb === "create" ? "creat" : op.operationId.split("_")[0]!).slice(0, 5);
    return (
      candidates.find((s) => s.startsWith(stem)) ??
      (op.verb === "create"
        ? candidates.find((s) => /^(starting|provisioning|creating|pending)$/.test(s))
        : undefined) ??
      candidates.find((s) => s.endsWith("ing")) ??
      "pending"
    );
  }

  private observe(model: ResourceModel, rec: Rec): void {
    this.syncMembers(model, rec);
    if (rec.pending === undefined) return;
    if (rec.pending.remaining > 0) {
      rec.pending.remaining -= 1;
      return;
    }
    Object.assign(rec.attrs, rec.pending.final);
    rec.pending = undefined;
    this.settled(this.server.api(model.api), model, rec);
    this.syncMembers(model, rec);
  }

  /** Records whose replica members lag one read behind `replica_count`. */
  private readonly membersLag = new WeakSet<Rec>();

  /**
   * A running managed Postgres/MySQL instance's `members`: the primary and
   * `replica_count` replicas, all `running`. Live, a `replica_count` change is
   * answered at once while the members follow minutes later (a new replica
   * appears `provisioning`, then `syncing`, then `running`); here they follow
   * one read later.
   */
  private syncMembers(model: ResourceModel, rec: Rec): void {
    if ((model.name !== "postgres" && model.name !== "mysql") || rec.attrs.status !== "running") {
      return;
    }
    const want = Number(rec.attrs.replica_count ?? 0);
    const members = Array.isArray(rec.attrs.members)
      ? (rec.attrs.members as Array<Record<string, unknown>>)
      : [];
    if (members.length === want + 1) return;
    if (members.length > 0 && !this.membersLag.has(rec)) {
      this.membersLag.add(rec);
      return;
    }
    this.membersLag.delete(rec);
    const createdAt = new Date().toISOString();
    rec.attrs.members = Array.from({ length: want + 1 }, (_, i) => ({
      id: `${rec.id}-member-${i}`,
      role: i === 0 ? "primary" : "replica",
      status: "running",
      replication_lag_seconds: i === 0 ? null : 0,
      disk_used_bytes: 0,
      private_ips: [],
      created_at: createdAt,
    }));
  }

  /**
   * What the API fills in once an object settles. A running server has its
   * public addresses (live: one IPv4 and one IPv6 in `ip_addresses`, also
   * listed by `list_server_public_ip`); before it runs it has none.
   */
  private settled(api: ApiModel, model: ResourceModel, rec: Rec): void {
    if (model.name !== "server" || rec.attrs.status !== "running") return;
    if (Array.isArray(rec.attrs.ip_addresses) && rec.attrs.ip_addresses.length > 0) return;
    const n = (Number(rec.id) % 250) + 1;
    const addresses = [
      {
        id: this.nextId(),
        ip: `203.0.113.${n}`,
        type: "ipv4",
        ptr_record: null,
        reserved_ip: false,
      },
      {
        id: this.nextId(),
        ip: `2001:db8::${n.toString(16)}`,
        type: "ipv6",
        ptr_record: null,
        reserved_ip: false,
      },
    ];
    rec.attrs.ip_addresses = addresses;
    const ips = api.resources.get("server_public_ip");
    if (ips === undefined) return;
    for (const a of addresses) {
      const ip = this.newRecord(
        ips,
        a.id,
        { ip: a.ip, type: a.type, ptr_record: null, device_name: "eth0" },
        { server_id: rec.id },
        rec.zone,
        rec.teamId,
      );
      this.store(ips, rec.zone).set(ip.id, ip);
    }
  }

  private read(
    model: ResourceModel,
    op: OperationSpec,
    vars: Record<string, string>,
    query: Record<string, string>,
    zone: string | undefined,
  ): { status: number; body?: unknown } {
    const rec = this.locate(model, op, vars, query, zone, true);
    if (rec.deleting !== undefined) {
      if (rec.deleting > 0) {
        rec.deleting -= 1;
        return { status: op.successStatus, body: this.renderItem(model, op, rec) };
      }
      this.finishDelete(model, rec, zone);
      if (!rec.deleted) throw new HttpError(404);
    }
    if (rec.deleted) {
      if (rec.goneReadsLeft <= 0) throw new HttpError(404);
      rec.goneReadsLeft -= 1;
    } else {
      this.observe(model, rec);
    }
    return { status: op.successStatus, body: this.renderItem(model, op, rec) };
  }

  private list(
    api: ApiModel,
    model: ResourceModel,
    op: OperationSpec,
    vars: Record<string, string>,
    query: Record<string, string>,
    zone: string | undefined,
  ): { status: number; body?: unknown } {
    const scope = this.scopeOf(model, vars, zone);
    const pagination = op.pagination;
    const declared = new Set(op.parameters.filter((p) => p.in === "query").map((p) => p.name));
    const ignored = new Set([
      "team_id",
      "sort",
      "page",
      "per_page",
      pagination?.pageParam,
      pagination?.sizeParam,
    ]);
    const filters = Object.entries(query).filter(([k]) => declared.has(k) && !ignored.has(k));
    // Reads of a list move asynchronous deletes on, as reads of the object do.
    for (const rec of this.live(model, zone)) {
      if (rec.deleting === undefined) continue;
      if (rec.deleting > 0) rec.deleting -= 1;
      else this.finishDelete(model, rec, zone);
    }
    const listed =
      this.options.listDestroyed && model.lifecycle.goneWhen !== undefined
        ? [...this.store(model, zone).values()].filter((r) => !r.deleted || r.goneReadsLeft > 0)
        : this.live(model, zone);
    const records = listed.filter((rec) => {
      if (!Object.entries(scope).every(([k, v]) => rec.scope[k] === v)) return false;
      if (rec.hiddenFromLists !== undefined && rec.hiddenFromLists > 0) {
        rec.hiddenFromLists -= 1;
        return false;
      }
      if (query.team_id !== undefined && query.team_id !== rec.teamId) return false;
      const attrs = this.publicAttrs(model, rec);
      return filters.every(([k, v]) =>
        k === model.idKey
          ? rec.id === v
          : k in attrs
            ? asString(attrs[k]).toLowerCase() === v.toLowerCase()
            : true,
      );
    });
    // `GET /api/v4/team-members?email=` answers the one member as `{ data: {...} }`, not a
    // list (live); no such member is a 404.
    if (op.operationId === "list_team_member" && query.email !== undefined) {
      const one = records[0];
      if (one === undefined) throw new HttpError(404);
      return { status: op.successStatus, body: this.renderItem(model, model.get ?? op, one) };
    }
    const total = records.length;
    let page = records;
    let pageNumber = 1;
    let size = total;
    if (pagination !== undefined && pagination.style !== "none") {
      pageNumber = Math.max(1, Number(query[pagination.pageParam] ?? 1) || 1);
      size = Math.min(
        pagination.maxSize,
        Math.max(
          1,
          Number(query[pagination.sizeParam] ?? pagination.defaultSize) || pagination.defaultSize,
        ),
      );
      page = records.slice((pageNumber - 1) * size, pageNumber * size);
    }
    const items = page.map((rec) => this.wireResource(model, op, rec));
    let doc = wrap(op.envelope?.list_path ?? ["data"], items) as Record<string, unknown>;
    // JSON:API compound document: the related objects the items link to (live:
    // list_incidents_outgoing_webhook_integration's templates under `included`).
    const included = page.flatMap((rec) =>
      Object.values(rec.relationships ?? {}).map((r) => ({
        id: r.id,
        type: r.type,
        attributes: r.attributes,
      })),
    );
    if (included.length > 0) doc.included = included;
    if (pagination?.style === "page-number") {
      doc = { ...doc, ...(wrap(pagination.totalPath, total) as object) };
    } else if (pagination?.style === "next-url") {
      const last = Math.max(1, Math.ceil(total / size));
      const link = (p: number) =>
        `${this.server.url}/${api.doc.name}${op.path.replace(/\{([^}]+)\}/g, (_, v) => vars[v] ?? "")}?page=${p}&${pagination.sizeParam}=${size}`;
      doc.pagination = {
        first: link(1),
        last: link(last),
        prev: pageNumber > 1 ? link(pageNumber - 1) : null,
        next: pageNumber < last ? link(pageNumber + 1) : null,
        total_count: total,
      };
    }
    if (op.responseSchema === undefined) return { status: op.successStatus, body: doc };
    return {
      status: op.successStatus,
      body: fill(api.doc.schemas, op.responseSchema, doc, this.synth(this.options.teamId)),
    };
  }

  private updateOp(
    model: ResourceModel,
    op: OperationSpec,
    vars: Record<string, string>,
    query: Record<string, string>,
    body: unknown,
    zone: string | undefined,
  ): { status: number; body?: unknown } {
    const api = this.server.api(model.api);
    const rec = this.locate(model, op, vars, query, zone);
    const attrs = this.checkBody(api, op, body, vars, zone);
    for (const field of IGNORED_NULLS[op.operationId] ?? []) {
      if (attrs[field] === null || attrs[field] === "") delete attrs[field];
    }
    this.writeRules(api, model, op, attrs, rec, zone);
    this.uniqueCheck(api, model, attrs, rec.scope, zone, rec.teamId, rec);
    const before = structuredClone(rec.attrs);
    // "An update removes no existing connection, and `[]` disconnects the source."
    const connect = attrs.connected_source_ids;
    if (Array.isArray(connect) && connect.length > 0) {
      const current = Array.isArray(rec.attrs.connected_source_ids)
        ? rec.attrs.connected_source_ids
        : [];
      attrs.connected_source_ids = [...new Set([...current, ...connect].map(String))];
    }
    Object.assign(rec.attrs, attrs);
    for (const field of factsFor(op).pathFields ?? []) {
      if (vars[field] !== undefined) rec.attrs[field] = vars[field];
    }
    rec.attrs.updated_at = this.now();
    // A public IP's PTR record shows on its server's `ip_addresses` too.
    if (model.name === "server_public_ip") {
      const servers = api.resources.get("server");
      const server = servers && this.store(servers, zone).get(rec.scope.server_id ?? "");
      if (server && Array.isArray(server.attrs.ip_addresses)) {
        server.attrs.ip_addresses = (server.attrs.ip_addresses as Record<string, unknown>[]).map(
          (a) => (a.id === rec.id ? { ...a, ptr_record: rec.attrs.ptr_record ?? null } : a),
        );
      }
    }
    this.nestedRelationships(model, rec);
    this.persistComputed(model, model.get ?? op, rec);
    this.startWait(api, model, op, rec, attrs, before);
    return { status: op.successStatus, body: this.renderItem(model, op, rec) };
  }

  private deleteOp(
    api: ApiModel,
    model: ResourceModel,
    op: OperationSpec,
    vars: Record<string, string>,
    query: Record<string, string>,
    zone: string | undefined,
  ): { status: number; body?: unknown } {
    const rec = this.locate(model, op, vars, query, zone);
    // Already being deleted: accepted again.
    if (rec.deleting !== undefined) return { status: op.successStatus };

    // Deletes the catalog says send a query (`force=true`).
    const required = model.lifecycle.deleteQuery as Record<string, string> | undefined;
    if (required && this.options.requireDeleteQuery) {
      for (const [k, v] of Object.entries(required)) {
        if (query[k] !== v) {
          throw new HttpError(422, `The ${model.name} still has data; delete it with ${k}=${v}.`);
        }
      }
    }
    // A scalar field that must be released first (a volume's server_id).
    for (const field of (model.lifecycle.releaseBeforeDelete as string[] | undefined) ?? []) {
      const value = rec.attrs[field];
      if (value !== null && value !== undefined && !Array.isArray(value)) {
        throw new HttpError(409, `Unset ${field} before deleting the ${model.name}.`, {
          code: `${model.name}_attached`,
        });
      }
    }
    // Items another object still holds, even after that object is gone (SSH keys on a server).
    for (const other of api.resources.values()) {
      const releases = (other.lifecycle.releaseBeforeDelete as string[] | undefined) ?? [];
      for (const change of other.binding?.InPlace ?? []) {
        if (!change.Items || !releases.includes(change.Field)) continue;
        if (this.itemResourceOf(api, change) !== model) continue;
        const holders = [...this.store(other, zone).values()].filter(
          (h) =>
            Array.isArray(h.attrs[change.Field]) &&
            (h.attrs[change.Field] as unknown[]).map(String).includes(rec.id),
        );
        // A DESTROYED holder still lists the item, but holds it only for as many refused
        // deletes as the knob `destroyedHolderPurge` says.
        const holder = holders.find((h) => {
          if (!h.deleted) return true;
          h.purgeRefusals = (h.purgeRefusals ?? 0) + 1;
          return h.purgeRefusals <= this.options.destroyedHolderPurge;
        });
        if (holder !== undefined) {
          throw new HttpError(
            409,
            `The ${model.name} is still attached to ${other.name} ${holder.id}${holder.deleted ? " (deleted)" : ""}; remove it from ${change.Field} first.`,
            { code: `${model.name}_in_use` },
          );
        }
      }
    }
    // A delete refused with a retry code while a holder keeps the object (a reserved IP).
    const codes = (model.lifecycle.deleteRetryCodes as string[] | undefined) ?? [];
    if (codes.length > 0) {
      const holder = this.holderOf(model, rec);
      const key = `${this.storeKey(model, zone)}#${rec.id}`;
      const left = this.releasing.get(key) ?? 0;
      if (holder !== undefined || left > 0) {
        if (holder === undefined) this.releasing.set(key, left - 1);
        throw new HttpError(409, `The ${model.name} is still in use.`, { code: codes[0] });
      }
    }

    // Values that stay reserved after the delete.
    const reserved = model.lifecycle.reservedAfterDelete as
      | { field: string; message: string }
      | undefined;
    if (reserved && this.options.reservedCreates > 0) {
      const value = rec.attrs[reserved.field];
      for (const v of Array.isArray(value)
        ? value
        : value === undefined || value === null
          ? []
          : [value]) {
        this.reservations.push({
          store: this.storeKey(model, zone),
          scope: JSON.stringify(rec.scope),
          field: reserved.field,
          value: v,
          message: reserved.message,
          remaining: this.options.reservedCreates,
        });
      }
    }
    // Objects this one held go through a release period (a server's reserved IPs).
    for (const change of model.binding?.InPlace ?? []) {
      if (!change.Items || !change.SelfParam || !Array.isArray(rec.attrs[change.Field])) continue;
      const item = this.itemResourceOf(api, change);
      if (item === undefined || !(item.lifecycle.deleteRetryCodes as string[] | undefined)?.length)
        continue;
      for (const id of rec.attrs[change.Field] as unknown[]) {
        this.releasing.set(
          `${this.storeKey(item, zone)}#${String(id)}`,
          this.options.reservationInUseDeletes,
        );
      }
    }

    this.removeChildren(model, rec);
    // An asynchronous delete (documented 202): the object still answers, `deleting`
    // where the status lists it, for the operation's polls; then it is gone.
    const polls = this.pollsFor(op);
    if (op.successStatus === 202 && polls > 0 && rec.deleting === undefined) {
      rec.deleting = polls;
      rec.pending = undefined;
      const schema = model.get ? this.resourceSchema(model.get) : undefined;
      const status = resolve(api.doc.schemas, propertyOf(api.doc.schemas, schema, "status"));
      if (
        /`deleting`/.test(String(status?.description ?? "")) ||
        status?.enum?.includes?.("deleting")
      ) {
        rec.attrs.status = "deleting";
      }
      return { status: op.successStatus };
    }
    this.finishDelete(model, rec, zone);
    return { status: op.successStatus };
  }

  /** The end of a delete: gone (404), or still answering its terminal status (catalog `goneWhen`). */
  private finishDelete(model: ResourceModel, rec: Rec, zone: string | undefined): void {
    rec.deleting = undefined;
    const gone = model.lifecycle.goneWhen as { field: string; values: string[] } | undefined;
    if (gone) {
      rec.deleted = true;
      rec.pending = undefined;
      rec.goneReadsLeft = this.options.goneReads;
      rec.attrs[gone.field] = gone.values[0];
      // Released items are not released by a delete: the record keeps holding them.
    } else {
      this.store(model, zone).delete(rec.id);
    }
  }

  // ---- other operations -------------------------------------------------------

  private other(
    api: ApiModel,
    op: OperationSpec,
    vars: Record<string, string>,
    query: Record<string, string>,
    body: unknown,
    zone: string | undefined,
    teamId: string,
  ): { status: number; body?: unknown } {
    const facts = factsFor(op);
    if (facts.changes.length > 0) return this.changeInPlace(api, op, vars, body, zone);

    // The object the path addresses: the deepest prefix that is a resource's member
    // path (`/postgres/{postgres_id}/users/{id}/credentials` -> that postgres user).
    const found = this.ownerOf(api, op, vars, zone);
    const owner = found?.model;
    const ownerRec = found?.rec;
    const family = op.operationId.split("_")[0]!;
    const gone = ownerRec?.deleted === true;
    if (found !== undefined && ownerRec === undefined) throw new HttpError(404);
    if (gone && !/^(credentials|kubeconfig)/.test(op.operationId)) throw new HttpError(404);

    // Secrets: stable until rotated (CredentialsPostgres, kubeconfig, bucket keys, ...).
    if (/^(credentials|kubeconfig)_/.test(op.operationId) && owner && ownerRec) {
      const engine = this.engineOf(api, owner, ownerRec, zone);
      if (engine.rec.deleted && op.operationId.includes("kubeconfig")) {
        // The kubeconfig pages document one 409 (not ready yet, typed `KubeconfigNotReady` and
        // retried); a deleted cluster is the documented 404.
        throw new HttpError(404, "The resource doesn't exist.");
      }
      if (engine.rec.deleted) {
        // Live docs: "The instance is destroyed." with `<engine>_destroyed`.
        throw new HttpError(409, `The ${engine.model.name} is destroyed.`, {
          code: `${engine.model.name}_destroyed`,
        });
      }
      if (op.operationId.startsWith("kubeconfig") && engine.rec.attrs.status === "provisioning") {
        // Docs: "The control plane hasn't issued the admin token yet. Try again shortly."
        throw new HttpError(409, "The control plane hasn't issued the admin token yet.", {
          code: "kubeconfig_not_ready",
        });
      }
      return this.credentialsAnswer(api, op, owner, ownerRec, engine);
    }
    if (
      /^(rotate_.+_(credentials|kubeconfig)|reset_.+_password)$/.test(op.operationId) &&
      owner &&
      ownerRec
    ) {
      const attrs = this.checkBody(api, op, body, vars, zone);
      const engine = this.engineOf(api, owner, ownerRec, zone);
      const status = engine.rec.attrs.status;
      if (typeof status === "string" && !["running", "degraded", "active"].includes(status)) {
        // Docs: "The instance isn't `running` or `degraded`" with `<engine>_busy`.
        throw new HttpError(409, `The ${engine.model.name} isn't running or degraded.`, {
          code: `${engine.model.name}_busy`,
        });
      }
      const secret = (ownerRec.secret ??= { version: 1, rotatedAt: null, previous: null });
      secret.previous = this.secretValue(owner, ownerRec, "key");
      secret.version += 1;
      secret.rotatedAt = this.now();
      secret.graceSeconds = typeof attrs.grace_seconds === "number" ? attrs.grace_seconds : 86400;
      return this.credentialsAnswer(api, op, owner, ownerRec, engine);
    }

    // Server power and rescue actions: the documented transitions (Server.status docs).
    if (owner?.name === "server" && ownerRec !== undefined) {
      const power = this.serverAction(api, op, ownerRec, body);
      if (power !== undefined) return power;
    }
    if (owner !== undefined && ownerRec !== undefined) {
      if (family === "failover") {
        const status = ownerRec.attrs.status;
        if (status !== "running" && status !== "degraded") {
          throw new HttpError(409, `The ${owner.name} isn't running or degraded.`, {
            code: `${owner.name}_busy`,
          });
        }
        ownerRec.attrs.updated_at = this.now();
        return this.answer(api, op, [{ model: owner, rec: ownerRec }]);
      }
      if (family === "restore") {
        this.checkBody(api, op, body, vars, zone);
        // The instance restored: the owner, or the instance a snapshot belongs to.
        const target = this.engineOf(api, owner, ownerRec, zone);
        if (
          !target.model.name.endsWith("snapshot") &&
          typeof target.rec.attrs.status === "string"
        ) {
          // Restoring: `restoring` for the configured polls, then back to what it was.
          this.transition(op, target.rec, "restoring", { status: target.rec.attrs.status });
        }
        return this.answer(api, op, [target, { model: owner, rec: ownerRec }]);
      }
      if (op.operationId === "recycle_kubernetes_node_pool") {
        const node = vars.node_id ?? "";
        return {
          status: op.successStatus,
          body: fill(
            api.doc.schemas,
            op.responseSchema,
            { id: node, name: `node-${node}`, server_id: null, status: "replacing" },
            this.synth(teamId),
          ),
        };
      }
    }
    if (op.operationId === "promote_reserved_ip")
      return this.promoteReservedIp(api, op, body, zone, teamId);
    if (op.operationId === "claim_server_pool" && owner && ownerRec) {
      return this.claimServerPool(api, op, ownerRec, body, zone, teamId);
    }

    if (op.method === "GET") {
      // A collection under the owner (`/monitor-groups/{id}/monitors`): the records naming it.
      const listed = this.nestedList(api, op, owner, ownerRec, zone);
      if (listed !== undefined) return listed;
      if (owner !== undefined && ownerRec !== undefined) {
        return this.answer(api, op, [{ model: owner, rec: ownerRec }]);
      }
      const response =
        op.responseSchema === undefined
          ? undefined
          : fill(api.doc.schemas, op.responseSchema, undefined, this.synth(teamId));
      return { status: op.successStatus, body: response ?? {} };
    }
    if (op.method === "DELETE") return { status: op.successStatus };
    // Generic: apply the body to the owner and answer it.
    const attrs = this.checkBody(api, op, body, vars, zone);
    if (owner !== undefined && ownerRec !== undefined) {
      const declared = owner.get?.responseSchema
        ? objectView(api.doc.schemas, this.resourceSchema(owner.get)).properties
        : {};
      for (const [k, v] of Object.entries(attrs)) if (k in declared) ownerRec.attrs[k] = v;
      ownerRec.attrs.updated_at = this.now();
      if (op.envelope?.attributes_path?.length && op.responseSchema !== undefined) {
        return { status: op.successStatus, body: this.renderItem(owner, op, ownerRec) };
      }
      return this.answer(api, op, [{ model: owner, rec: ownerRec }]);
    }
    return {
      status: op.successStatus,
      body:
        op.responseSchema === undefined
          ? undefined
          : fill(api.doc.schemas, op.responseSchema, attrs, this.synth(teamId)),
    };
  }

  /** The record a non-CRUD operation's path addresses, and its resource (`found.rec` undefined: 404). */
  private ownerOf(
    api: ApiModel,
    op: OperationSpec,
    vars: Record<string, string>,
    zone: string | undefined,
  ): { model: ResourceModel; rec: Rec | undefined } | undefined {
    for (let i = op.segments.length - 1; i >= 0; i--) {
      const segment = op.segments[i]!;
      if (!/^\{.+\}$/.test(segment)) continue;
      const model = resourceAtPrefix(api, op.segments.slice(0, i + 1));
      if (model === undefined) continue;
      const rec = this.store(model, zone).get(vars[segment.slice(1, -1)] ?? "");
      const inScope =
        rec !== undefined &&
        [...model.parents.keys()].every((v) => vars[v] === undefined || rec.scope[v] === vars[v]);
      return { model, rec: inScope ? rec : undefined };
    }
    return undefined;
  }

  /** The managed instance a credential belongs to (a user's instance, or the instance itself). */
  private engineOf(
    api: ApiModel,
    model: ResourceModel,
    rec: Rec,
    zone: string | undefined,
  ): { model: ResourceModel; rec: Rec } {
    for (const [variable, parentName] of model.parents) {
      const parent = api.resources.get(parentName);
      const parentRec = parent
        ? this.store(parent, zone).get(rec.scope[variable] ?? "")
        : undefined;
      if (parent && parentRec) return { model: parent, rec: parentRec };
    }
    return { model, rec };
  }

  /** A deterministic secret of a record, changing with every rotation. */
  private secretValue(model: ResourceModel, rec: Rec, kind: string): string {
    const version = rec.secret?.version ?? 1;
    const digest = new Bun.CryptoHasher("sha256")
      .update(`${this.token}/${model.name}/${rec.id}/${kind}/${version}`)
      .digest("hex");
    return kind === "key" ? `AK${digest.slice(0, 18).toUpperCase()}` : digest.slice(0, 32);
  }

  /** The credentials document of a credentials/rotate/reset operation, consistent with the instance. */
  private credentialsAnswer(
    api: ApiModel,
    op: OperationSpec,
    model: ResourceModel,
    rec: Rec,
    engine: { model: ResourceModel; rec: Rec },
  ): { status: number; body?: unknown } {
    const name = engine.model.name;
    const endpoint = isRecord(engine.rec.attrs.endpoint) ? engine.rec.attrs.endpoint : {};
    const host = String(
      endpoint.hostname ??
        `${name}-${engine.rec.id}.${engine.rec.zone ?? "zone"}.mock.betterstackcloud.com`,
    );
    const ports: Record<string, number> = {
      postgres: 5432,
      mysql: 3306,
      valkey: 6379,
      clickhouse: 9440,
      kafka: 9092,
      kubernetes_cluster: 6443,
    };
    const port = typeof endpoint.port === "number" ? endpoint.port : (ports[name] ?? 443);
    const defaultUser: Record<string, string> = {
      postgres: "admin",
      mysql: "admin",
      clickhouse: "admin",
      valkey: "default",
      kafka: "default",
    };
    // An instance's credentials are its default user's; a user's are its own.
    const user =
      model === engine.model
        ? (defaultUser[name] ?? "admin")
        : String(rec.attrs.username ?? rec.attrs.name ?? "admin");
    const password = this.secretValue(model, rec, "password");
    const database = "defaultdb";
    const scheme: Record<string, string> = {
      postgres: "postgresql",
      mysql: "mysql",
      valkey: "valkey",
      clickhouse: "clickhouse",
    };
    const auth = `${encodeURIComponent(user)}:${password}`;
    const uri = `${scheme[name] ?? "https"}://${auth}@${host}:${port}${name === "valkey" ? "" : `/${database}`}`;
    const ca = "-----BEGIN CERTIFICATE-----\nMOCKCA\n-----END CERTIFICATE-----\n";
    const server = `https://${host}:${port}`;
    const rotating =
      rec.secret?.rotatedAt != null
        ? new Date(
            Date.parse(rec.secret.rotatedAt) + (rec.secret.graceSeconds ?? 86400) * 1000,
          ).toISOString()
        : null;
    const values: Record<string, unknown> = {
      user,
      username: user,
      password,
      auth_token: password,
      database,
      uri,
      pooled_uri: uri.replace(`:${port}/`, ":6432/"),
      public_uri: null,
      public_pooled_uri: null,
      tls_uri: null,
      https_url: `https://${host}:8443`,
      public_https_url: null,
      ca_certificate: ca,
      rotating_until: rotating,
      bootstrap_servers: `${host}:${port}`,
      security_protocol: "SASL_SSL",
      sasl_mechanism: "SCRAM-SHA-512",
      properties: {
        "bootstrap.servers": `${host}:${port}`,
        "security.protocol": "SASL_SSL",
        "sasl.mechanism": "SCRAM-SHA-512",
        "sasl.username": user,
        "sasl.password": password,
      },
      kubeconfig: `apiVersion: v1\nkind: Config\nclusters:\n- name: ${name}-${engine.rec.id}\n  cluster:\n    server: ${server}\nusers:\n- name: admin\n  user:\n    token: ${password}\n`,
      server,
      rotated_at: rec.secret?.rotatedAt ?? engine.rec.attrs.created_at ?? null,
      access_key_id: this.secretValue(model, rec, "key"),
      secret_access_key: password,
      previous_access_key_id: rec.secret?.previous ?? null,
      bucket: rec.attrs.name,
      endpoints: [`http://${host}`, `https://${host}`],
      usage: `aws s3 ls --endpoint-url https://${host}`,
    };
    return {
      status: op.successStatus,
      body: fill(api.doc.schemas, op.responseSchema, values, this.synth(rec.teamId)),
    };
  }

  /** Move a record to an in-progress status for the operation's polls, then settle on `final`. */
  private transition(
    op: OperationSpec,
    rec: Rec,
    interim: string,
    final: Record<string, unknown>,
  ): void {
    const polls = this.pollsFor(op);
    if (polls <= 0) {
      Object.assign(rec.attrs, final);
      return;
    }
    rec.attrs.status = interim;
    rec.pending = { remaining: polls, final };
    rec.attrs.updated_at = this.now();
  }

  /** start/stop/restart/enter_rescue/exit_rescue on a server. */
  private serverAction(
    api: ApiModel,
    op: OperationSpec,
    rec: Rec,
    body: unknown,
  ): { status: number; body?: unknown } | undefined {
    const server = api.resources.get("server")!;
    const status = rec.attrs.status;
    const answer = () => this.answer(api, op, [{ model: server, rec }]);
    switch (op.operationId) {
      case "start_server":
        if (status !== "stopped") {
          throw new HttpError(409, "The server's state doesn't allow a start.", {
            code: "server_not_startable",
          });
        }
        this.transition(op, rec, "starting", { status: "running" });
        return answer();
      case "stop_server":
        if (status !== "running") {
          throw new HttpError(409, "The server's state doesn't allow a stop.", {
            code: "server_not_stoppable",
          });
        }
        this.transition(op, rec, "stopping", { status: "stopped" });
        return answer();
      case "restart_server":
        if (status !== "running") {
          throw new HttpError(409, "The server's state doesn't allow a restart.", {
            code: "server_not_restartable",
          });
        }
        this.transition(op, rec, "starting", { status: "running" });
        return answer();
      case "enter_server_rescue": {
        if (rec.attrs.rescue_state != null) {
          throw new HttpError(409, "The server is already in rescue mode.", {
            code: "already_in_rescue",
          });
        }
        rec.attrs.rescue_state = this.pollsFor(op) > 0 ? "activating" : "active";
        if (this.pollsFor(op) > 0)
          rec.pending = { remaining: this.pollsFor(op), final: { rescue_state: "active" } };
        const started = this.now();
        return {
          status: op.successStatus,
          body: fill(
            api.doc.schemas,
            op.responseSchema,
            {
              ...this.publicAttrs(server, rec),
              id: rec.wireId,
              rescue_password: this.secretValue(server, rec, `rescue-${started}`),
              rescue_expires_at: new Date(Date.parse(started) + 3_600_000).toISOString(),
            },
            this.synth(rec.teamId),
          ),
        };
      }
      case "exit_server_rescue":
        if (rec.attrs.rescue_state == null) {
          throw new HttpError(409, "The server isn't in rescue mode.", { code: "not_in_rescue" });
        }
        rec.attrs.rescue_state = null;
        rec.pending = undefined;
        return answer();
      default:
        void body;
        return undefined;
    }
  }

  /** Turn an address one of the servers has into a reserved IP. */
  private promoteReservedIp(
    api: ApiModel,
    op: OperationSpec,
    body: unknown,
    zone: string | undefined,
    teamId: string,
  ): { status: number; body?: unknown } {
    const attrs = this.checkBody(api, op, body, {}, zone);
    const model = api.resources.get("reserved_ip")!;
    const ip = String(attrs.ip);
    if (this.live(model, zone).some((r) => r.attrs.ip === ip)) {
      throw new HttpError(409, "The address is already a reserved IP.", {
        code: "ip_already_reserved",
      });
    }
    const id = this.nextId(model);
    const rec = this.newRecord(
      model,
      id,
      { ...attrs, type: ip.includes(":") ? "ipv6" : "ipv4" },
      {},
      zone,
      teamId,
    );
    rec.attrs.created_at = rec.attrs.updated_at = this.now();
    this.store(model, zone).set(id, rec);
    this.persistComputed(model, model.get ?? op, rec);
    return this.answer(api, op, [{ model, rec }]);
  }

  /** Claim a warm server from a pool: a running server named as asked. */
  private claimServerPool(
    api: ApiModel,
    op: OperationSpec,
    pool: Rec,
    body: unknown,
    zone: string | undefined,
    teamId: string,
  ): { status: number; body?: unknown } {
    const attrs = this.checkBody(api, op, body, {}, zone);
    if (pool.attrs.enabled === false) {
      throw new HttpError(409, "The pool is disabled.", { code: "pool_disabled" });
    }
    const model = api.resources.get("server")!;
    const id = this.nextId(model);
    const rec = this.newRecord(
      model,
      id,
      {
        name: attrs.name,
        server_type: pool.attrs.server_type,
        image: pool.attrs.image ?? null,
        ssh_keys: attrs.ssh_keys ?? [],
        firewall_ids: attrs.firewall_ids ?? [],
        network_ids: attrs.network_ids ?? [],
        metadata: attrs.metadata ?? {},
        pool_id: pool.id,
        status: "running",
      },
      {},
      zone,
      teamId,
    );
    rec.attrs.created_at = rec.attrs.updated_at = rec.attrs.claimed_at = this.now();
    this.store(model, zone).set(id, rec);
    this.persistComputed(model, model.get!, rec);
    this.settled(api, model, rec);
    const shown = {
      ...this.publicAttrs(model, rec),
      id: rec.wireId,
      ...(attrs.root_password === true
        ? { root_password: this.secretValue(model, rec, "root") }
        : {}),
    };
    return {
      status: op.successStatus,
      body: fill(api.doc.schemas, op.responseSchema, shown, this.synth(teamId)),
    };
  }

  private nestedList(
    api: ApiModel,
    op: OperationSpec,
    owner: ResourceModel | undefined,
    ownerRec: Rec | undefined,
    zone: string | undefined,
  ): { status: number; body?: unknown } | undefined {
    if (op.envelope?.list_path === undefined || owner === undefined || ownerRec === undefined)
      return undefined;
    const listSchema = resolve(
      api.doc.schemas,
      schemaAt(api.doc.schemas, op.responseSchema, op.envelope.list_path),
    );
    if (listSchema?.type !== "array") return undefined;
    const itemRef: string | undefined = listSchema.items?.$ref;
    const target = [...api.resources.values()].find((m) => {
      const l = m.list;
      if (l === undefined || l.envelope?.list_path === undefined) return false;
      const ls = resolve(
        api.doc.schemas,
        schemaAt(api.doc.schemas, l.responseSchema, l.envelope.list_path),
      );
      return ls?.items?.$ref !== undefined && ls.items.$ref === itemRef;
    });
    if (target === undefined) return undefined;
    const field = `${owner.name}_id`;
    const items = this.live(target, zone)
      .filter((r) => asString(r.attrs[field]) === ownerRec.id)
      .map((r) => this.wireResource(target, target.list!, r));
    const doc: Record<string, unknown> = wrap(op.envelope.list_path, items) as Record<
      string,
      unknown
    >;
    if (op.pagination?.style === "next-url") {
      doc.pagination = { first: null, last: null, prev: null, next: null };
    }
    return {
      status: op.successStatus,
      body: fill(api.doc.schemas, op.responseSchema, doc, this.synth(this.options.teamId)),
    };
  }

  /** In-place changes from the Terraform bindings (attach/detach/assign/rescale/upgrade/resize/add/remove). */
  private changeInPlace(
    api: ApiModel,
    op: OperationSpec,
    vars: Record<string, string>,
    body: unknown,
    zone: string | undefined,
  ): { status: number; body?: unknown } {
    // `{ "all": true }` on SSH key attach/detach (docs: "Send either `all` or
    // `server_ids`, never both"): every server in the zone that can take the change.
    const everyServer =
      (op.operationId === "attach_ssh_key" || op.operationId === "detach_ssh_key") &&
      isRecord(body) &&
      body.all === true;
    let servers:
      | { queued: string[]; skipped: Array<{ server_id: string; reason: string }> }
      | undefined;
    if (everyServer) {
      if (Array.isArray((body as Record<string, unknown>).server_ids)) {
        throw new HttpError(422, "Validation failed: send either all or server_ids, never both", {
          issues: [{ path: ["server_ids"], kind: "invalid", message: "can't be sent with all" }],
        });
      }
      const serverModel = api.resources.get("server")!;
      const slug = vars.slug ?? "";
      servers = { queued: [], skipped: [] };
      for (const server of this.store(serverModel, zone).values()) {
        // A destroyed server can't change: live, `all` queues nothing for it.
        if (server.deleted) continue;
        const has =
          Array.isArray(server.attrs.ssh_keys) && server.attrs.ssh_keys.map(String).includes(slug);
        if (op.operationId === "detach_ssh_key" ? !has : has) continue;
        if (server.attrs.status !== "running") {
          servers.skipped.push({ server_id: server.id, reason: "server_not_running" });
        } else {
          servers.queued.push(server.id);
        }
      }
      body = { server_ids: servers.queued };
    }
    const attrs = this.checkBody(api, op, body, vars, zone);
    // The object the path addresses must exist (`/v1/networks/{id}/attach` -> network {id}).
    const firstVar = op.segments.findIndex((s) => /^\{.+\}$/.test(s));
    const addressed =
      firstVar < 0 ? undefined : resourceAtPrefix(api, op.segments.slice(0, firstVar + 1));
    const addressedRec =
      addressed === undefined
        ? undefined
        : this.store(addressed, zone).get(vars[op.segments[firstVar]!.slice(1, -1)]!);
    if (addressed !== undefined && (addressedRec === undefined || addressedRec.deleted)) {
      throw new HttpError(404);
    }
    let answer: { model: ResourceModel; rec: Rec } | undefined;
    for (const { binding, change, set } of factsFor(op).changes) {
      const model = this.modelOfBinding(api, binding);
      if (model === undefined) continue;
      const changed = this.applyChange(api, model, op, change, set, vars, attrs, zone);
      if (changed.length > 0 && (answer === undefined || model === addressed)) {
        answer = { model, rec: changed[0]! };
      }
    }
    if (answer === undefined && servers !== undefined && addressed && addressedRec) {
      answer = { model: addressed, rec: addressedRec };
    }
    if (answer === undefined) throw new HttpError(404);
    if (servers !== undefined) {
      const answered = this.answer(api, op, [answer]);
      return { ...answered, body: { ...(answered.body as object), servers } };
    }
    // The documented response: the object the response schema names (`attach_network`
    // answers the Network), whichever of the objects involved that is.
    const candidates = [
      ...(addressed !== undefined && addressedRec !== undefined
        ? [{ model: addressed, rec: addressedRec }]
        : []),
      answer,
    ];
    return this.answer(api, op, candidates);
  }

  /** The resource whose own responses use this operation's response schema. */
  private responseModel(api: ApiModel, op: OperationSpec): ResourceModel | undefined {
    const ref: unknown = op.responseSchema?.$ref;
    if (typeof ref !== "string") return undefined;
    for (const m of api.resources.values()) {
      for (const own of [m.get, m.create, m.update]) {
        if (own?.responseSchema?.$ref === ref) return m;
      }
    }
    return undefined;
  }

  /**
   * An operation's documented answer about objects it touched: the object of the
   * resource its response schema belongs to, else the schema filled from the first.
   */
  private answer(
    api: ApiModel,
    op: OperationSpec,
    candidates: ReadonlyArray<{ model: ResourceModel; rec: Rec }>,
  ): { status: number; body?: unknown } {
    if (op.responseSchema === undefined) return { status: op.successStatus };
    const target = this.responseModel(api, op);
    const hit = candidates.find((c) => c.model === target);
    if (hit !== undefined) {
      return { status: op.successStatus, body: this.renderItem(hit.model, op, hit.rec) };
    }
    const first = candidates[0];
    const source =
      first === undefined
        ? undefined
        : { ...this.publicAttrs(first.model, first.rec), [first.model.idKey]: first.rec.wireId };
    return {
      status: op.successStatus,
      body: fill(api.doc.schemas, op.responseSchema, source, this.synth(this.options.teamId)),
    };
  }

  private modelOfBinding(api: ApiModel, binding: Binding): ResourceModel | undefined {
    for (const model of api.resources.values()) if (model.binding === binding) return model;
    return undefined;
  }

  private applyChange(
    api: ApiModel,
    model: ResourceModel,
    op: OperationSpec,
    change: InPlaceChange,
    set: boolean,
    vars: Record<string, string>,
    body: Record<string, unknown>,
    zone: string | undefined,
  ): Rec[] {
    const readPath = (model.get ?? model.update ?? model.delete)?.segments ?? [];
    const recordVar = readPath[readPath.length - 1]?.replace(/^\{|\}$/g, "") ?? "id";
    let ids: string[] = [vars[recordVar] ?? ""];
    let items: string[] = change.ItemVar && vars[change.ItemVar] ? [vars[change.ItemVar]!] : [];
    // The item is in the body only when the path does not name it (a DELETE
    // `/load-balancers/{id}/networks/{network_id}` carries no body).
    if (change.Items && !change.SelfParam && change.Param && items.length === 0) {
      const value = body[change.Param];
      items = Array.isArray(value) ? value.map(String) : value === undefined ? [] : [String(value)];
    }
    if (change.SelfParam) {
      const value = body[change.SelfParam];
      ids = Array.isArray(value) ? value.map(String) : value === undefined ? [] : [String(value)];
      if (change.SelfVar && vars[change.SelfVar]) ids = [vars[change.SelfVar]!];
    }
    // An unassign that does not name the holder: whichever record holds the item (an empty
    // list names none: `all` when every server was skipped).
    if (
      change.Items &&
      change.SelfParam &&
      ids.length === 0 &&
      !Array.isArray(body[change.SelfParam])
    ) {
      ids = this.live(model, zone)
        .filter(
          (r) =>
            Array.isArray(r.attrs[change.Field]) &&
            (r.attrs[change.Field] as unknown[]).map(String).some((v) => items.includes(v)),
        )
        .map((r) => r.id);
    }
    const changed: Rec[] = [];
    for (const id of ids) {
      const rec = this.store(model, zone).get(id);
      if (rec === undefined || rec.deleted) {
        throw new HttpError(404, `The ${model.name} ${id} was not found.`);
      }
      const before = structuredClone(rec.attrs);
      // An address the server booted with can't be unassigned (documented `ip_is_primary`).
      if (
        !set &&
        change.Field === "reserved_ip_ids" &&
        items.some((item) => rec.bootReservedIpIds?.includes(item))
      ) {
        throw new HttpError(409, "The address is the one the server booted with.", {
          code: "ip_is_primary",
        });
      }
      if (change.Items) {
        const current = Array.isArray(rec.attrs[change.Field])
          ? (rec.attrs[change.Field] as unknown[]).map(String)
          : [];
        // At most one firewall (attach_firewall, attach_<x>_firewall: live and documented).
        if (set && change.Field === "firewall_ids") {
          if (items.some((i) => current.includes(i))) {
            throw new HttpError(409, "The firewall is already attached.", {
              code: "already_attached",
            });
          }
          if (current.length > 0) {
            throw new HttpError(409, `The ${model.name} already has a firewall.`, {
              code: "firewall_limit_reached",
            });
          }
        }
        const without = current.filter((v) => !items.includes(v));
        rec.attrs[change.Field] = set ? [...without, ...items] : without;
      } else if (set) {
        const value = body[change.Param];
        if (op.wait !== undefined && this.pollsFor(op) > 0) {
          // The value lands when the wait settles (`server_type` after a rescale).
        } else {
          rec.attrs[change.Field] = value;
        }
      } else {
        rec.attrs[change.Field] = null;
      }
      rec.attrs.updated_at = this.now();
      this.startWait(api, model, op, rec, body, before);
      if (!change.Items && set && rec.pending !== undefined) {
        rec.pending.final[change.Field] ??= body[change.Param];
      }
      if (!change.Items && !set && rec.pending !== undefined) {
        rec.pending.final[change.Field] = null;
      }
      changed.push(rec);
    }
    return changed;
  }
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export class MockServer {
  readonly url: string;
  seq = 0;
  private readonly server: ReturnType<typeof Bun.serve>;
  private readonly tenants = new Map<string, Tenant>();
  /** Handler time, with BETTERSTACK_MOCK_PROFILE=1. */
  private readonly profile = { count: 0, ms: 0, max: 0 };
  private readonly sources = new Map<string, { tenant: Tenant; id: string }>();
  private readonly heartbeats = new Map<string, { tenant: Tenant; id: string }>();

  registerSource(key: string, tenant: Tenant, id: string): void {
    this.sources.set(key, { tenant, id });
  }

  registerHeartbeat(token: string, tenant: Tenant, id: string): void {
    this.heartbeats.set(token, { tenant, id });
  }
  private readonly models = loadModels();
  /** Requests no tenant claimed (unknown token, unknown API). */
  readonly unclaimed: RecordedRequest[] = [];

  constructor(readonly defaultZone = "us-west-2a") {
    this.server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => this.fetch(request),
    });
    this.server.unref();
    this.url = `http://127.0.0.1:${this.server.port}`;
  }

  /** Base URLs for `fromApiToken({ endpoints })`. */
  endpoints() {
    return {
      incidents: `${this.url}/incidents`,
      telemetry: `${this.url}/telemetry`,
      errors: `${this.url}/errors`,
      account: `${this.url}/account`,
      cloud: `${this.url}/cloud/{availability_zone}`,
    };
  }

  /** Every account (for rules that span Better Stack, such as status page subdomains). */
  allTenants(): Tenant[] {
    return [...this.tenants.values()];
  }

  /** The tenant for a token, created on first use. */
  tenant(token: string): Tenant {
    let tenant = this.tenants.get(token);
    if (tenant === undefined) {
      tenant = new Tenant(token, this, this.defaultZone);
      this.tenants.set(token, tenant);
    }
    return tenant;
  }

  stop(): void {
    void this.server.stop(true);
  }

  api(name: ApiName): ApiModel {
    const api = this.models.get(name);
    if (api === undefined) throw new Error(`mock: no ${name} API document`);
    return api;
  }

  /** A store name from a resource name, a catalog name (`Monitor`) or type id. */
  resourceName(api: ApiName, resource: string): string {
    return this.model(api, resource).name;
  }

  model(api: ApiName, resource: string): ResourceModel {
    const model = this.api(api);
    const direct = model.resources.get(resource);
    if (direct !== undefined) return direct;
    const short = resource.replace(/^BetterStack\./, "");
    for (const m of model.resources.values()) {
      if (
        m.catalog.some(
          (c) => c.typeId === resource || `${c.namespace}.${c.name}` === short || c.name === short,
        )
      ) {
        // Prefer the store whose own create the entry uses.
        const entry = m.catalog.find(
          (c) => c.typeId === resource || `${c.namespace}.${c.name}` === short || c.name === short,
        )!;
        const own = entry.operations.create ?? entry.operations.read;
        const owner = [...model.resources.values()].find((x) =>
          x.ops.some((o) => o.operationId === own),
        );
        return owner ?? m;
      }
    }
    throw new Error(`mock: ${api} has no resource ${resource}`);
  }

  /** The store an "other" operation belongs to, by its path prefix. */
  ownerOf(api: ApiModel, op: OperationSpec): ResourceModel | undefined {
    const firstVar = op.segments.findIndex((s) => /^\{.+\}$/.test(s));
    return firstVar < 0 ? undefined : resourceAtPrefix(api, op.segments.slice(0, firstVar + 1));
  }

  route(api: ApiModel, method: string, path: string) {
    const segments = path.replace(/^\//, "").split("/");
    for (const op of api.routes) {
      if (op.method !== method || op.segments.length !== segments.length) continue;
      const vars: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < segments.length; i++) {
        const want = op.segments[i]!;
        if (/^\{.+\}$/.test(want)) vars[want.slice(1, -1)] = decodeURIComponent(segments[i]!);
        else if (want !== segments[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { op, vars };
    }
    return undefined;
  }

  private async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const [, prefix, ...rest] = url.pathname.split("/");
    // The data plane: a source's ingesting host, a heartbeat's URL.
    if (prefix === "ingest" && rest[0] !== undefined && this.sources.has(rest[0])) {
      const { tenant, id } = this.sources.get(rest[0])!;
      return tenant.ingest(request, id, `/${rest.slice(1).join("/")}`.replace(/\/$/, "") || "/");
    }
    const heartbeat = /^\/api\/v1\/heartbeat\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (heartbeat !== null) {
      const found = this.heartbeats.get(heartbeat[1]!);
      if (found === undefined) return text(404, "Not Found");
      return found.tenant.heartbeat(request, found.id, (heartbeat[2] ?? "").replace(/\/$/, ""));
    }
    const apiName = prefix as ApiName;
    if (!this.models.has(apiName)) {
      return json(404, { errors: `mock: unknown API prefix /${prefix}` });
    }
    let zone: string | undefined;
    let pathParts = rest;
    if (apiName === "cloud") {
      zone = rest[0];
      pathParts = rest.slice(1);
    }
    const path = `/${pathParts.join("/")}`;
    const auth = request.headers.get("authorization") ?? "";
    const token = /^Bearer (.+)$/.exec(auth)?.[1];
    const tenant = token === undefined ? undefined : this.tenants.get(token);
    if (tenant === undefined) {
      this.unclaimed.push({
        seq: ++this.seq,
        api: apiName,
        method: request.method,
        path,
        query: Object.fromEntries(url.searchParams),
        body: undefined,
        operationId: undefined,
        verb: undefined,
        resource: undefined,
        zone,
        status: 401,
      });
      return json(
        401,
        errorBody(
          apiName,
          401,
          apiName === "cloud" ? "Invalid API token." : "Invalid Team API token.",
        ),
      );
    }
    try {
      if (process.env.BETTERSTACK_MOCK_PROFILE === "1") {
        const started = performance.now();
        const response = await tenant.handle(request, url, apiName, zone, path);
        const ms = performance.now() - started;
        this.profile.count += 1;
        this.profile.ms += ms;
        if (ms > this.profile.max) this.profile.max = ms;
        if (this.profile.count % 2000 === 0) {
          console.error(
            `[mock profile] ${this.profile.count} requests, avg ${(this.profile.ms / this.profile.count).toFixed(2)} ms, max ${this.profile.max.toFixed(1)} ms`,
          );
        }
        return response;
      }
      return await tenant.handle(request, url, apiName, zone, path);
    } catch (error) {
      // A mock bug: answer loudly, never hang.
      return json(
        500,
        errorBody(apiName, 500, `mock error: ${String((error as Error)?.stack ?? error)}`),
      );
    }
  }
}
