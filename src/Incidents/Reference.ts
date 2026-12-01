/**
 * Better Stack Incidents reference data: the addresses uptime monitors
 * probe from (to allowlist in firewalls), the Slack channels connected to a
 * team, and the state of an integration sign-in.
 *
 * Plain Effects over the SDK: use them in a stack program at plan time (the
 * providers bring the credentials) or in any Effect program given
 * `BetterStack.fromApiToken(...)` and an `HttpClient`. Lists are read in
 * full. Finders fail with the typed {@link ReferenceNotFound}.
 *
 * Errors stay typed (`ReferenceNotFound` and the SDK's tags) so plain Effect
 * code can branch on them. A stack program may only fail with
 * `ConfigError`, so inside `Alchemy.Stack(...)` end a plan-time read with
 * `Effect.orDie`: a miss then stops the plan, as a `lookup` that finds
 * nothing does.
 *
 * ```typescript
 * const { cidrs } = yield* BetterStack.Incidents.monitorIps({ clusters: ["eu", "us"] });
 * ```
 *
 * @see https://betterstack.com/docs/uptime/api/ip-addresses/
 */
import * as Effect from "effect/Effect";
import { collect, findOr, notFoundAsReference, referenceNotFound } from "../internal/reference.ts";
import type { BetterStackOpContext } from "../sdk/protocol.ts";
import * as Incidents from "../sdk/services/incidents.ts";

export { ReferenceNotFound, type ReferenceKind } from "../internal/reference.ts";

/** Which team to ask. */
export interface TeamOptions {
  /** Team, such as `t123`. Defaults to the credentials' team. */
  readonly teamId?: string | undefined;
}

const team = (options: TeamOptions | undefined) =>
  options?.teamId === undefined ? {} : { teamId: options.teamId };

// ---------------------------------------------------------------------------
// Monitor IP addresses
// ---------------------------------------------------------------------------

/** The addresses Better Stack monitors probe from, as {@link monitorIps} returns them. */
export interface MonitorIpList {
  /** Every cluster the API lists (`us`, `eu`, `as`, `au`, …), sorted, whatever `clusters` selected. */
  readonly allClusters: ReadonlyArray<string>;
  /** The selected clusters' addresses, by cluster. */
  readonly byCluster: Readonly<Record<string, ReadonlyArray<string>>>;
  /** The selected clusters' addresses, deduplicated and sorted (IPv4 and IPv6). */
  readonly ips: ReadonlyArray<string>;
  /** `ips` in CIDR notation (`/32` for IPv4, `/128` for IPv6), for firewall rules. */
  readonly cidrs: ReadonlyArray<string>;
}

/** Options of {@link monitorIps}. */
export interface MonitorIpOptions {
  /**
   * Only these clusters (the regions a monitor checks from, such as `us`,
   * `eu`, `as`, `au`). Omitted or empty selects every cluster. A cluster
   * the API doesn't list fails with {@link ReferenceNotFound}.
   */
  readonly clusters?: ReadonlyArray<string> | undefined;
}

const cidrOf = (ip: string) =>
  ip.includes("/") ? ip : ip.includes(":") ? `${ip}/128` : `${ip}/32`;

/**
 * The IP addresses Better Stack's uptime monitors probe from, grouped by
 * cluster. Allowlist them in the firewall in front of a monitored service
 * (a `Cloud.Firewall` rule, a security group, …). The list changes over
 * time, so read it on every deploy instead of copying it. It is public: no
 * team is involved.
 *
 * Equivalent of Terraform's `betterstack_ip_list` data source
 * (`filter_clusters` → `clusters`, `all_clusters`, `ips`).
 *
 * @see https://betterstack.com/docs/uptime/api/ip-addresses/
 *
 * **Example:** Allow HTTPS from the European and US monitors
 * ```typescript
 * const { cidrs } = yield* BetterStack.Incidents.monitorIps({ clusters: ["eu", "us"] });
 * const firewall = yield* BetterStack.Cloud.Firewall("monitors", {
 *   rules: [{ direction: "inbound", protocol: "tcp", portFrom: 443, ipAddresses: [...cidrs] }],
 * });
 * ```
 */
export const monitorIps = (options?: MonitorIpOptions) =>
  Effect.gen(function* () {
    const response = yield* Incidents.ipList({});
    const all: Record<string, ReadonlyArray<string>> = {};
    if (response !== null && typeof response === "object") {
      for (const [cluster, list] of Object.entries(response as Record<string, unknown>)) {
        if (Array.isArray(list)) {
          all[cluster] = list.filter((ip): ip is string => typeof ip === "string");
        }
      }
    }
    const allClusters = Object.keys(all).sort();
    const wanted =
      options?.clusters === undefined || options.clusters.length === 0
        ? allClusters
        : [...options.clusters];
    const unknown = wanted.filter((cluster) => !(cluster in all));
    if (unknown.length > 0) {
      return yield* referenceNotFound(
        "monitorIpCluster",
        unknown.join(", "),
        `the API lists ${allClusters.join(", ") || "no clusters"}`,
      );
    }
    const byCluster = Object.fromEntries(wanted.map((cluster) => [cluster, all[cluster]!]));
    const ips = [...new Set(wanted.flatMap((cluster) => all[cluster]!))].sort();
    return { allClusters, byCluster, ips, cidrs: ips.map(cidrOf) } satisfies MonitorIpList;
  });

// ---------------------------------------------------------------------------
// Slack
// ---------------------------------------------------------------------------

/**
 * Every Slack channel connected to the team. Slack integrations are created
 * by signing in to Slack in the web app (no API create), so this is how a
 * stack finds the one to reference, for example in an escalation policy step
 * or a status page.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-slack-integrations/
 *
 * **Example:**
 * ```typescript
 * const channels = (yield* BetterStack.Incidents.slackIntegrations()).map((s) => s.slackChannelName);
 * ```
 */
export const slackIntegrations = (
  options?: TeamOptions,
): Effect.Effect<
  Array<Incidents.IncidentsSlackIntegration>,
  Incidents.ListIncidentsSlackIntegrationError,
  BetterStackOpContext
> => collect(Incidents.listIncidentsSlackIntegration.items({ ...team(options) }));

/**
 * One Slack integration by id. Fails with {@link ReferenceNotFound} when the
 * team has none with that id.
 *
 * @see https://betterstack.com/docs/uptime/api/single-slack-integration/
 *
 * **Example:**
 * ```typescript
 * const slack = yield* BetterStack.Incidents.slackIntegration("123");
 * ```
 */
export const slackIntegration = (id: string, options?: TeamOptions) =>
  Incidents.getIncidentsSlackIntegration({ id, ...team(options) }).pipe(
    notFoundAsReference("slackIntegration", id),
  );

/** What {@link findSlackIntegration} looks for. */
export interface SlackIntegrationCriteria extends TeamOptions {
  /** The Slack channel's name, with or without the leading `#`. */
  readonly channelName: string;
}

/**
 * The Slack integration posting to a channel, by the channel's name (the
 * Terraform data source's `slack_channel_name`). Fails with
 * {@link ReferenceNotFound} when no integration posts there.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-slack-integrations/
 *
 * **Example:**
 * ```typescript
 * const slack = yield* BetterStack.Incidents.findSlackIntegration({ channelName: "#incidents" });
 * ```
 */
export const findSlackIntegration = (criteria: SlackIntegrationCriteria) =>
  Effect.gen(function* () {
    const name = criteria.channelName.replace(/^#/, "");
    const all = yield* slackIntegrations(criteria);
    return yield* findOr(
      all,
      (integration) => integration.slackChannelName?.replace(/^#/, "") === name,
      "slackIntegration",
      `#${name}`,
    );
  });

// ---------------------------------------------------------------------------
// Integration sign-ins
// ---------------------------------------------------------------------------

/**
 * The state of an integration sign-in (Slack, Linear or Jira) started from
 * the API: `status`, the `authorizationUrl` to open, and once it completes,
 * the `integrationId` of the connected integration. Fails with
 * {@link ReferenceNotFound} when the authorization doesn't exist (or has
 * expired and been removed).
 *
 * @see https://betterstack.com/docs/uptime/api/integration-authorizations/
 *
 * **Example:**
 * ```typescript
 * const auth = yield* BetterStack.Incidents.integrationAuthorization("42");
 * if (auth.status === "completed") console.log(auth.integrationId);
 * ```
 */
export const integrationAuthorization = (id: string, options?: TeamOptions) =>
  Incidents.getIncidentsIntegrationAuthorization({ id, ...team(options) }).pipe(
    notFoundAsReference("integrationAuthorization", id),
  );
