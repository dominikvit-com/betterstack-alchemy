import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";

/** Props of {@link Alert}. */
export interface AlertProps
  extends Omit<Telemetry.CreateAlertRequest, "teamId" | "name">, TeamProp {
  /** Alert name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link Alert}: the alert as the API returns it. */
export interface AlertAttributes extends Telemetry.Alert {}

/** Props for {@link Alert.lookup}: find an alert this stack doesn't manage. */
export type AlertLookup =
  | {
      /** The alert's id. */
      id: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The alert's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Only alerts on this dashboard (a list filter). */
      dashboardId?: string;
      /** Only alerts on this chart (a list filter). */
      chartId?: string;
      /** Only alerts on this saved exploration (a list filter). */
      explorationId?: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type Alert = Resource<
  "BetterStack.Telemetry.Alert",
  AlertProps,
  AlertAttributes,
  never,
  Providers,
  AlertLookup
>;

/**
 * An alert on a {@link DashboardChart} (`dashboardId` + `chartId`) or a saved
 * {@link Exploration} (`explorationId`) — exactly one of the two — that
 * starts an incident when its condition holds: a `threshold` on the value, a
 * `relative` change, or an `anomaly_rrcf` deviation from the predicted value.
 *
 * Where the incident goes is `escalationTarget` (`current_team` by default,
 * or an escalation policy) and the per-alert `call`, `sms`, `email`, `push`
 * and `criticalAlert` channels. `paused: true` keeps it from checking.
 *
 * `name` defaults to a generated unique name. `dashboardId`, `chartId` and
 * `explorationId` are create-only: changing one replaces the alert.
 * Removing `value`, `stringValue`, `checkPeriod`, `incidentName`,
 * `incidentCause` or `metadata` from the config clears it.
 *
 * @see https://betterstack.com/docs/logs/api/alerts/list/
 *
 * ### Alerting on a chart
 * **Example:** An incident when errors pass 100 in 5 minutes
 * ```typescript
 * const Chart = BetterStack.Telemetry.Chart;
 * const app = yield* BetterStack.Telemetry.Source("app-logs", { platform: "http" });
 * const dashboard = yield* BetterStack.Telemetry.Dashboard("app", { name: "Production app" });
 * const errors = yield* BetterStack.Telemetry.DashboardChart("errors", {
 *   dashboardId: dashboard.id,
 *   ...Chart.line({
 *     name: "Errors",
 *     sql: Chart.timeSeries({ where: `${Chart.json("level")} = 'error'` }),
 *   }),
 * });
 * yield* BetterStack.Telemetry.Alert("error-spike", {
 *   name: "Error spike",
 *   dashboardId: dashboard.id,
 *   chartId: errors.id,
 *   alertType: "threshold",
 *   operator: "higher_than",
 *   value: 100,
 *   sourceVariable: Output.interpolate`source:${app.tableName}`,
 *   aggregationInterval: 300,
 *   checkPeriod: 60,
 *   confirmationPeriod: 300,
 *   recoveryPeriod: 300,
 *   email: true,
 * });
 * ```
 *
 * ### Alerting on an exploration
 * **Example:** A paused alert, ready to turn on
 * ```typescript
 * const rate = yield* BetterStack.Telemetry.Exploration("error-rate", {
 *   ...Chart.exploration(Chart.line({ sql: Chart.timeSeries() })),
 * });
 * yield* BetterStack.Telemetry.Alert("rate", {
 *   explorationId: rate.id,
 *   alertType: "threshold",
 *   operator: "higher_than",
 *   value: 1000,
 *   checkPeriod: 60,
 *   paused: true,
 * });
 * ```
 *
 * @resource
 * @product Telemetry
 */
export const Alert = Resource<Alert>("BetterStack.Telemetry.Alert");

export const AlertProvider = () =>
  crud(Alert, {
    ops: {
      create: Telemetry.createAlert,
      read: Telemetry.getAlert,
      update: Telemetry.updateAlert,
      delete: Telemetry.deleteAlert,
      list: Telemetry.listAlert,
    },
    key: (alert) => ({ id: alert.id }),
    physicalName: { prop: "name" },
    nullOnRemove: [
      "checkPeriod",
      "incidentCause",
      "incidentName",
      "metadata",
      "stringValue",
      "value",
    ],
    lookup: { match: (lookup, alert) => "name" in lookup && alert.name === lookup.name },
    stables: ["id", "teamId", "createdAt", "dashboardId", "chartId", "explorationId"],
  });
