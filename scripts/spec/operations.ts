/**
 * Every SDK operation, classified (`spec/catalog.json` `operations`): what the
 * package does with it, or why it does nothing with it.
 *
 * - `lifecycle`: a resource's create/read/update/delete/list or in-place
 *   action (catalog rows), or another provider-side use in `src/`;
 * - `reference`: a data source's read or list (catalog data sources);
 * - `binding`: called at runtime by a binding or layer in `src/`;
 * - `action-not-modelled`: a configuration action the package could model
 *   but doesn't (yet), with the reason;
 * - `out-of-scope`: runtime data or one-off actions that aren't
 *   infrastructure, with the reason.
 *
 * The first three are derived (catalog rows, and identifiers used in `src/`
 * outside `src/sdk/services/`); the last two come from {@link RULES}.
 * `scripts/spec/check.ts` fails on an operation no rule classifies.
 */

export type OperationClass =
  | "lifecycle"
  | "reference"
  | "binding"
  | "action-not-modelled"
  | "out-of-scope";

export interface ClassifiedOperation {
  readonly spec: string;
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly class: OperationClass | null;
  readonly reason: string;
}

interface Rule {
  /** The spec document (`spec/openapi/incidents.json`), or any when omitted. */
  readonly spec?: string;
  readonly match: RegExp;
  readonly class: "action-not-modelled" | "out-of-scope" | "binding";
  readonly reason: string;
}

/** Hand classification of what no resource, data source or binding calls. First match wins. */
export const RULES: readonly Rule[] = [
  // Cloud
  {
    spec: "spec/openapi/cloud.json",
    match: /^list_([a-z_]+_)?event$/,
    class: "out-of-scope",
    reason: "An instance's event history: read-only operational data, not configuration.",
  },
  {
    spec: "spec/openapi/cloud.json",
    match: /^(create|list)_kubernetes_snapshot$/,
    class: "action-not-modelled",
    reason:
      "On-demand cluster snapshots are not modelled (KubernetesScheduledSnapshot manages the schedule).",
  },
  {
    spec: "spec/openapi/cloud.json",
    match: /^(list|update)_server_public_ip$/,
    class: "action-not-modelled",
    reason: "Per-address settings of a server's public IPs (reverse DNS) are not modelled.",
  },
  // Account
  {
    spec: "spec/openapi/account.json",
    match: /^(get_pricing|(get|list)_usage|get_payment)$/,
    class: "out-of-scope",
    reason: "Prices, usage and invoices: billing data to read, not configuration.",
  },
  {
    spec: "spec/openapi/account.json",
    match: /^(search_documentation|get_documentation_article|submit_feedback)$/,
    class: "out-of-scope",
    reason: "Searching the documentation and sending feedback: nothing to deploy.",
  },
  {
    spec: "spec/openapi/account.json",
    match: /^(create|get)_secret$/,
    class: "out-of-scope",
    reason: "One-time links that hand a secret to a person or program: gone once read.",
  },
  // Ingest
  {
    spec: "spec/manual/ingest.json",
    match: /^export_otlp_(logs|metrics|traces)$/,
    class: "binding",
    reason:
      "Sent by Telemetry.otlpLayer / Telemetry.Export through Effect's OTLP exporters, not the SDK operation.",
  },
  // Errors
  {
    spec: "spec/openapi/errors.json",
    match: /^create_errors_(github|jira|linear|slack)_integration$/,
    class: "action-not-modelled",
    reason:
      "Connecting needs the vendor's OAuth consent in the web app; the integration resources take over a connected one.",
  },
  {
    spec: "spec/openapi/errors.json",
    match: /^update_errors_github_integration$/,
    class: "action-not-modelled",
    reason: "No Errors.GitHubIntegration resource (the Terraform provider has none either).",
  },
  {
    spec: "spec/openapi/errors.json",
    match:
      /^((get|list|update)_error|(create|list)_error_comment|(create|delete|link)_error_issue|(list|delete)_ignored_error|(get|list)_application_metric|(get|list)_rum_[a-z_]+)$/,
    class: "out-of-scope",
    reason:
      "Error and RUM data (errors, comments, linked issues, sessions, users, metrics) and triage on it: runtime data, not infrastructure.",
  },
  {
    spec: "spec/openapi/errors.json",
    match: /^applications_application_group$/,
    class: "out-of-scope",
    reason: "A group's member listing: membership is read from each Application.",
  },
  // Incidents
  {
    spec: "spec/openapi/incidents.json",
    match: /^(availability_(heartbeat|monitor)|response_times_monitor)$/,
    class: "out-of-scope",
    reason: "Availability and response-time reports: operational data, not configuration.",
  },
  {
    spec: "spec/openapi/incidents.json",
    match:
      /^(heartbeats_heartbeat_group|monitors_monitor_group|severities_severity_group|status_pages_status_page_group|escalation_policies_escalation_policy_group)$/,
    class: "out-of-scope",
    reason: "A group's member listing: membership is read from each member resource.",
  },
  {
    spec: "spec/openapi/incidents.json",
    match:
      /^((get|list|update|delete)_incident|(escalate|reopen|timeline|execution_log|escalation_options)_incident|(create|get|list|update|delete)_incident_comment|(create|get|list|update)_incident_group|ungroup_incident_group|list_incident_grouping_change)$/,
    class: "out-of-scope",
    reason:
      "Handling incidents is runtime work (the CreateIncident/AcknowledgeIncident/ResolveIncident bindings open and close them).",
  },
  {
    spec: "spec/openapi/incidents.json",
    match: /^(get|list|update|delete)_status_(report|update)$/,
    class: "action-not-modelled",
    reason:
      "Reports are posted at runtime by the CreateStatusReport/CreateStatusUpdate bindings; reading, editing or deleting them is not modelled.",
  },
  {
    spec: "spec/openapi/incidents.json",
    match: /^(create|get|list|update|delete|replace)_on_call_event$/,
    class: "action-not-modelled",
    reason: "One-off on-call overrides are runtime scheduling, not modelled.",
  },
  {
    spec: "spec/openapi/incidents.json",
    match: /^(create|get|list|update|delete)_catalog_attribute$/,
    class: "action-not-modelled",
    reason:
      "Attributes are declared with their CatalogRelation (its `attributes`, sent in its body).",
  },
  {
    spec: "spec/openapi/incidents.json",
    match: /^batch_(create|delete|replace|upsert)_catalog_record$/,
    class: "action-not-modelled",
    reason: "Bulk record writes: CatalogRecord manages one record each.",
  },
  {
    spec: "spec/openapi/incidents.json",
    match: /^(create|get)_file_upload$/,
    class: "out-of-scope",
    reason: "Uploads for incident attachments: runtime data.",
  },
  {
    spec: "spec/openapi/incidents.json",
    match: /^(get|update|delete)_(holiday_mode|team_maintenance)$/,
    class: "action-not-modelled",
    reason:
      "Team-wide toggles (holiday mode, a team maintenance window) that switch alerting off: not modelled.",
  },
  {
    spec: "spec/openapi/incidents.json",
    match:
      /^(create_incidents_(jira|linear|slack)_integration|update_incidents_slack_integration)$/,
    class: "action-not-modelled",
    reason:
      "Connecting needs the vendor's OAuth consent in the web app; no Incidents resource takes these over yet.",
  },
  {
    spec: "spec/openapi/incidents.json",
    match: /^(get|list)_third_party_service$/,
    class: "action-not-modelled",
    reason:
      "The catalogue of third-party status pages has no data source yet (ids are passed as strings).",
  },
  // Telemetry
  {
    spec: "spec/openapi/telemetry.json",
    match: /^(create|get|list|update|delete)_on_(chart|exploration)_alert$/,
    class: "action-not-modelled",
    reason:
      "The same alerts as the Alert resource's `/alerts` endpoints, addressed through their chart or exploration.",
  },
  {
    spec: "spec/openapi/telemetry.json",
    match: /^get_by_id_dashboard_(chart|section)$/,
    class: "action-not-modelled",
    reason:
      "A second address of the same objects: DashboardChart/DashboardSection use the dashboard-scoped endpoints.",
  },
  {
    spec: "spec/openapi/telemetry.json",
    match:
      /^((create|get|list|update|delete)_dashboard_chart_comment|list_dashboard_version|rollback_dashboard|import_dashboard|layout_dashboard|preview_alert)$/,
    class: "action-not-modelled",
    reason:
      "One-off dashboard actions (comments, versions, rollback, import, layout) and alert previews: not modelled.",
  },
  {
    spec: "spec/openapi/telemetry.json",
    match:
      /^((get|list)_(trace|service|log_pattern|metric|on_source_metric)|get_service_map|list_service_operation|list_source_field_value|(hosts|databases)_collector)$/,
    class: "out-of-scope",
    reason:
      "Ingested data and what was discovered from it (traces, services, log patterns, metrics, field values, collector hosts): runtime data.",
  },
  {
    spec: "spec/openapi/telemetry.json",
    match: /^(dashboards_dashboard_group|explorations_exploration_group|sources_source_group)$/,
    class: "out-of-scope",
    reason: "A group's member listing: membership is read from each member resource.",
  },
];

/** The camelCase SDK function name of an operationId (`list_kafka_event` -> `listKafkaEvent`). */
const camel = (id: string) => id.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/**
 * Classify `ops` (every operation of every spec document): catalog rows first, then uses in
 * `sources` (`[relative path, text]` of `src/` files outside `src/sdk/services/`), then {@link RULES}.
 */
export const classifyOperations = (
  ops: ReadonlyArray<{ spec: string; operationId: string; method: string; path: string }>,
  catalog: { resources: readonly any[]; dataSources: readonly any[]; cloudCore?: readonly any[] },
  sources: ReadonlyArray<readonly [string, string]>,
): ClassifiedOperation[] => {
  const strings = (value: unknown, into: Set<string>): Set<string> => {
    if (typeof value === "string") into.add(value);
    else if (Array.isArray(value)) for (const v of value) strings(v, into);
    else if (value !== null && typeof value === "object")
      for (const v of Object.values(value)) strings(v, into);
    return into;
  };
  const lifecycle = new Set<string>();
  for (const row of [...catalog.resources, ...(catalog.cloudCore ?? [])])
    strings([row.operations, row.inPlaceOperations, row.extraOperations], lifecycle);
  const reference = new Set<string>();
  for (const row of catalog.dataSources) strings([row.operations, row.extraReads], reference);

  return ops.map((op) => {
    const base = { spec: op.spec, operationId: op.operationId, method: op.method, path: op.path };
    if (lifecycle.has(op.operationId))
      return { ...base, class: "lifecycle", reason: "A catalog resource's operation." };
    if (reference.has(op.operationId))
      return { ...base, class: "reference", reason: "A catalog data source's read or list." };
    const word = new RegExp(`\\b${camel(op.operationId)}\\b`);
    const users = sources.filter(([, text]) => word.test(text)).map(([file]) => file);
    if (users.length > 0) {
      const runtime = users.filter((f) => /Http\.ts$|Bindings\.ts$|\/sdk\/(?!services\/)/.test(f));
      return runtime.length > 0
        ? {
            ...base,
            class: "binding",
            reason: `Called at runtime by ${runtime.sort().join(", ")}.`,
          }
        : { ...base, class: "lifecycle", reason: `Used by ${users.sort().join(", ")}.` };
    }
    const rule = RULES.find(
      (r) => (r.spec === undefined || r.spec === op.spec) && r.match.test(op.operationId),
    );
    return rule === undefined
      ? { ...base, class: null, reason: "Unclassified: add a rule in scripts/spec/operations.ts." }
      : { ...base, class: rule.class, reason: rule.reason };
  });
};
