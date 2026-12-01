import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Output from "alchemy/Output";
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
const offlineOptions = { tags: ["provider:betterstack:telemetry", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.telemetry);
const offline = test.provider.skipIf(mode !== "offline");

/** The live alert, or `undefined` once it is gone. */
const getAlert = (id: string) =>
  sdk(Telemetry.getAlert({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/**
 * Nothing may reach a person: every live alert is paused, with every
 * notification channel off.
 */
const silent = {
  paused: true,
  call: false,
  sms: false,
  email: false,
  push: false,
  criticalAlert: false,
} as const;

const errors = `${Chart.json("level")} = 'error'`;

/** A dashboard with two charts, and a silent threshold alert on one of them. */
const withAlert = (
  tag: string,
  overrides: Partial<BetterStack.Telemetry.AlertProps>,
  on: "errors" | "warnings" = "errors",
) =>
  Effect.gen(function* () {
    const dashboard = yield* BetterStack.Telemetry.Dashboard("Dashboard", {
      name: name(`dashboard-for-alerts-${tag}`),
    });
    const errorsChart = yield* BetterStack.Telemetry.DashboardChart("Errors", {
      dashboardId: dashboard.id,
      ...Chart.line({ name: "Errors", sql: Chart.timeSeries({ where: errors }) }),
    });
    const warningsChart = yield* BetterStack.Telemetry.DashboardChart("Warnings", {
      dashboardId: dashboard.id,
      ...Chart.line({
        name: "Warnings",
        sql: Chart.timeSeries({ where: `${Chart.json("level")} = 'warning'` }),
      }),
    });
    const alert = yield* BetterStack.Telemetry.Alert("Alert", {
      dashboardId: dashboard.id,
      chartId: (on === "errors" ? errorsChart : warningsChart).id,
      alertType: "threshold",
      operator: "higher_than",
      value: 100,
      checkPeriod: 60,
      ...silent,
      ...overrides,
    });
    return { alert, errorsChart, warningsChart };
  });

run(
  "create, no-op, update, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const alertName = name("alert");

      // Create
      const { alert: created, errorsChart } = yield* stack.deploy(
        withAlert("main", { name: alertName }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(alertName);
      expect(created.chartId).toEqual(errorsChart.id);
      expect(created.paused).toEqual(true);
      const live = yield* getAlert(created.id);
      expect(live?.value).toEqual(100);
      expect(live?.operator).toEqual("higher_than");

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(withAlert("main", { name: alertName }));
      expect(writes()).toEqual(before);

      // Update in place
      const { alert: updated } = yield* stack.deploy(
        withAlert("main", { name: `${alertName}-renamed`, value: 250, confirmationPeriod: 300 }),
      );
      expect(updated.id).toEqual(created.id);
      const after = yield* getAlert(created.id);
      expect(after?.name).toEqual(`${alertName}-renamed`);
      expect(after?.value).toEqual(250);
      expect(after?.confirmationPeriod).toEqual(300);

      // list (tolerates alerts this test did not create) and lookup
      const provider = yield* Provider.findProvider(BetterStack.Telemetry.Alert);
      expect((yield* provider.list()).map((alert) => alert.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.value).toEqual(250);

      // Replace: another chart (create-only)
      const { alert: moved, warningsChart } = yield* stack.deploy(
        withAlert(
          "main",
          { name: `${alertName}-renamed`, value: 250, confirmationPeriod: 300 },
          "warnings",
        ),
      );
      expect(moved.id).not.toEqual(created.id);
      expect(moved.chartId).toEqual(warningsChart.id);
      expect(yield* getAlert(created.id)).toBeUndefined();

      // Delete
      yield* stack.destroy();
      expect(yield* getAlert(moved.id)).toBeUndefined();
    }),
  options,
);

run(
  "an alert deleted out of band is created again; an alert on an exploration",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { alert: first } = yield* stack.deploy(withAlert("oob", { name: name("alert-oob") }));
      yield* sdk(Telemetry.deleteAlert({ id: first.id }));
      const { alert: again } = yield* stack.deploy(
        withAlert("oob", { name: name("alert-oob"), value: 50 }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getAlert(again.id))?.value).toEqual(50);
      yield* stack.destroy();

      // The exploration JSDoc example (paused, with every channel off).
      const rate = yield* stack.deploy(
        Effect.gen(function* () {
          const rate = yield* BetterStack.Telemetry.Exploration("error-rate", {
            name: name("exploration-for-alert"),
            ...Chart.exploration(Chart.line({ sql: Chart.timeSeries() })),
          });
          return yield* BetterStack.Telemetry.Alert("rate", {
            name: name("alert-exploration"),
            explorationId: rate.id,
            alertType: "threshold",
            operator: "higher_than",
            value: 1000,
            checkPeriod: 60,
            ...silent,
          });
        }),
      );
      expect(rate.explorationId).toEqual(expect.any(String));
      expect(rate.dashboardId ?? null).toBeNull();
      expect((yield* getAlert(rate.id))?.paused).toEqual(true);
      yield* stack.destroy();
      expect(yield* getAlert(rate.id)).toBeUndefined();
    }),
  options,
);

run(
  "an unknown alert type fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(withAlert("bad", { name: name("alert-bad"), alertType: "not_a_type" })),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "the JSDoc example: an e-mailed alert on a chart, for a source's table",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const alert = yield* stack.deploy(
        Effect.gen(function* () {
          const app = yield* BetterStack.Telemetry.Source("app-logs", { platform: "http" });
          const dashboard = yield* BetterStack.Telemetry.Dashboard("app", {
            name: "Production app",
          });
          const errors = yield* BetterStack.Telemetry.DashboardChart("errors", {
            dashboardId: dashboard.id,
            ...Chart.line({
              name: "Errors",
              sql: Chart.timeSeries({ where: `${Chart.json("level")} = 'error'` }),
            }),
          });
          return yield* BetterStack.Telemetry.Alert("error-spike", {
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
        }),
      );
      const source = mock.all("telemetry", "source").find((r) => !r.deleted);
      expect(alert.sourceVariable).toEqual(`source:${String(source?.attributes.table_name)}`);
      expect(alert.email).toEqual(true);
      yield* stack.destroy();
    }),
  offlineOptions,
);
