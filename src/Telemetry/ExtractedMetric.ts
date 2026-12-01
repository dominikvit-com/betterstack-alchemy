import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { crud } from "../internal/crud.ts";
import { listWithParent, withParent } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";

/** Props of {@link ExtractedMetric}. */
export interface ExtractedMetricProps
  extends Omit<Telemetry.CreateExtractedMetricRequest, "teamId">, TeamProp {}

/** Attributes of {@link ExtractedMetric}: the rule as the API lists it, with its source. */
export interface ExtractedMetricAttributes extends Telemetry.ExtractedMetric {
  /** The source whose logs the metric is extracted from. */
  sourceId: string;
}

/** Props for {@link ExtractedMetric.lookup}: find a rule this stack doesn't manage. */
export type ExtractedMetricLookup =
  | {
      /** The source it belongs to. */
      sourceId: string;
      /** The rule's id. */
      id: string;
      /** Team that owns the source, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The source it belongs to. */
      sourceId: string;
      /** The rule's name. Names aren't unique within the source: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Team that owns the source, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type ExtractedMetric = Resource<
  "BetterStack.Telemetry.ExtractedMetric",
  ExtractedMetricProps,
  ExtractedMetricAttributes,
  never,
  Providers,
  ExtractedMetricLookup
>;

/**
 * A rule that extracts a metric, or a label, from a {@link Source}'s logs:
 * `sqlExpression` is evaluated for each log line (fields are in the `raw`
 * JSON column, read with `JSONExtract(raw, …, 'Nullable(Type)')`), and the
 * `aggregations` are precomputed so dashboards chart it cheaply. An empty
 * (or omitted) `aggregations` makes it a label to filter and group by.
 *
 * The API has no endpoint to get one rule: it is read through the source's
 * list. `buildType` (whether a change also applies to logs already stored)
 * is never returned, so it is compared against the previous deploy.
 * `sourceId` replaces the rule when changed; everything else updates in
 * place.
 *
 * @see https://betterstack.com/docs/logs/dashboards/logs-to-metrics/
 *
 * ### Extracting metrics from logs
 * **Example:** A duration metric and a label
 * ```typescript
 * const app = yield* BetterStack.Telemetry.Source("app", { platform: "http" });
 * yield* BetterStack.Telemetry.ExtractedMetric("duration", {
 *   sourceId: app.id,
 *   name: "duration_ms",
 *   sqlExpression: "JSONExtract(raw, 'message_json', 'duration_ms', 'Nullable(Float64)')",
 *   aggregations: ["avg", "max", "min"],
 * });
 * yield* BetterStack.Telemetry.ExtractedMetric("log-type", {
 *   sourceId: app.id,
 *   name: "log_type",
 *   sqlExpression: "JSONExtract(raw, 'message_json', 'log_type', 'Nullable(String)')",
 * });
 * ```
 *
 * @resource
 * @product Telemetry
 */
export const ExtractedMetric = Resource<ExtractedMetric>("BetterStack.Telemetry.ExtractedMetric");

const parent = ["sourceId"] as const;

export const ExtractedMetricProvider = () =>
  crud(ExtractedMetric, {
    ops: {
      create: withParent(Telemetry.createExtractedMetric, parent),
      update: Telemetry.updateExtractedMetric,
      delete: Telemetry.deleteExtractedMetric,
      list: listWithParent(Telemetry.listExtractedMetric, parent),
    },
    key: (metric) => ({ sourceId: metric.sourceId, id: metric.id }),
    // No get: find the rule in its source's list.
    readViaList: {
      input: (metric) => ({ sourceId: metric.sourceId }),
      match: (item, metric) => item.id === metric.id,
    },
    lookup: {
      key: (lookup) => ({ sourceId: lookup.sourceId, id: "id" in lookup ? lookup.id : undefined }),
      match: (lookup, metric) => "name" in lookup && metric.name === lookup.name,
    },
    list: {
      parents: Telemetry.listSource.items({}).pipe(
        Stream.runCollect,
        Effect.map((sources) => Array.from(sources, (source) => ({ sourceId: source.id }))),
      ),
    },
    stables: ["id", "sourceId", "teamId"],
  });
