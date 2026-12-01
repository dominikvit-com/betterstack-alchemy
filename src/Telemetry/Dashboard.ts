import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import { variablesMatch } from "../internal/fields.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";

/** Props of {@link Dashboard}. */
export interface DashboardProps
  extends Omit<Telemetry.CreateDashboardRequest, "teamId" | "name">, TeamProp {
  /** Dashboard name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link Dashboard}: the dashboard as the API returns it (with chart and section summaries). */
export interface DashboardAttributes extends Telemetry.Dashboard {}

/** Props for {@link Dashboard.lookup}: find a dashboard this stack doesn't manage. */
export type DashboardLookup =
  | {
      /** The dashboard's id: the number in its web app address, `…/dashboards/1234`. */
      id: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The dashboard's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type Dashboard = Resource<
  "BetterStack.Telemetry.Dashboard",
  DashboardProps,
  DashboardAttributes,
  never,
  Providers,
  DashboardLookup
>;

/**
 * A dashboard of charts over logs, metrics and traces. The dashboard holds
 * the range, refresh interval and query variables; its charts and sections
 * are their own resources ({@link DashboardChart}, {@link DashboardSection})
 * that reference it by `dashboardId`, and the typed {@link Chart} helpers
 * build their queries.
 *
 * A dashboard can also start from a template (`templateId`, from the
 * dashboard templates list) or be set up for a source (`sourceId`): both are
 * create-only and never returned, so changing one replaces the dashboard.
 * `name` defaults to a generated unique name; removing `dashboardGroupId`
 * clears it. `variables` are matched by name against the live dashboard,
 * ignoring the built-in `time`, `start_time`, `end_time` and `source`
 * variables the API adds; a change sends them all (an update replaces the
 * list, and a variable you drop is removed).
 *
 * Bringing a dashboard built in the web app under the stack: declare it
 * with its exact `name` and deploy with `--adopt` (it is taken over, not
 * recreated), or reference it read-only with `Dashboard.lookup({ id })`,
 * the number in its address.
 *
 * @see https://betterstack.com/docs/logs/api/dashboards/list/
 * @see https://betterstack.com/docs/logs/dashboards/variables/
 *
 * ### A dashboard with charts
 * **Example:** Errors over time, an error count, and a runbook
 * ```typescript
 * const Chart = BetterStack.Telemetry.Chart;
 * const app = yield* BetterStack.Telemetry.Dashboard("app", {
 *   name: "Production app",
 *   dateRangeFrom: "now-6h",
 *   dateRangeTo: "now",
 * });
 * const errors = `${Chart.json("level")} = 'error'`;
 * yield* BetterStack.Telemetry.DashboardChart("errors", {
 *   dashboardId: app.id,
 *   ...Chart.line({ name: "Errors", sql: Chart.timeSeries({ where: errors }) }),
 *   x: 0, y: 0, w: 8, h: 4,
 * });
 * yield* BetterStack.Telemetry.DashboardChart("error-count", {
 *   dashboardId: app.id,
 *   ...Chart.number({
 *     name: "Errors",
 *     sql: Chart.total({ where: errors }),
 *     settings: { colorMode: "high_red", colorUpperThreshold: 100, colorLowerThreshold: 10 },
 *   }),
 *   x: 8, y: 0, w: 4, h: 4,
 * });
 * yield* BetterStack.Telemetry.DashboardChart("runbook", {
 *   dashboardId: app.id,
 *   ...Chart.markdown("On call? Start with the [runbook](https://wiki.example.com/runbook)."),
 *   x: 0, y: 4, w: 12, h: 2,
 * });
 * ```
 *
 * ### Variables
 * **Example:** A select variable the charts filter by
 * ```typescript
 * yield* BetterStack.Telemetry.Dashboard("by-env", {
 *   name: "By environment",
 *   variables: [
 *     { name: "env", variableType: "select_value", defaultValues: ["production", "staging"] },
 *   ],
 * });
 * ```
 *
 * ### Looking up an existing dashboard
 * **Example:** Reference a dashboard built in the web app
 * ```typescript
 * const existing = BetterStack.Telemetry.Dashboard.lookup({ id: "1234" });
 * ```
 *
 * **Example:** Reference a dashboard by name (fails with `AmbiguousLookup` when several share it)
 * ```typescript
 * const overview = BetterStack.Telemetry.Dashboard.lookup({ name: "Service overview" });
 * ```
 *
 * @resource
 * @product Telemetry
 */
export const Dashboard = Resource<Dashboard>("BetterStack.Telemetry.Dashboard");

export const DashboardProvider = () =>
  crud(Dashboard, {
    ops: {
      create: Telemetry.createDashboard,
      read: Telemetry.getDashboard,
      update: Telemetry.updateDashboard,
      delete: Telemetry.deleteDashboard,
      list: Telemetry.listDashboard,
    },
    key: (dashboard) => ({ id: dashboard.id }),
    physicalName: { prop: "name" },
    nullOnRemove: ["dashboardGroupId"],
    inPlace: {
      // Matched by name against the live list, ignoring the built-in variables the API adds.
      variables: {
        onCreate: true,
        matches: variablesMatch,
        set: (dashboard, variables) =>
          Telemetry.updateDashboard({ id: dashboard.id, teamId: dashboard.teamId, variables }),
      },
    },
    // Adopt a dashboard with the same explicit name (one built in the web app).
    adoptBy: {
      match: (props) =>
        props.name === undefined ? undefined : (dashboard) => dashboard.name === props.name,
    },
    lookup: { match: (lookup, dashboard) => "name" in lookup && dashboard.name === lookup.name },
    stables: ["id", "teamId", "createdAt", "url"],
  });
