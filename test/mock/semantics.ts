/**
 * Validation rules the documents state only in prose (descriptions), for the
 * Cloud core. Each rule quotes the description it implements. They run
 * after schema validation and answer the same 422 shape. A rule here is
 * also a spec gap: the constraint belongs in the schema (`minimum`,
 * `maximum`, `pattern`, `minItems`), and the report lists it.
 */
import type { Issue } from "./schema.ts";

export interface SemanticContext {
  /** The live record of a resource in the request's zone, or undefined. */
  readonly find: (resource: string, id: string) => Record<string, unknown> | undefined;
  /** Path variables of the request. */
  readonly vars: Record<string, string>;
}

type Rule = (body: Record<string, unknown>, ctx: SemanticContext) => Issue[];

const invalid = (field: string, message: string): Issue => ({
  path: [field],
  kind: "invalid",
  message,
});

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const isIpv6 = (s: string) => s.includes(":") && /^[0-9a-fA-F:]+$/.test(s);
const OPENSSH =
  /^(ssh-(rsa|ed25519|dss)|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com) [A-Za-z0-9+/]+={0,3}( .*)?$/;

const port = (field: string, value: unknown): Issue[] =>
  typeof value === "number" && (value < 0 || value > 65535)
    ? [invalid(field, "must be from 0 to 65535")]
    : [];

const size = (value: unknown): Issue[] =>
  typeof value === "number" && (value < 1 || value > 3072)
    ? [invalid("size_gb", "must be from 1 to 3072")]
    : [];

/**
 * Not in the description (probed live, 2026-12-01): a source connection
 * needs an OpenTelemetry source on at least one side. `open_telemetry` with
 * `open_telemetry`, `http` or `vector` is accepted; `vector` with `vector`
 * and `http` with `http` are refused with this message.
 */
const sourceConnections = (
  platform: unknown,
  body: Record<string, unknown>,
  ctx: SemanticContext,
): Issue[] => {
  const ids = Array.isArray(body.connected_source_ids) ? body.connected_source_ids : [];
  if (platform === "open_telemetry") return [];
  return ids.flatMap((id, index) =>
    ctx.find("source", String(id))?.platform === "open_telemetry"
      ? []
      : [
          {
            path: [`connected_source_ids[${index}]`],
            kind: "invalid" as const,
            message: "is not a source this source can be connected to",
          },
        ],
  );
};

export const RULES: Record<string, Rule> = {
  create_source: (body, ctx) => sourceConnections(body.platform, body, ctx),
  update_source: (body, ctx) =>
    sourceConnections(ctx.find("source", ctx.vars.id ?? "")?.platform, body, ctx),
  // "Exactly one OpenSSH public key."
  create_ssh_key: (body) =>
    typeof body.public_key === "string" && !OPENSSH.test(body.public_key.trim())
      ? [invalid("public_key", "is not a valid OpenSSH public key")]
      : [],
  // "Accepts 0 to 128, and must fit the address family of `ip_prefix`."
  create_network: (body) => {
    const ip = String(body.ip_prefix ?? "");
    const length = body.ip_prefix_length;
    if (!IPV4.test(ip) && !isIpv6(ip)) return [invalid("ip_prefix", "is not an IP address")];
    if (typeof length === "number" && (length < 0 || length > (IPV4.test(ip) ? 32 : 128))) {
      return [invalid("ip_prefix_length", "doesn't fit the address family of ip_prefix")];
    }
    return [];
  },
  // "in CIDR notation ... The list can't be empty."; "from `0` to `65535`"; "from `port_from` to `65535`".
  create_firewall_rule: (body) => {
    const issues: Issue[] = [];
    const ips = Array.isArray(body.ip_addresses) ? body.ip_addresses : [];
    if (ips.length === 0) issues.push(invalid("ip_addresses", "can't be empty"));
    // The description says "in CIDR notation", but the live API accepts any
    // string here (observed 2026-12-01: `["not-an-address"]` creates a rule),
    // so the mock does not check it either.
    issues.push(...port("port_from", body.port_from), ...port("port_to", body.port_to));
    if (
      typeof body.port_to === "number" &&
      typeof body.port_from === "number" &&
      body.port_to < body.port_from
    ) {
      issues.push(invalid("port_to", "must be at least port_from"));
    }
    return issues;
  },
  // "from 1 to 3072"
  create_volume: (body) => size(body.size_gb),
  // "from 1 to 3072. Can't shrink."
  resize_volume: (body, ctx) => {
    const volume = ctx.find("volume", ctx.vars.id ?? "");
    const current = volume?.size_gb;
    return [
      ...size(body.size_gb),
      ...(typeof current === "number" && typeof body.size_gb === "number" && body.size_gb < current
        ? [invalid("size_gb", "can't shrink")]
        : []),
    ];
  },
  // "The server must already be attached to the network."
  create_server_private_ip: (body, ctx) => {
    const network = String(body.network_id ?? "");
    if (ctx.find("network", network) === undefined) return [invalid("network_id", "doesn't exist")];
    const server = ctx.find("server", ctx.vars.server_id ?? "");
    const attached = Array.isArray(server?.network_ids) ? server.network_ids.map(String) : [];
    return attached.includes(network)
      ? []
      : [invalid("network_id", "the server isn't attached to this network")];
  },
};
