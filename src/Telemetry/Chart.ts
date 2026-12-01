/**
 * Typed helpers for {@link DashboardChart} and {@link Exploration} props:
 * the chart types, the writable query types (`sql_expression`, `tail_query`,
 * `static_text`) and the SQL every time-series chart repeats.
 *
 * Every chart helper returns a {@link ChartSpec} — `chartType`, `queries`
 * and optional `name`, `description`, `explanation`, `settings` — to spread
 * into a chart's props next to its `dashboardId` and grid position:
 *
 * ```typescript
 * yield* BetterStack.Telemetry.DashboardChart("errors", {
 *   dashboardId: dashboard.id,
 *   ...Chart.line({
 *     name: "Errors",
 *     sql: Chart.timeSeries({ where: `${Chart.json("level")} = 'error'` }),
 *     settings: { unit: "short", stacking: "stack" },
 *   }),
 *   x: 0, y: 0, w: 6, h: 4,
 * });
 * ```
 *
 * Queries read the dashboard's sources through its `{{source}}` variable
 * (or a `source:` reference), and the `{{time}}`, `{{start_time}}` and
 * `{{end_time}}` variables bucket and bound them by the dashboard's range.
 *
 * @see https://betterstack.com/docs/logs/dashboards/sql-queries/
 * @see https://betterstack.com/docs/logs/dashboards/variables/
 */
import type * as Telemetry from "../sdk/services/telemetry.ts";

/** A chart type: `line_chart`, `bar_chart`, `number_chart`, `table_chart`, … */
export type ChartType = Telemetry.CreateDashboardChartRequestChartType;

/**
 * A query the API lets you write: `sql_expression`, `tail_query` or
 * `static_text` (editor-built queries are read-only). Fits both a
 * dashboard chart's and an exploration's `queries`.
 */
export interface Query {
  /** The query type. */
  queryType: "sql_expression" | "tail_query" | "static_text";
  /** The query's name, shown as its series. */
  name?: string;
  /** The sources the query reads: a `source` variable's name (default `source`) or `source:` and table names. */
  sourceVariable?: string;
  /** The SQL of an `sql_expression` query. */
  sqlQuery?: string;
  /** The Live tail filter of a `tail_query` query. */
  whereCondition?: string;
  /** The Markdown of a `static_text` query. */
  staticText?: string;
}

/** Display settings of a chart: unit, axes, legend, stacking, colors, … */
export type Settings = Telemetry.CreateDashboardChartRequestSettings;

/** A chart's type, queries and display options: spread it into `DashboardChart` props. */
export interface ChartSpec {
  /** The chart type. */
  chartType: ChartType;
  /** The chart's queries. Only a `line_chart` holds more than one. */
  queries: Query[];
  /** Chart name. */
  name?: string;
  /** Chart description. */
  description?: string | null;
  /** What the chart shows, for AI SRE and the chart's AI summary. */
  explanation?: string | null;
  /** Display settings for the chart type. */
  settings?: Settings;
}

/** Options every chart helper takes. */
export interface ChartOptions {
  /** Chart name. */
  readonly name?: string;
  /** Chart description. */
  readonly description?: string | null;
  /** What the chart shows, for AI SRE and the chart's AI summary. */
  readonly explanation?: string | null;
  /** Display settings for the chart type. */
  readonly settings?: Settings;
}

/** A query: a {@link Query}, or a SQL string (an `sql_expression` query over `{{source}}`). */
export type QueryInput = string | Query;

/** Options of a single-query chart: `sql` or `query`. */
export type SingleQueryOptions = ChartOptions &
  (
    | { readonly sql: string; readonly query?: never }
    | { readonly query: Query; readonly sql?: never }
  );

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/** Options of {@link sql} and {@link tail}. */
export interface QueryOptions {
  /** The query's name, shown as its series. */
  readonly name?: string;
  /**
   * The sources the query reads: a `source` variable's name (default
   * `source`), or `source:` and table names, such as `source:t123_app`.
   */
  readonly source?: string;
}

const named = (options: QueryOptions | undefined) => ({
  ...(options?.name !== undefined ? { name: options.name } : {}),
  ...(options?.source !== undefined ? { sourceVariable: options.source } : {}),
});

/** An `sql_expression` query: ClickHouse SQL with `{{variables}}`. */
export const sql = (sqlQuery: string, options?: QueryOptions): Query => ({
  queryType: "sql_expression",
  sqlQuery,
  ...named(options),
});

/** A `tail_query` query: the log lines matching a Live tail filter, such as `level = "error"`. */
export const tail = (whereCondition: string, options?: QueryOptions): Query => ({
  queryType: "tail_query",
  whereCondition,
  ...named(options),
});

/** A `static_text` query: Markdown shown as it is. */
export const text = (markdown: string): Query => ({
  queryType: "static_text",
  staticText: markdown,
});

const toQuery = (input: QueryInput): Query => (typeof input === "string" ? sql(input) : input);

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------

const quote = (value: string) => `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

/**
 * A field of the log's JSON (`raw`), typed:
 * `json("level")` → `JSONExtract(raw, 'level', 'Nullable(String)')`,
 * `json(["message_json", "duration_ms"], "Float64")`.
 */
export const json = (path: string | ReadonlyArray<string>, type = "String"): string =>
  `JSONExtract(raw, ${(typeof path === "string" ? [path] : path).map(quote).join(", ")}, 'Nullable(${type})')`;

/** Options of {@link timeSeries} and {@link total}. */
export interface SqlOptions {
  /** The value to chart, an aggregate such as `count(*)` or `avg(duration)`. Default `count(*)`. */
  readonly value?: string;
  /** A condition on the rows, such as `json("level") = 'error'`. */
  readonly where?: string;
  /** What to read: default `{{source}}`, the dashboard's source variable. */
  readonly from?: string;
}

const conditions = (options: SqlOptions) =>
  `dt BETWEEN {{start_time}} AND {{end_time}}${options.where ? ` AND (${options.where})` : ""}`;

/**
 * The SQL of a time series: `value` per `{{time}}` bucket, over the
 * dashboard's range, optionally split by `series`.
 *
 * `timeSeries({ where: "level = 'error'" })` →
 * `SELECT {{time}} AS time, count(*) AS value FROM {{source}} WHERE dt BETWEEN {{start_time}} AND {{end_time}} AND (level = 'error') GROUP BY time`
 */
export const timeSeries = (
  options: SqlOptions & {
    /** An expression that splits the value into series, such as `json("level")`. */
    readonly series?: string;
  } = {},
): string => {
  const series = options.series ? `, ${options.series} AS series` : "";
  return `SELECT {{time}} AS time, ${options.value ?? "count(*)"} AS value${series} FROM ${options.from ?? "{{source}}"} WHERE ${conditions(options)} GROUP BY time${options.series ? ", series" : ""}`;
};

/** The SQL of one number over the dashboard's range (a number or gauge chart). */
export const total = (options: SqlOptions = {}): string =>
  `SELECT ${options.value ?? "count(*)"} AS value FROM ${options.from ?? "{{source}}"} WHERE ${conditions(options)}`;

// ---------------------------------------------------------------------------
// Charts
// ---------------------------------------------------------------------------

const spec = (chartType: ChartType, queries: Query[], options: ChartOptions): ChartSpec => ({
  chartType,
  queries,
  ...(options.name !== undefined ? { name: options.name } : {}),
  ...(options.description !== undefined ? { description: options.description } : {}),
  ...(options.explanation !== undefined ? { explanation: options.explanation } : {}),
  ...(options.settings !== undefined ? { settings: options.settings } : {}),
});

const single = (chartType: ChartType) => (options: SingleQueryOptions) =>
  spec(chartType, [options.query ?? sql(options.sql!)], options);

/** A line chart: one or more time series (`sql`, or several `queries`). */
export const line = (
  options: ChartOptions &
    (
      | { readonly sql: string; readonly queries?: never }
      | { readonly queries: ReadonlyArray<QueryInput>; readonly sql?: never }
    ),
): ChartSpec => spec("line_chart", options.queries?.map(toQuery) ?? [sql(options.sql!)], options);

/** A bar chart over time, or by category (`settings.xAxisType: "category"`). */
export const bar = single("bar_chart");
/** One number, colored by `settings.colorMode` and its thresholds. */
export const number = single("number_chart");
/** A table of the query's rows. */
export const table = single("table_chart");
/** A pie chart. */
export const pie = single("pie_chart");
/** A gauge between `settings.min` and `settings.max`. */
export const gauge = single("gauge_chart");
/** A heatmap. */
export const heatmap = single("heatmap_chart");
/** A scatter chart. */
export const scatter = single("scatter_chart");

/** Live tail of the log lines that match `where` (a Live tail filter). */
export const logs = (
  options: ChartOptions & { readonly where: string; readonly source?: string },
) => spec("tail_chart", [tail(options.where, { source: options.source })], options);

/** A Markdown text block, such as a runbook link. */
export const markdown = (body: string, options: ChartOptions = {}): ChartSpec =>
  spec("static_text_chart", [text(body)], options);

/**
 * The same chart as {@link Exploration} props: `chart` (type, description,
 * settings) and `queries`. An exploration's chart is named after the
 * exploration, so the spec's `name` and `explanation` are dropped.
 */
export const exploration = (
  chart: ChartSpec,
): {
  chart: Telemetry.CreateExplorationRequestChart;
  queries: Telemetry.CreateExplorationRequestQueriesList;
} => ({
  chart: {
    chartType: chart.chartType,
    ...(chart.description !== undefined ? { description: chart.description } : {}),
    ...(chart.settings !== undefined ? { settings: chart.settings } : {}),
  },
  queries: chart.queries,
});
