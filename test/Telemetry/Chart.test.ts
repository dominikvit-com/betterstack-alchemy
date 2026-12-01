import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import { providers } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const Chart = BetterStack.Telemetry.Chart;
const options = { tags: ["provider:betterstack:telemetry", "unit"], timeout: 10_000 };

test(
  "Chart builds the time-series SQL every chart repeats",
  Effect.sync(() => {
    expect(Chart.json("level")).toEqual("JSONExtract(raw, 'level', 'Nullable(String)')");
    expect(Chart.json(["message_json", "duration_ms"], "Float64")).toEqual(
      "JSONExtract(raw, 'message_json', 'duration_ms', 'Nullable(Float64)')",
    );
    expect(Chart.json("it's")).toEqual("JSONExtract(raw, 'it\\'s', 'Nullable(String)')");
    expect(Chart.timeSeries()).toEqual(
      "SELECT {{time}} AS time, count(*) AS value FROM {{source}} WHERE dt BETWEEN {{start_time}} AND {{end_time}} GROUP BY time",
    );
    expect(
      Chart.timeSeries({ value: "avg(d)", where: "x = 1", series: "s", from: "{{logs}}" }),
    ).toEqual(
      "SELECT {{time}} AS time, avg(d) AS value, s AS series FROM {{logs}} WHERE dt BETWEEN {{start_time}} AND {{end_time}} AND (x = 1) GROUP BY time, series",
    );
    expect(Chart.total({ where: "x = 1" })).toEqual(
      "SELECT count(*) AS value FROM {{source}} WHERE dt BETWEEN {{start_time}} AND {{end_time}} AND (x = 1)",
    );
  }),
  options,
);

test(
  "Chart helpers return chart props: type, queries, settings",
  Effect.sync(() => {
    expect(Chart.line({ name: "Errors", sql: "SELECT 1", settings: { unit: "ms" } })).toEqual({
      chartType: "line_chart",
      name: "Errors",
      queries: [{ queryType: "sql_expression", sqlQuery: "SELECT 1" }],
      settings: { unit: "ms" },
    });
    expect(
      Chart.line({
        queries: ["SELECT 1", Chart.sql("SELECT 2", { name: "b", source: "source:t1_app" })],
      }).queries,
    ).toEqual([
      { queryType: "sql_expression", sqlQuery: "SELECT 1" },
      {
        queryType: "sql_expression",
        sqlQuery: "SELECT 2",
        name: "b",
        sourceVariable: "source:t1_app",
      },
    ]);
    expect(Chart.number({ query: Chart.sql("SELECT 1") }).chartType).toEqual("number_chart");
    expect(Chart.table({ sql: "SELECT 1" }).chartType).toEqual("table_chart");
    expect(Chart.logs({ where: 'level = "error"' })).toEqual({
      chartType: "tail_chart",
      queries: [{ queryType: "tail_query", whereCondition: 'level = "error"' }],
    });
    expect(Chart.markdown("# Hi", { name: "Notes" })).toEqual({
      chartType: "static_text_chart",
      name: "Notes",
      queries: [{ queryType: "static_text", staticText: "# Hi" }],
    });
    expect(
      Chart.exploration(
        Chart.line({
          name: "dropped",
          explanation: "dropped",
          sql: "SELECT 1",
          settings: { unit: "ms" },
        }),
      ),
    ).toEqual({
      chart: { chartType: "line_chart", settings: { unit: "ms" } },
      queries: [{ queryType: "sql_expression", sqlQuery: "SELECT 1" }],
    });
  }),
  options,
);
