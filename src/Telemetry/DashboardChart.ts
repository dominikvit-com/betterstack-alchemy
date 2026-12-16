import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { crud } from "../internal/crud.ts";
import { listWithParent, withParent } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import { unpaged } from "../internal/unpaged.ts";
import type { Providers } from "../Providers.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";

/** Props of {@link DashboardChart}. Build `chartType`, `queries` and `settings` with {@link Chart}. */
export interface DashboardChartProps
  extends Omit<Telemetry.CreateDashboardChartRequest, "teamId" | "queries">, TeamProp {
  /**
   * The chart's queries: `sql_expression`, `tail_query` or `static_text`
   * (see {@link Chart}). Only a `line_chart` holds more than one. Updating a
   * chart replaces all of them. Compared against the previous deploy, not
   * the live chart (the API fills in ids and editor blocks).
   */
  queries: Telemetry.CreateDashboardChartRequestQueriesList;
}

/** Attributes of {@link DashboardChart}: the chart as the API returns it, with its dashboard. */
export interface DashboardChartAttributes extends Telemetry.DashboardChart {
  /** The dashboard the chart is on. */
  dashboardId: string;
}

/** Props for {@link DashboardChart.lookup}: find a chart this stack doesn't manage. */
export type DashboardChartLookup =
  | {
      /** The dashboard it is on. */
      dashboardId: string;
      /** The chart's id. */
      id: string;
      /** Team that owns the dashboard, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The dashboard it is on. */
      dashboardId: string;
      /** The chart's name. Names aren't unique within the dashboard: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Team that owns the dashboard, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type DashboardChart = Resource<
  "BetterStack.Telemetry.DashboardChart",
  DashboardChartProps,
  DashboardChartAttributes,
  never,
  Providers,
  DashboardChartLookup
>;

/**
 * A chart on a {@link Dashboard}, backed by one or more queries. The
 * {@link Chart} helpers build `chartType`, `queries` and `settings` (and the
 * time-series SQL every chart repeats); spread them into the props next to
 * `dashboardId` and the chart's place on the 12-column grid (`x`, `y`, `w`,
 * `h`). Without `x`/`y` the API places the chart at the first free spot, or
 * in the section named by `section` (create-only).
 *
 * `dashboardId` and `section` replace the chart when changed; everything
 * else updates in place. `queries` and `settings` are compared against the
 * previous deploy rather than the live chart (the API fills in query ids,
 * editor blocks and setting defaults), so an edit made in the web app is not
 * reverted until they change here. Removing `description`, `explanation` or
 * `exploreLinkUrl` clears it. Alerts on the chart are {@link Alert}s with its `dashboardId`
 * and `chartId`.
 *
 * @see https://betterstack.com/docs/logs/api/charts/create/
 * @see https://betterstack.com/docs/logs/dashboards/sql-queries/
 *
 * ### Charting logs
 * **Example:** Requests by status, stacked
 * ```typescript
 * const Chart = BetterStack.Telemetry.Chart;
 * const app = yield* BetterStack.Telemetry.Dashboard("app", { name: "Production app" });
 * yield* BetterStack.Telemetry.DashboardChart("requests", {
 *   dashboardId: app.id,
 *   ...Chart.line({
 *     name: "Requests by status",
 *     sql: Chart.timeSeries({ series: Chart.json(["message_json", "status"], "Int32") }),
 *     settings: { stacking: "stack", legend: "shown_below" },
 *   }),
 *   x: 0, y: 0, w: 12, h: 4,
 * });
 * ```
 *
 * **Example:** Hand-written queries, as the API takes them
 * ```typescript
 * yield* BetterStack.Telemetry.DashboardChart("slow", {
 *   dashboardId: app.id,
 *   chartType: "table_chart",
 *   name: "Slowest endpoints",
 *   queries: [
 *     {
 *       queryType: "sql_expression",
 *       sqlQuery:
 *         "SELECT JSONExtract(raw, 'path', 'Nullable(String)') AS path, avg(JSONExtract(raw, 'duration_ms', 'Nullable(Float64)')) AS value FROM {{source}} WHERE dt BETWEEN {{start_time}} AND {{end_time}} GROUP BY path ORDER BY value DESC LIMIT 10",
 *     },
 *   ],
 * });
 * ```
 *
 * ### Looking up a chart built in the web app
 * **Example:** By its dashboard and id
 * ```typescript
 * const existing = BetterStack.Telemetry.DashboardChart.lookup({ dashboardId: "1234", id: "5678" });
 * ```
 *
 * **Example:** By its dashboard and name (fails with `AmbiguousLookup` when several charts on the dashboard share it)
 * ```typescript
 * const latency = BetterStack.Telemetry.DashboardChart.lookup({ dashboardId: "1234", name: "Latency" });
 * ```
 *
 * @resource
 * @product Telemetry
 */
export const DashboardChart = Resource<DashboardChart>("BetterStack.Telemetry.DashboardChart");

const parent = ["dashboardId"] as const;

export const DashboardChartProvider = () =>
  crud(DashboardChart, {
    ops: {
      create: withParent(Telemetry.createDashboardChart, parent),
      read: withParent(Telemetry.getDashboardChart, parent),
      update: Telemetry.updateDashboardChart,
      delete: Telemetry.deleteDashboardChart,
      list: listWithParent(unpaged(Telemetry.listDashboardChart), parent),
    },
    key: (chart) => ({ dashboardId: chart.dashboardId, id: chart.id }),
    nullOnRemove: ["description", "explanation", "exploreLinkUrl"],
    // Compared against the previous deploy: the API answers them with ids,
    // editor blocks and setting defaults filled in.
    inPlace: {
      queries: {
        onCreate: true,
        set: (chart, queries) =>
          Telemetry.updateDashboardChart({
            dashboardId: chart.dashboardId,
            id: chart.id,
            teamId: chart.teamId,
            queries,
          }),
      },
      settings: {
        onCreate: true,
        set: (chart, settings) =>
          Telemetry.updateDashboardChart({
            dashboardId: chart.dashboardId,
            id: chart.id,
            teamId: chart.teamId,
            settings,
          }),
      },
    },
    lookup: {
      key: (lookup) => ({
        dashboardId: lookup.dashboardId,
        id: "id" in lookup ? lookup.id : undefined,
      }),
      match: (lookup, chart) => "name" in lookup && chart.name === lookup.name,
    },
    list: {
      parents: Telemetry.listDashboard.items({}).pipe(
        Stream.runCollect,
        Effect.map((dashboards) =>
          Array.from(dashboards, (dashboard) => ({ dashboardId: dashboard.id })),
        ),
      ),
    },
    stables: ["id", "dashboardId", "teamId"],
  });
