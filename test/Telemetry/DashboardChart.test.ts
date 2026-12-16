import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const Chart = BetterStack.Telemetry.Chart;

const options = {
  tags: ["provider:betterstack:telemetry", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const run = test.provider.skipIf(!enabled.telemetry);

/** The live chart, or `undefined` once it (or its dashboard) is gone. */
const getChart = (dashboardId: string, id: string) =>
  sdk(Telemetry.getDashboardChart({ dashboardId, id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

const errors = `${Chart.json("level")} = 'error'`;

/** Two dashboards and one chart on the first (or the second). */
const withChart = (
  tag: string,
  chart: Omit<BetterStack.Telemetry.DashboardChartProps, "dashboardId">,
  on: "first" | "second" = "first",
) =>
  Effect.gen(function* () {
    const first = yield* BetterStack.Telemetry.Dashboard("First", {
      name: name(`dashboard-for-charts-${tag}`),
    });
    const second = yield* BetterStack.Telemetry.Dashboard("Second", {
      name: name(`dashboard-for-charts-${tag}-second`),
    });
    return yield* BetterStack.Telemetry.DashboardChart("Chart", {
      dashboardId: (on === "first" ? first : second).id,
      ...chart,
    });
  });

run(
  "create, no-op, update, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const line = (where: string, unit: string) => ({
        ...Chart.line({
          name: "Errors",
          sql: Chart.timeSeries({ where }),
          settings: { unit },
        }),
        x: 0,
        y: 0,
        w: 6,
        h: 4,
      });

      // Create through the Chart helpers
      const created = yield* stack.deploy(withChart("main", line(errors, "short")));
      expect(created.id).toEqual(expect.any(String));
      expect(created.chartType).toEqual("line_chart");
      expect(created.name).toEqual("Errors");
      const live = yield* getChart(created.dashboardId, created.id);
      expect(live?.queries?.[0]?.queryType).toEqual("sql_expression");
      expect(live?.queries?.[0]?.sqlQuery).toEqual(Chart.timeSeries({ where: errors }));
      expect(live?.settings?.unit).toEqual("short");
      expect(live?.w).toEqual(6);

      // No-op redeploy: queries and settings compare against the previous deploy
      const before = writes();
      yield* stack.deploy(withChart("main", line(errors, "short")));
      expect(writes()).toEqual(before);

      // Update in place: queries, settings and the name
      const warnings = `${Chart.json("level")} = 'warning'`;
      const updated = yield* stack.deploy(
        withChart("main", { ...line(warnings, "percent"), name: "Warnings" }),
      );
      expect(updated.id).toEqual(created.id);
      const after = yield* getChart(created.dashboardId, created.id);
      expect(after?.name).toEqual("Warnings");
      expect(after?.queries?.[0]?.sqlQuery).toEqual(Chart.timeSeries({ where: warnings }));
      expect(after?.settings?.unit).toEqual("percent");

      // The Explore link: set, then cleared by leaving it out
      const link = "https://example.com/explore";
      const base = { ...line(warnings, "percent"), name: "Warnings" };
      yield* stack.deploy(withChart("main", { ...base, exploreLinkUrl: link }));
      expect((yield* getChart(created.dashboardId, created.id))?.exploreLinkUrl).toEqual(link);
      yield* stack.deploy(withChart("main", base));
      expect((yield* getChart(created.dashboardId, created.id))?.exploreLinkUrl ?? null).toBeNull();

      // list (every dashboard's charts) and lookup
      const provider = yield* Provider.findProvider(BetterStack.Telemetry.DashboardChart);
      const listed = yield* provider.list();
      expect(listed.find((c) => c.id === created.id)?.dashboardId).toEqual(created.dashboardId);
      const found = yield* provider.lookup!({ dashboardId: created.dashboardId, id: created.id });
      expect(found?.name).toEqual("Warnings");

      // Replace: onto the other dashboard
      const moved = yield* stack.deploy(
        withChart("main", { ...line(warnings, "percent"), name: "Warnings" }, "second"),
      );
      expect(moved.dashboardId).not.toEqual(created.dashboardId);
      expect(yield* getChart(created.dashboardId, created.id)).toBeUndefined();
      expect((yield* getChart(moved.dashboardId, moved.id))?.name).toEqual("Warnings");

      // Delete
      yield* stack.destroy();
      expect(yield* getChart(moved.dashboardId, moved.id)).toBeUndefined();
    }),
  options,
);

run(
  "the JSDoc dashboard: a line, a number, a markdown and a hand-written table chart",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const charts = yield* stack.deploy(
        Effect.gen(function* () {
          const app = yield* BetterStack.Telemetry.Dashboard("app", {
            name: name("dashboard-example"),
            dateRangeFrom: "now-6h",
            dateRangeTo: "now",
          });
          const line = yield* BetterStack.Telemetry.DashboardChart("errors", {
            dashboardId: app.id,
            ...Chart.line({ name: "Errors", sql: Chart.timeSeries({ where: errors }) }),
            x: 0,
            y: 0,
            w: 8,
            h: 4,
          });
          const count = yield* BetterStack.Telemetry.DashboardChart("error-count", {
            dashboardId: app.id,
            ...Chart.number({
              name: "Errors",
              sql: Chart.total({ where: errors }),
              settings: {
                colorMode: "high_red",
                colorUpperThreshold: 100,
                colorLowerThreshold: 10,
              },
            }),
            x: 8,
            y: 0,
            w: 4,
            h: 4,
          });
          const runbook = yield* BetterStack.Telemetry.DashboardChart("runbook", {
            dashboardId: app.id,
            ...Chart.markdown(
              "On call? Start with the [runbook](https://wiki.example.com/runbook).",
            ),
            x: 0,
            y: 4,
            w: 12,
            h: 2,
          });
          const requests = yield* BetterStack.Telemetry.DashboardChart("requests", {
            dashboardId: app.id,
            ...Chart.line({
              name: "Requests by status",
              sql: Chart.timeSeries({ series: Chart.json(["message_json", "status"], "Int32") }),
              settings: { stacking: "stack", legend: "shown_below" },
            }),
            x: 0,
            y: 6,
            w: 12,
            h: 4,
          });
          const slow = yield* BetterStack.Telemetry.DashboardChart("slow", {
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
          return { line, count, runbook, requests, slow };
        }),
      );
      const number = yield* getChart(charts.count.dashboardId, charts.count.id);
      expect(number?.chartType).toEqual("number_chart");
      expect(number?.settings?.colorMode).toEqual("high_red");
      const text = yield* getChart(charts.runbook.dashboardId, charts.runbook.id);
      expect(text?.chartType).toEqual("static_text_chart");
      expect(text?.queries?.[0]?.staticText).toContain("[runbook]");
      const stacked = yield* getChart(charts.requests.dashboardId, charts.requests.id);
      expect(stacked?.settings?.stacking).toEqual("stack");
      const table = yield* getChart(charts.slow.dashboardId, charts.slow.id);
      expect(table?.chartType).toEqual("table_chart");
      // The dashboard lists its charts.
      const dashboard = yield* sdk(Telemetry.getDashboard({ id: charts.line.dashboardId }));
      expect((dashboard.charts ?? []).map((c) => c.id).sort()).toEqual(
        [
          charts.line.id,
          charts.count.id,
          charts.runbook.id,
          charts.requests.id,
          charts.slow.id,
        ].sort(),
      );
      yield* stack.destroy();
      expect(yield* getChart(charts.line.dashboardId, charts.line.id)).toBeUndefined();
    }),
  options,
);

run(
  "a chart deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = (name: string) => ({
        ...Chart.markdown("Read me"),
        name,
        x: 0,
        y: 0,
        w: 12,
        h: 2,
      });
      const first = yield* stack.deploy(withChart("oob", props("Notes")));
      yield* sdk(Telemetry.deleteDashboardChart({ dashboardId: first.dashboardId, id: first.id }));
      const again = yield* stack.deploy(withChart("oob", props("Notes again")));
      expect(again.id).not.toEqual(first.id);
      expect((yield* getChart(again.dashboardId, again.id))?.name).toEqual("Notes again");
      yield* stack.destroy();
    }),
  options,
);

run(
  "an unknown chart type fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          withChart("bad", {
            chartType: "not_a_chart",
            queries: [Chart.sql(Chart.total())],
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

run(
  "a chart on a dashboard built in the web app, referenced by lookup",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Built outside the stack (as in the web app).
      const outside = yield* sdk(
        Telemetry.createDashboard({ name: name("dashboard-built-outside") }),
      );
      const chart = yield* stack.deploy(
        Effect.gen(function* () {
          const existing = BetterStack.Telemetry.Dashboard.lookup({ id: outside.id });
          return yield* BetterStack.Telemetry.DashboardChart("Notes", {
            dashboardId: existing.id,
            ...Chart.markdown("Managed by the stack"),
          });
        }),
      );
      expect(chart.dashboardId).toEqual(outside.id);
      const provider = yield* Provider.findProvider(BetterStack.Telemetry.DashboardChart);
      expect((yield* provider.lookup!({ dashboardId: outside.id, id: chart.id }))?.id).toEqual(
        chart.id,
      );

      // Destroy removes the chart, never the looked-up dashboard.
      yield* stack.destroy();
      expect(yield* getChart(outside.id, chart.id)).toBeUndefined();
      expect((yield* sdk(Telemetry.getDashboard({ id: outside.id }))).id).toEqual(outside.id);
      yield* sdk(Telemetry.deleteDashboard({ id: outside.id }));
    }),
  options,
);
