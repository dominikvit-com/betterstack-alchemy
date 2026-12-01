/**
 * The lookup audit for every Telemetry resource (offline only): each row seeds
 * an object (and its parent) in the mock, looks it up through the
 * resource's provider by its key (with parent ids), and misses.
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import { mock, mode, providers } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const options = { tags: ["provider:betterstack:telemetry", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(mode !== "offline");

const API = "telemetry" as const;

interface Parent {
  readonly seed: string;
  /** The mock's path variable for the parent. */
  readonly param: string;
  /** The lookup member that names the parent. */
  readonly prop: string;
  readonly attrs?: Record<string, unknown>;
}

interface Row {
  readonly resource: any;
  readonly seed: string;
  readonly attrs?: Record<string, unknown>;
  readonly parent?: Parent;
  /** Lookup props for the seeded object (default `{ ...parent, id }`). */
  readonly byKey?: (id: string, parentId: string | undefined) => Record<string, unknown>;
  /** The same props pointing at nothing. */
  readonly miss?: (id: string, parentId: string | undefined) => Record<string, unknown>;
  /** What the found attributes must carry: `[member, expected value]` (default `["id", id]`). */
  readonly expect?: (id: string, parentId: string | undefined) => readonly [string, string];
}

const source = (name: string, platform = "ubuntu"): Parent => ({
  seed: "Telemetry.Source",
  param: "source_id",
  prop: "sourceId",
  attrs: { name, platform },
});
const dashboard = (name: string): Parent => ({
  seed: "Telemetry.Dashboard",
  param: "dashboard_id",
  prop: "dashboardId",
  attrs: { name },
});
/** A take-over resource of a source: found by the source's id. */
const sourceFacet = (resource: any, platform: string): Row => ({
  resource,
  seed: "Telemetry.Source",
  attrs: { name: `lookup-${platform}`, platform },
  byKey: (id) => ({ sourceId: id }),
  miss: () => ({ sourceId: "999999999" }),
  expect: (id) => ["sourceId", id],
});

const rows: ReadonlyArray<Row> = [
  {
    resource: BetterStack.Telemetry.Alert,
    seed: "Telemetry.Alert",
    attrs: { name: "lookup-alert" },
  },
  {
    resource: BetterStack.Telemetry.AwsLogGroupSubscription,
    seed: "Telemetry.AwsLogGroupSubscription",
    attrs: { log_group_name: "/lookup" },
    parent: source("lookup-aws-src", "aws"),
  },
  {
    resource: BetterStack.Telemetry.Collector,
    seed: "Telemetry.Collector",
    attrs: { name: "lookup-collector" },
  },
  {
    resource: BetterStack.Telemetry.CollectorTarget,
    seed: "Telemetry.CollectorTarget",
    attrs: { name: "lookup-target" },
    parent: {
      seed: "Telemetry.Collector",
      param: "collector_id",
      prop: "collectorId",
      attrs: { name: "lookup-col-p" },
    },
  },
  {
    resource: BetterStack.Telemetry.Connection,
    seed: "Telemetry.Connection",
    attrs: { note: "lookup" },
  },
  {
    resource: BetterStack.Telemetry.Dashboard,
    seed: "Telemetry.Dashboard",
    attrs: { name: "lookup-dash" },
  },
  {
    resource: BetterStack.Telemetry.DashboardChart,
    seed: "Telemetry.DashboardChart",
    attrs: { name: "lookup-chart", chart_type: "line_chart" },
    parent: dashboard("lookup-dash-p1"),
  },
  {
    resource: BetterStack.Telemetry.DashboardGroup,
    seed: "Telemetry.DashboardGroup",
    attrs: { name: "lookup-dg" },
  },
  {
    resource: BetterStack.Telemetry.DashboardSection,
    seed: "Telemetry.DashboardSection",
    attrs: { name: "lookup-section" },
    parent: dashboard("lookup-dash-p2"),
  },
  {
    resource: BetterStack.Telemetry.Exploration,
    seed: "Telemetry.Exploration",
    attrs: { name: "lookup-exp" },
  },
  {
    resource: BetterStack.Telemetry.ExplorationGroup,
    seed: "Telemetry.ExplorationGroup",
    attrs: { name: "lookup-eg" },
  },
  {
    resource: BetterStack.Telemetry.ExtractedMetric,
    seed: "Telemetry.ExtractedMetric",
    attrs: { name: "lookup_metric", sql_expression: "1", aggregations: ["avg"] },
    parent: source("lookup-metric-src"),
  },
  {
    resource: BetterStack.Telemetry.Source,
    seed: "Telemetry.Source",
    attrs: { name: "lookup-src", platform: "ubuntu" },
  },
  sourceFacet(BetterStack.Telemetry.SourceAwsAccount, "aws"),
  sourceFacet(BetterStack.Telemetry.SourceGcpProject, "gcp"),
  {
    resource: BetterStack.Telemetry.SourceGroup,
    seed: "Telemetry.SourceGroup",
    attrs: { name: "lookup-sg" },
  },
];

for (const row of rows) {
  run(
    `${row.resource?.Type ?? row.seed}.lookup: by key, and a miss`,
    () =>
      Effect.gen(function* () {
        expect(row.resource).toBeDefined();
        const parentId =
          row.parent === undefined
            ? undefined
            : mock.seed(API, row.parent.seed, row.parent.attrs ?? {}).id;
        const scope = row.parent === undefined ? {} : { [row.parent.param]: parentId! };
        const { id } = mock.seed(API, row.seed, row.attrs ?? {}, { scope });
        const parentProps = row.parent === undefined ? {} : { [row.parent.prop]: parentId };
        const keyProps = row.byKey ? row.byKey(id, parentId) : { ...parentProps, id };
        const [member, expected] = row.expect ? row.expect(id, parentId) : (["id", id] as const);

        const provider: any = yield* Provider.findProvider(row.resource);
        expect(typeof provider.lookup).toEqual("function");
        const found = yield* provider.lookup(keyProps);
        expect(found === undefined ? undefined : String(found[member])).toEqual(expected);
        const missProps = row.miss ? row.miss(id, parentId) : { ...parentProps, id: "999999999" };
        expect(yield* provider.lookup(missProps)).toBeUndefined();
      }),
    options,
  );
}

/**
 * A natural-key lookup: `attrs(value)` seeds an object whose natural key is
 * `value` (under `parent` for a child), `props(value)` looks it up. Each case
 * finds the one object, misses, and fails with `AmbiguousLookup` when two
 * objects share the key. A child with the same key under another parent never
 * matches.
 */
interface Natural {
  readonly resource: any;
  readonly seed: string;
  readonly label: string;
  readonly parent?: Parent;
  readonly attrs: (value: string) => Record<string, unknown>;
  readonly props: (value: string) => Record<string, unknown>;
}

const byName = (
  resource: any,
  seed: string,
  attrs: Record<string, unknown> = {},
  parent?: Parent,
): Natural => ({
  resource,
  seed,
  label: "name",
  parent,
  attrs: (value) => ({ ...attrs, name: value }),
  props: (value) => ({ name: value }),
});

const naturals: ReadonlyArray<Natural> = [
  byName(BetterStack.Telemetry.Alert, "Telemetry.Alert"),
  byName(BetterStack.Telemetry.Collector, "Telemetry.Collector"),
  byName(BetterStack.Telemetry.Dashboard, "Telemetry.Dashboard"),
  byName(BetterStack.Telemetry.DashboardGroup, "Telemetry.DashboardGroup"),
  byName(BetterStack.Telemetry.Exploration, "Telemetry.Exploration"),
  byName(BetterStack.Telemetry.ExplorationGroup, "Telemetry.ExplorationGroup"),
  byName(BetterStack.Telemetry.SourceGroup, "Telemetry.SourceGroup"),
  byName(BetterStack.Telemetry.Source, "Telemetry.Source", { platform: "ubuntu" }),
  {
    resource: BetterStack.Telemetry.Source,
    seed: "Telemetry.Source",
    label: "tableName",
    attrs: (value) => ({ name: "lookup-nat-shared", platform: "ubuntu", table_name: value }),
    props: (value) => ({ tableName: value }),
  },
  byName(
    BetterStack.Telemetry.DashboardChart,
    "Telemetry.DashboardChart",
    { chart_type: "line_chart" },
    dashboard("lookup-nat-dash-chart"),
  ),
  byName(
    BetterStack.Telemetry.DashboardSection,
    "Telemetry.DashboardSection",
    {},
    dashboard("lookup-nat-dash-section"),
  ),
  byName(
    BetterStack.Telemetry.ExtractedMetric,
    "Telemetry.ExtractedMetric",
    { sql_expression: "1", aggregations: ["avg"] },
    source("lookup-nat-metric-src"),
  ),
];

for (const natural of naturals) {
  const type: string = natural.resource.Type;
  const value = (suffix: string) =>
    `lookup_nat_${type.split(".").at(-1)!.toLowerCase()}_${natural.label.toLowerCase()}_${suffix}`;
  run(
    `${type}.lookup by ${natural.parent ? `${natural.parent.prop} + ` : ""}${natural.label}: found, a miss, and AmbiguousLookup`,
    () =>
      Effect.gen(function* () {
        const seedParent = () =>
          natural.parent === undefined
            ? undefined
            : mock.seed(API, natural.parent.seed, natural.parent.attrs ?? {}).id;
        const parentId = seedParent();
        const scope = natural.parent === undefined ? {} : { [natural.parent.param]: parentId! };
        const parentProps = natural.parent === undefined ? {} : { [natural.parent.prop]: parentId };
        const { id } = mock.seed(API, natural.seed, natural.attrs(value("one")), { scope });
        mock.seed(API, natural.seed, natural.attrs(value("two")), { scope });
        mock.seed(API, natural.seed, natural.attrs(value("two")), { scope });
        if (natural.parent !== undefined) {
          // The same key under another parent: never a match.
          const otherId = seedParent()!;
          mock.seed(API, natural.seed, natural.attrs(value("one")), {
            scope: { [natural.parent.param]: otherId },
          });
        }
        const provider: any = yield* Provider.findProvider(natural.resource);
        const lookup = (suffix: string) =>
          provider.lookup({ ...parentProps, ...natural.props(value(suffix)) }) as Effect.Effect<
            any,
            { _tag: string }
          >;

        const found = yield* lookup("one");
        expect(found === undefined ? undefined : String(found.id)).toEqual(id);
        expect(yield* lookup("none")).toBeUndefined();
        const error = yield* Effect.flip(lookup("two"));
        expect(error._tag).toEqual("AmbiguousLookup");
      }),
    options,
  );
}

run(
  "BetterStack.Telemetry.Alert.lookup by name passes a dashboardId filter to the list",
  () =>
    Effect.gen(function* () {
      const onA = mock.seed(API, "Telemetry.Alert", {
        name: "lookup_nat_alert_filtered",
        dashboard_id: "7001",
      });
      mock.seed(API, "Telemetry.Alert", {
        name: "lookup_nat_alert_filtered",
        dashboard_id: "7002",
      });
      const provider: any = yield* Provider.findProvider(BetterStack.Telemetry.Alert);
      const found = yield* provider.lookup({
        name: "lookup_nat_alert_filtered",
        dashboardId: "7001",
      });
      expect(found === undefined ? undefined : String(found.id)).toEqual(onA.id);
      const error = yield* Effect.flip(
        provider.lookup({ name: "lookup_nat_alert_filtered" }) as Effect.Effect<
          unknown,
          { _tag: string }
        >,
      );
      expect(error._tag).toEqual("AmbiguousLookup");
    }),
  options,
);
