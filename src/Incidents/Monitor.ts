import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link Monitor}: the Uptime API's monitor fields, camelCased. */
export interface MonitorProps extends Omit<Incidents.CreateMonitorRequest, "teamId">, TeamProp {}

/** Attributes of {@link Monitor}: the monitor as the API returns it. */
export interface MonitorAttributes extends Omit<Incidents.Monitor, "relationships"> {}

/** Props for {@link Monitor.lookup}: find a monitor this stack doesn't manage. */
export type MonitorLookup =
  | {
      /** The monitor's id. */
      id: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The URL (or host) the monitor checks. URLs aren't unique: more than one match fails with `AmbiguousLookup`. */
      url: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The monitor's pronounceable name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      pronounceableName: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type Monitor = Resource<
  "BetterStack.Incidents.Monitor",
  MonitorProps,
  MonitorAttributes,
  never,
  Providers,
  MonitorLookup
>;

/**
 * A Better Stack Uptime monitor: checks a URL, host or port on a schedule and
 * opens an incident when it fails. HTTP checks (`status`, `keyword`,
 * `expected_status_code`, …), `ping`, `tcp`/`udp`, mail ports, `dns` and
 * `playwright` scenarios.
 *
 * `authPassword` is never returned by the API: changes are detected against
 * the previous deploy's props, never against the live monitor. `teamId`
 * replaces the monitor when changed.
 *
 * @see https://betterstack.com/docs/uptime/api/create-a-new-monitor/
 *
 * ### Creating a monitor
 * **Example:** HTTP status check
 * ```typescript
 * const api = yield* BetterStack.Incidents.Monitor("api", {
 *   url: "https://api.example.com/health",
 *   monitorType: "status",
 *   checkFrequency: 60,
 * });
 * ```
 *
 * **Example:** Keyword check with basic auth
 * ```typescript
 * yield* BetterStack.Incidents.Monitor("admin", {
 *   url: "https://admin.example.com",
 *   monitorType: "keyword",
 *   requiredKeyword: "Dashboard",
 *   authUsername: "monitor",
 *   authPassword: Redacted.make(process.env.ADMIN_PASSWORD ?? ""),
 *   regions: ["us", "eu"],
 * });
 * ```
 *
 * ### Grouping monitors
 * **Example:** A monitor in a {@link MonitorGroup}
 * ```typescript
 * const group = yield* BetterStack.Incidents.MonitorGroup("public", { name: "Public endpoints" });
 * yield* BetterStack.Incidents.Monitor("site", {
 *   url: "https://example.com",
 *   monitorType: "status",
 *   monitorGroupId: group.id,
 * });
 * ```
 *
 * ### Looking up an existing monitor
 * **Example:** Reference a monitor by id
 * ```typescript
 * const existing = BetterStack.Incidents.Monitor.lookup({ id: "123456" });
 * ```
 *
 * **Example:** Reference a monitor by the URL it checks, or by its pronounceable name (either fails with `AmbiguousLookup` when several monitors match)
 * ```typescript
 * const api = BetterStack.Incidents.Monitor.lookup({ url: "https://api.example.com/health" });
 * const homepage = BetterStack.Incidents.Monitor.lookup({ pronounceableName: "Homepage" });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const Monitor = Resource<Monitor>("BetterStack.Incidents.Monitor");

export const MonitorProvider = () =>
  crud(Monitor, {
    ops: {
      create: Incidents.createMonitor,
      read: Incidents.getMonitor,
      update: Incidents.updateMonitor,
      delete: Incidents.deleteMonitor,
      list: Incidents.listMonitor,
    },
    key: (monitor) => ({ id: monitor.id }),
    toAttributes: ({ relationships: _, ...monitor }) => monitor,
    // Adopt a monitor with the same explicit name and URL.
    adoptBy: {
      match: (props) =>
        props.pronounceableName === undefined
          ? undefined
          : (monitor) =>
              monitor.pronounceableName === props.pronounceableName && monitor.url === props.url,
    },
    // By URL or by pronounceable name (the list filters on both).
    lookup: {
      match: (lookup, monitor) =>
        "url" in lookup
          ? monitor.url === lookup.url
          : "pronounceableName" in lookup && monitor.pronounceableName === lookup.pronounceableName,
    },
    stables: ["id", "teamId", "createdAt"],
    nullOnRemove: [
      "domainExpiration",
      "escalationPolicyId",
      "expirationEscalationPolicyId",
      "ipVersion",
      "maintenanceFrom",
      "maintenanceTo",
      "monitorGroupId",
      "playwrightScript",
      "port",
      "proxyHost",
      "proxyPort",
      "requestBody",
      "requiredKeyword",
      "sslExpiration",
      "teamWait",
      "url",
    ],
  });
