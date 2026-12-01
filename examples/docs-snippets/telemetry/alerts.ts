// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

const Chart = BetterStack.Telemetry.Chart;

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region chart
    const app = yield* BetterStack.Telemetry.Source("app-logs", { platform: "http" });
    const dashboard = yield* BetterStack.Telemetry.Dashboard("app", { name: "Production app" });
    const errors = yield* BetterStack.Telemetry.DashboardChart("errors", {
      dashboardId: dashboard.id,
      ...Chart.line({
        name: "Errors",
        sql: Chart.timeSeries({ where: `${Chart.json("level")} = 'error'` }),
      }),
    });
    // #endregion chart

    // #region threshold
    yield* BetterStack.Telemetry.Alert("error-spike", {
      name: "Error spike",
      dashboardId: dashboard.id,
      chartId: errors.id,
      alertType: "threshold",
      operator: "higher_than",
      value: 100,
      sourceVariable: Output.interpolate`source:${app.tableName}`,
      aggregationInterval: 300,
      checkPeriod: 60,
      confirmationPeriod: 300,
      recoveryPeriod: 300,
      email: true,
    });
    // #endregion threshold

    // #region exploration
    const rate = yield* BetterStack.Telemetry.Exploration("error-rate", {
      ...Chart.exploration(Chart.line({ sql: Chart.timeSeries() })),
    });
    yield* BetterStack.Telemetry.Alert("rate", {
      explorationId: rate.id,
      alertType: "threshold",
      operator: "higher_than",
      value: 1000,
      checkPeriod: 60,
      paused: true,
    });
    // #endregion exploration

    return { chartId: errors.id };
  }),
);
