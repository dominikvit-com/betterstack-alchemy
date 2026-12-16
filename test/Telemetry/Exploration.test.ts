import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });
const Chart = BetterStack.Telemetry.Chart;

const options = {
  tags: ["provider:betterstack:telemetry", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
};
const offlineOptions = { tags: ["provider:betterstack:telemetry", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.telemetry);
const offline = test.provider.skipIf(mode !== "offline");

/** The live exploration, or `undefined` once it is gone. */
const getExploration = (id: string) =>
  sdk(Telemetry.getExploration({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

const errors = `${Chart.json("level")} = 'error'`;

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const explorationName = name("exploration");
      const props = (where: string, unit: string) => ({
        name: explorationName,
        dateRangeFrom: "now-24h",
        dateRangeTo: "now",
        ...Chart.exploration(Chart.line({ sql: Chart.timeSeries({ where }), settings: { unit } })),
      });

      // Create (the JSDoc example)
      const created = yield* stack.deploy(
        BetterStack.Telemetry.Exploration("ErrorRate", props(errors, "short")),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(explorationName);
      const live = yield* getExploration(created.id);
      expect(live?.chart?.chartType).toEqual("line_chart");
      expect(live?.queries?.[0]?.sqlQuery).toEqual(Chart.timeSeries({ where: errors }));

      // No-op redeploy: chart and queries compare against the previous deploy
      const before = writes();
      yield* stack.deploy(BetterStack.Telemetry.Exploration("ErrorRate", props(errors, "short")));
      expect(writes()).toEqual(before);

      // Update in place: queries, chart settings, name
      const warnings = `${Chart.json("level")} = 'warning'`;
      const updated = yield* stack.deploy(
        BetterStack.Telemetry.Exploration("ErrorRate", {
          ...props(warnings, "percent"),
          name: `${explorationName}-renamed`,
        }),
      );
      expect(updated.id).toEqual(created.id);
      const after = yield* getExploration(created.id);
      expect(after?.name).toEqual(`${explorationName}-renamed`);
      expect(after?.queries?.[0]?.sqlQuery).toEqual(Chart.timeSeries({ where: warnings }));
      expect(after?.chart?.settings?.unit).toEqual("percent");

      // list (tolerates explorations this test did not create) and lookup
      const provider = yield* Provider.findProvider(BetterStack.Telemetry.Exploration);
      expect((yield* provider.list()).map((e) => e.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.name).toEqual(
        `${explorationName}-renamed`,
      );

      // Delete
      yield* stack.destroy();
      expect(yield* getExploration(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "an exploration joins a group (the ExplorationGroup example) and leaves it with null",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { monitoring, exploration } = yield* stack.deploy(
        Effect.gen(function* () {
          const monitoring = yield* BetterStack.Telemetry.ExplorationGroup("monitoring", {
            name: name("exploration-group-for-exploration"),
          });
          const exploration = yield* BetterStack.Telemetry.Exploration("errors", {
            name: name("exploration-grouped"),
            explorationGroupId: monitoring.id,
            ...BetterStack.Telemetry.Chart.exploration(
              BetterStack.Telemetry.Chart.line({
                sql: BetterStack.Telemetry.Chart.timeSeries({ value: "count(*)" }),
              }),
            ),
          });
          return { monitoring, exploration };
        }),
      );
      expect(exploration.explorationGroupId).toEqual(monitoring.id);
      yield* stack.deploy(
        Effect.gen(function* () {
          yield* BetterStack.Telemetry.ExplorationGroup("monitoring", {
            name: name("exploration-group-for-exploration"),
          });
          return yield* BetterStack.Telemetry.Exploration("errors", {
            name: name("exploration-grouped"),
            ...Chart.exploration(Chart.line({ sql: Chart.timeSeries({ value: "count(*)" }) })),
          });
        }),
      );
      expect((yield* getExploration(exploration.id))?.explorationGroupId ?? null).toBeNull();
      yield* stack.destroy();
    }),
  options,
);

run(
  "an exploration deleted out of band is created again (the raw API form)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const raw = (explorationName: string): BetterStack.Telemetry.ExplorationProps => ({
        name: explorationName,
        chart: { chartType: "line_chart" },
        queries: [
          {
            queryType: "sql_expression",
            sqlQuery:
              "SELECT {{time}} AS time, count(*) AS value FROM {{source}} WHERE dt BETWEEN {{start_time}} AND {{end_time}} GROUP BY time",
          },
        ],
      });
      const first = yield* stack.deploy(
        BetterStack.Telemetry.Exploration("Oob", raw(name("exploration-oob"))),
      );
      yield* sdk(Telemetry.deleteExploration({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Telemetry.Exploration("Oob", raw(name("exploration-oob-again"))),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getExploration(again.id))?.name).toEqual(name("exploration-oob-again"));
      yield* stack.destroy();
      expect(yield* getExploration(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.telemetry)(
  "an exploration saved in the web app is adopted by its name",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const explorationName = name("exploration-adopt");
      const spec = Chart.exploration(Chart.line({ sql: Chart.timeSeries() }));
      const outside = yield* sdk(Telemetry.createExploration({ name: explorationName, ...spec }));
      const adopted = yield* stack.deploy(
        BetterStack.Telemetry.Exploration("Adopted", {
          name: explorationName,
          dateRangeFrom: "now-3h",
          ...spec,
        }),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getExploration(outside.id))?.dateRangeFrom).toEqual("now-3h");
      yield* stack.destroy();
      expect(yield* getExploration(outside.id)).toBeUndefined();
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
          BetterStack.Telemetry.Exploration("Bad", {
            name: name("exploration-bad"),
            chart: { chartType: "not_a_chart" },
            queries: [Chart.sql(Chart.timeSeries())],
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "a funnel's write-only source changes in place",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const funnel = (
        sourceId: string,
        sourceType: "web_events" | "logs" = "web_events",
      ): BetterStack.Telemetry.ExplorationProps => ({
        name: name("exploration-funnel"),
        sourceId,
        sourceType,
        chart: { chartType: "funnel_chart" },
        queries: [{ queryType: "funnel_query" }],
      });
      const first = yield* stack.deploy(BetterStack.Telemetry.Exploration("Funnel", funnel("11")));
      const before = writes();
      // Write-only: never returned, compared against the previous deploy.
      yield* stack.deploy(BetterStack.Telemetry.Exploration("Funnel", funnel("11")));
      expect(writes()).toEqual(before);
      const second = yield* stack.deploy(BetterStack.Telemetry.Exploration("Funnel", funnel("12")));
      expect(second.id).toEqual(first.id);
      const sent = () => mock.requests({ operationId: "update_exploration" }).at(-1)?.body;
      expect(sent()).toEqual({ source_id: "12" });
      // The API takes `source_type` only with `source_id`.
      yield* stack.deploy(BetterStack.Telemetry.Exploration("Funnel", funnel("12", "logs")));
      expect(sent()).toEqual({ source_id: "12", source_type: "logs" });
      yield* stack.destroy();
    }),
  offlineOptions,
);
