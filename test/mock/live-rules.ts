/**
 * Behaviour observed on the real APIs (2026-12-01, a test team and the Cloud
 * zone us-west-2a) that the documents do not describe. Each rule names the
 * observation it reproduces. The server applies them on top of the
 * spec-driven behaviour; knobs in `MockOptions` turn the opt-in ones on.
 */
import { resolve, type Json } from "./spec.ts";

type Schemas = Record<string, Json>;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

// ---------------------------------------------------------------------------
// Coercion (Incidents, Telemetry, Errors are Rails apps: they cast, not refuse)
// ---------------------------------------------------------------------------

/** Rails' `ActiveModel::Type::Boolean` false values; everything else casts to true. */
const FALSE_VALUES = new Set(["0", "f", "false", "off", "no", "n", "F", "FALSE", "OFF", "NO"]);

export interface CoercionIssue {
  readonly field: string;
  readonly message: string;
}

const typesOf = (s: Json): string[] =>
  s?.type === undefined ? [] : Array.isArray(s.type) ? s.type : [s.type];

/**
 * Integer members observed to be cast rather than validated: a group's
 * `sort_index` (`1.5` -> `1`, `"abc"` -> `0`) and a status page section's
 * `position` (`1.5` accepted). Other integers keep the schema's 422: a model
 * that validates `only_integer` refuses `1.5` before casting.
 */
const CAST_INTEGERS = new Set(["sort_index", "position"]);

/**
 * The body the API stores: a cast integer (see {@link CAST_INTEGERS}) sent
 * as `1.5` is `1`, as `"abc"` is `0`; a boolean sent as `"yes"` is `true`
 * (observed live on `email`). Values of the declared type pass unchanged.
 */
export const coerce = (
  schemas: Schemas,
  schema: Json,
  value: unknown,
  depth = 0,
  key?: string,
): unknown => {
  const s = resolve(schemas, schema);
  if (s === undefined || s === null || typeof s !== "object" || depth > 16) return value;
  if (value === null || value === undefined) return value;
  const types = typesOf(s);
  if (
    types.includes("integer") &&
    !types.includes("string") &&
    key !== undefined &&
    CAST_INTEGERS.has(key)
  ) {
    if (typeof value === "number" && !Number.isInteger(value)) return Math.trunc(value);
    if (typeof value === "string") {
      const n = Number.parseInt(value, 10);
      return Number.isNaN(n) ? 0 : n;
    }
    if (typeof value === "boolean") return value ? 1 : 0;
  }
  if (types.includes("boolean") && !types.includes("string")) {
    if (typeof value === "string") return value === "" ? null : !FALSE_VALUES.has(value);
    if (typeof value === "number") return value !== 0;
  }
  if (Array.isArray(value)) {
    return s.items === undefined ? value : value.map((v) => coerce(schemas, s.items, v, depth + 1));
  }
  if (isRecord(value)) {
    const properties: Record<string, Json> = {};
    const collect = (x: Json, d: number) => {
      const r = resolve(schemas, x);
      if (!r || typeof r !== "object" || d > 8) return;
      Object.assign(properties, r.properties ?? {});
      for (const part of [...(r.allOf ?? []), ...(r.anyOf ?? []), ...(r.oneOf ?? [])])
        collect(part, d + 1);
    };
    collect(s, 0);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = k in properties ? coerce(schemas, properties[k], v, depth + 1, k) : v;
    }
    return out;
  }
  return value;
};

/**
 * Members the live API validates before casting: a status page section's
 * `position` (stored as `sort_index`): `"abc"` -> `{"errors":{"sort_index":
 * ["is not a number"]}}`, `-1` -> 422 naming `sort_index`; `1.5` is accepted.
 */
export const preCoercionIssues = (operationId: string, body: unknown): CoercionIssue[] => {
  if (!/^(create|update)_status_page_section$/.test(operationId) || !isRecord(body)) return [];
  const position = body.position;
  if (position === undefined || position === null) return [];
  if (typeof position === "string" && Number.isNaN(Number(position))) {
    return [{ field: "sort_index", message: "is not a number" }];
  }
  if (Number(position) < 0) {
    return [{ field: "sort_index", message: "must be greater than or equal to 0" }];
  }
  return [];
};

// ---------------------------------------------------------------------------
// Validation the documents don't state
// ---------------------------------------------------------------------------

/**
 * A blank `name` is refused on monitor, heartbeat and severity groups
 * (live: 422 `{"errors":{"name":["can't be blank"]}}`), while source,
 * dashboard, exploration and application groups accept blank and
 * 400-character names.
 */
export const BLANK_NAME_REFUSED = new Set([
  "create_monitor_group",
  "update_monitor_group",
  "create_heartbeat_group",
  "update_heartbeat_group",
  "create_severity_group",
  "update_severity_group",
]);

/** Updates that really require `name` (live: 422 "missing some required attributes: name"). */
export const UPDATE_REQUIRES_NAME = new Set(["update_source_group", "update_application_group"]);

/**
 * Members an update ignores (live: `heartbeat_group_id: null` on a
 * heartbeat update leaves it in its group).
 */
export const IGNORED_NULLS: Record<string, readonly string[]> = {
  // Also `""` (live): see `isIgnored`.
  update_heartbeat: ["heartbeat_group_id"],
};

// ---------------------------------------------------------------------------
// Plan gating (knob `plan: "free"`)
// ---------------------------------------------------------------------------

const webhook = (what: string) =>
  `You can't add a ${what} webhook. Please upgrade your account to add ${what} webhooks.`;

/** The free plan's refusals (403, `{"errors": message}`), exactly as the live API words them. */
export const FREE_PLAN_REFUSALS: Record<string, string> = {
  create_escalation_policy:
    "Cannot create escalation policy. Please upgrade your account to use escalation policies.",
  create_catalog_relation:
    "You can't add a Catalog relation. Please upgrade your account to add Catalog relations.",
  create_incidents_amazon_sns_integration:
    "Cannot add incoming webhook. Please upgrade your account to create incidents via incoming webhooks.",
  create_incidents_incoming_webhook_integration:
    "Cannot add incoming webhook. Please upgrade your account to create incidents via incoming webhooks.",
  create_incidents_incoming_email_integration:
    "Cannot add e-mail integration. Please upgrade your account to create incidents via e-mail.",
  create_incidents_grafana_integration: webhook("Grafana"),
  create_incidents_aws_cloudwatch_integration: webhook("AWS Cloudwatch"),
  create_incidents_azure_integration: webhook("Azure"),
  create_incidents_datadog_integration: webhook("Datadog"),
  create_incidents_google_monitoring_integration: webhook("Google monitoring"),
  create_incidents_new_relic_integration: webhook("New Relic"),
  create_incidents_prometheus_integration: webhook("prometheus"),
  create_incidents_elastic_integration:
    "You can't add a Elastic integration. Please upgrade your account to add Elastic integrations.",
  create_incidents_outgoing_pagerduty_integration:
    "You can't add a PagerDuty integration. Please upgrade your account to add PagerDuty webhooks.",
  create_incidents_splunk_on_call_integration:
    "You can't add a Splunk OnCall integration. Please upgrade your account to add Splunk OnCall webhooks.",
  create_incidents_outgoing_webhook_integration:
    "Cannot add outgoing webhook. Please upgrade your account to create an outgoing webhook.",
};

/** The free plan allows one on-call schedule per team. */
export const SECOND_SCHEDULE_REFUSAL =
  "Your plan includes one on-call schedule per team. Upgrade your plan to add more.";

/**
 * A Kubernetes cluster applies networks and firewalls to its workers only
 * (observed live, 2026-12-01): while it has no ready worker,
 * `attach_`/`detach_kubernetes_cluster_network` and `_firewall` answer `202` and
 * change nothing, and a create drops `network_ids` / `firewall_ids`; with a
 * worker the change shows on the next read. The mock has no workers of its
 * own: a test gives a cluster some by setting its `nodes_ready`.
 */
export const APPLIED_TO_WORKERS: Record<string, readonly string[]> = {
  kubernetes_cluster: ["network_ids", "firewall_ids"],
};

/** Whether a record has a ready worker (see {@link APPLIED_TO_WORKERS}). */
export const hasReadyWorker = (attrs: Record<string, unknown>): boolean =>
  Number(attrs.nodes_ready ?? 0) > 0;
