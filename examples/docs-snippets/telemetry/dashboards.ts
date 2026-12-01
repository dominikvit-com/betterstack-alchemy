// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

const Chart = BetterStack.Telemetry.Chart;

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region dashboard
    const app = yield* BetterStack.Telemetry.Dashboard("app", {
      name: "Production app",
      dateRangeFrom: "now-6h",
      dateRangeTo: "now",
    });
    // #endregion dashboard

    // #region line
    const errors = `${Chart.json("level")} = 'error'`;
    yield* BetterStack.Telemetry.DashboardChart("errors", {
      dashboardId: app.id,
      ...Chart.line({ name: "Errors", sql: Chart.timeSeries({ where: errors }) }),
      x: 0,
      y: 0,
      w: 8,
      h: 4,
    });
    // #endregion line

    // #region number
    yield* BetterStack.Telemetry.DashboardChart("error-count", {
      dashboardId: app.id,
      ...Chart.number({
        name: "Errors",
        sql: Chart.total({ where: errors }),
        settings: { colorMode: "high_red", colorUpperThreshold: 100, colorLowerThreshold: 10 },
      }),
      x: 8,
      y: 0,
      w: 4,
      h: 4,
    });
    // #endregion number

    // #region markdown
    yield* BetterStack.Telemetry.DashboardChart("runbook", {
      dashboardId: app.id,
      ...Chart.markdown("On call? Start with the [runbook](https://wiki.example.com/runbook)."),
      x: 0,
      y: 4,
      w: 12,
      h: 2,
    });
    // #endregion markdown

    // #region raw
    yield* BetterStack.Telemetry.DashboardChart("slow", {
      dashboardId: app.id,
      chartType: "table_chart",
      name: "Slowest endpoints",
      queries: [
        {
          queryType: "sql_expression",
          sqlQuery:
            "SELECT JSONExtract(raw, 'path', 'Nullable(String)') AS path, avg(JSONExtract(raw, 'duration_ms', 'Nullable(Float64)')) AS value FROM {{source}} WHERE dt BETWEEN {{start_time}} AND {{end_time}} GROUP BY path ORDER BY value DESC LIMIT 10",
        },
      ],
    });
    // #endregion raw

    // #region section
    yield* BetterStack.Telemetry.DashboardSection("jobs", {
      dashboardId: app.id,
      name: "Background jobs",
      collapsed: true,
    });
    // #endregion section

    // #region variables
    yield* BetterStack.Telemetry.Dashboard("by-env", {
      name: "By environment",
      variables: [
        { name: "env", variableType: "select_value", defaultValues: ["production", "staging"] },
      ],
    });
    // #endregion variables

    // #region group
    const production = yield* BetterStack.Telemetry.DashboardGroup("production", {
      name: "Production",
    });
    yield* BetterStack.Telemetry.Dashboard("checkout", {
      name: "Checkout",
      dashboardGroupId: production.id,
    });
    // #endregion group

    // #region exploration
    const monitoring = yield* BetterStack.Telemetry.ExplorationGroup("monitoring", {
      name: "Production monitoring",
    });
    yield* BetterStack.Telemetry.Exploration("error-rate", {
      name: "Error rate",
      dateRangeFrom: "now-24h",
      dateRangeTo: "now",
      explorationGroupId: monitoring.id,
      ...Chart.exploration(Chart.line({ sql: Chart.timeSeries({ where: errors }) })),
    });
    // #endregion exploration

    // #region lookup
    const existing = BetterStack.Telemetry.Dashboard.lookup({ id: "1234" });
    // #endregion lookup

    return { dashboardId: app.id, existingName: existing.name };
  }),
);
