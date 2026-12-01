import * as fs from "node:fs";
import * as path from "node:path";
/**
 * Every secret the catalog names (`spec/catalog.json` `sensitiveFields`, plus
 * the `writeOnlyFields` that hold secrets) is a sensitive member of the
 * generated schemas: in the create/update request where the request has it,
 * and in the read response where the response returns it. A field present in
 * neither direction fails too, so a renamed member cannot slip through.
 *
 * Write-only fields that are not secrets (ids, modes, environments: the API
 * just doesn't echo them), and secrets the SDK never exposes, are listed in
 * {@link NOT_SECRET} with the reason; {@link EXTRA} adds secrets the catalog
 * does not list.
 */
import { expect, it } from "@alchemy.run/test";
import { getProps, resolveNode } from "@distilled.cloud/core/annotations";
import { holdsSensitive } from "@distilled.cloud/core/sensitive";
import type * as AST from "effect/SchemaAST";
import * as Account from "../../src/sdk/services/account.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import * as Errors from "../../src/sdk/services/errors.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";

const modules: Record<string, Record<string, unknown>> = {
  account: Account,
  cloud: Cloud,
  errors: Errors,
  incidents: Incidents,
  telemetry: Telemetry,
};

/**
 * Write-only fields that are not secrets, by `<api>.<Resource>.<field>`: the
 * API accepts them on create but never echoes them back. Redacting them would
 * only hide ids and settings from the diff.
 */
const NOT_SECRET: Record<string, string> = {
  "cloud.KubernetesCluster.api_allowed_cidrs": "CIDR allow-list; not echoed, not a secret",
  "cloud.ObjectCache.firewall_ids": "firewall ids",
  "cloud.Postgres.database": "the initial database's name",
  "cloud.Server.public_ipv4": "whether to attach a public IPv4",
  "cloud.Server.reserved_ip_ids": "reserved IP ids",
  "cloud.SshKey.server_ids": "server ids",
  "errors.Release.environment": "release environment name",
  "errors.Release.team_id": "team id",
  "incidents.CatalogRelation.organization_id": "organization id",
  "incidents.Metadata.mode": "how values are merged",
  "incidents.OnCallRotation.apply_from": "a timestamp",
  "incidents.OnCallRotation.apply_from_timezone": "a time zone",
  "incidents.OutgoingWebhookIntegration.custom_webhook_template_attributes":
    "the template object; its secret members (auth_password, auth_username, headers) are checked one by one",
  "incidents.StatusPageGroup.organization_id": "organization id",
  "telemetry.Dashboard.resource_group_name": "a resource group name",
  "telemetry.Dashboard.source_id": "source id",
  "telemetry.Dashboard.template_id": "template id",
  "telemetry.Exploration.source_id": "source id",
  "telemetry.Exploration.source_type": "source type",
  "telemetry.ExtractedMetric.build_type": "how the metric is built",
  "telemetry.SourceAwsAccount.aws_account_id":
    "an AWS account id (the role ARN and external id are the secrets)",
  "telemetry.SourceGcpProject.gcp_account_id": "a GCP account id",
  "telemetry.SourceGcpProject.gcp_project_id": "a GCP project id",
  "telemetry.SourceGcpProject.gcp_project_number": "a GCP project number",
  // Secrets the SDK never exposes, so there is nothing to redact:
  "incidents.OutgoingWebhookIntegration.custom_webhook_template.auth_username":
    "returned only under JSON:API `included`, which the SDK does not model; the request side (custom_webhook_template_attributes.auth_username) is checked",
  "incidents.OutgoingWebhookIntegration.custom_webhook_template.headers_template[].value":
    "returned only under JSON:API `included`, which the SDK does not model; the request side (custom_webhook_template_attributes.headers_template[].value) is checked below",
};

/** Secret paths the catalog does not list but the SDK also redacts, checked the same way. */
const EXTRA: Record<
  string,
  { readonly api: string; readonly resource: string; readonly fields: readonly string[] }
> = {
  outgoingWebhookHeaders: {
    api: "incidents",
    resource: "OutgoingWebhookIntegration",
    fields: [
      "custom_webhook_template_attributes.headers_template[].value",
      "custom_webhook_template_attributes.set_headers[].value",
    ],
  },
  monitorProxy: { api: "incidents", resource: "Monitor", fields: ["proxy_host"] },
};

const camel = (s: string): string => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** An operation's generated input and output schemas (the runtime's own operation state). */
const schemasOf = (op: unknown): { input: AST.AST; output: AST.AST } | undefined => {
  const state = (op as Record<symbol, any> | undefined)?.[
    Symbol.for("@distilled.cloud/core/api/OperationState")
  ];
  const config = state?.configFn?.();
  return config ? { input: config.input.ast, output: config.output.ast } : undefined;
};

/** The non-null, non-undefined arms of a type. */
const arms = (ast: AST.AST): AST.AST[] => {
  const node = resolveNode(ast);
  if (node._tag === "Union") return node.types.flatMap(arms);
  if (node._tag === "Undefined" || (node._tag === "Literal" && (node as any).literal === null)) {
    return [];
  }
  return [node];
};

/**
 * The member at a catalog path (`custom_bucket.secret_access_key`,
 * `request_headers[].value`), TS names, or undefined when the schema has no
 * such member.
 */
const memberAt = (ast: AST.AST, field: string): AST.AST | undefined => {
  let current: AST.AST[] = [ast];
  for (const raw of field.split(".")) {
    const list = raw.endsWith("[]");
    const name = camel(list ? raw.slice(0, -2) : raw);
    const next: AST.AST[] = [];
    for (const node of current.flatMap(arms)) {
      const prop = getProps(node).find((p) => String(p.name) === name);
      if (prop === undefined) continue;
      if (!list) {
        next.push(prop.type);
        continue;
      }
      for (const arr of arms(prop.type)) {
        if (arr._tag === "Arrays") next.push(...(arr.rest ?? []), ...(arr.elements ?? []));
      }
    }
    if (next.length === 0) return undefined;
    current = next;
  }
  return current.length === 1 ? current[0] : (current.find((n) => holdsSensitive(n)) ?? current[0]);
};

const opName = (id: string): string => camel(id);

interface CatalogResource {
  readonly api: string;
  readonly name: string;
  readonly operations: Record<string, string | null | undefined>;
  readonly sensitiveFields?: readonly string[];
  readonly writeOnlyFields?: readonly string[];
}

const catalog: { resources: CatalogResource[] } = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, "../../spec/catalog.json"), "utf8"),
);

it(
  "marks every catalog secret sensitive in the generated schemas",
  () => {
    const problems: string[] = [];
    let checked = 0;
    for (const resource of catalog.resources) {
      const extra = Object.values(EXTRA)
        .filter((e) => e.api === resource.api && e.resource === resource.name)
        .flatMap((e) => e.fields);
      const fields = [
        ...new Set([
          ...(resource.sensitiveFields ?? []),
          ...(resource.writeOnlyFields ?? []),
          ...extra,
        ]),
      ];
      const module = modules[resource.api];
      for (const field of fields) {
        const key = `${resource.api}.${resource.name}.${field}`;
        if (key in NOT_SECRET) continue;
        checked++;
        let seen = 0;
        for (const kind of ["create", "update", "read"] as const) {
          const id = resource.operations[kind];
          if (!id) continue;
          const schemas = schemasOf(module?.[opName(id)]);
          if (schemas === undefined) {
            problems.push(`${key}: no generated operation ${id}`);
            continue;
          }
          const ast = memberAt(kind === "read" ? schemas.output : schemas.input, field);
          if (ast === undefined) continue;
          seen++;
          if (!holdsSensitive(ast)) {
            problems.push(`${key}: not sensitive in ${id} ${kind === "read" ? "output" : "input"}`);
          }
        }
        if (seen === 0) problems.push(`${key}: in no request or response schema`);
      }
    }
    expect(problems).toEqual([]);
    expect(checked > 40).toEqual(true);
  },
  { tags: ["unit", "sdk"] },
);
