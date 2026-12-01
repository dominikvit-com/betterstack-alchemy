/**
 * Better Stack Telemetry reference data: the data regions a source can
 * store its data in, the dashboard templates a dashboard can start from,
 * the Google Cloud metrics a GCP source can collect, and the fields a
 * source has seen (for writing queries and extracted metrics).
 *
 * Plain Effects over the SDK: use them in a stack program at plan time (the
 * providers bring the credentials) or in any Effect program given
 * `BetterStack.fromApiToken(...)` and an `HttpClient`. Lists are read in
 * full. Finders fail with the typed {@link ReferenceNotFound}.
 *
 * Errors stay typed (`ReferenceNotFound` and the SDK's tags) so plain Effect
 * code can branch on them. A stack program may only fail with
 * `ConfigError`, so inside `Alchemy.Stack(...)` end a plan-time read with
 * `Effect.orDie`: a miss then stops the plan, as a `lookup` that finds
 * nothing does.
 *
 * ```typescript
 * const regions = yield* BetterStack.Telemetry.dataRegions();
 * const template = yield* BetterStack.Telemetry.findDashboardTemplate("Node.js");
 * ```
 *
 * @see https://betterstack.com/docs/logs/api/data-regions/
 */
import * as Effect from "effect/Effect";
import { collect, findOr } from "../internal/reference.ts";
import type { BetterStackOpContext } from "../sdk/protocol.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";

export { ReferenceNotFound, type ReferenceKind } from "../internal/reference.ts";

/** Which team to ask. */
export interface TeamOptions {
  /** Team, such as `t123`. Defaults to the credentials' team. */
  readonly teamId?: string | undefined;
}

const team = (options: TeamOptions | undefined) =>
  options?.teamId === undefined ? {} : { teamId: options.teamId };

/**
 * The data regions (and dedicated clusters) the team can store a source's
 * data in. `Telemetry.Source`'s `dataRegion`
 * takes `europe`, `us` or `singapore` for a `kind: "region"` entry (listed by
 * its display name: `Europe`, `United States`, `Singapore`) and the
 * `name` of a dedicated cluster as listed.
 *
 * @see https://betterstack.com/docs/logs/api/data-regions/
 *
 * **Example:**
 * ```typescript
 * const regions = (yield* BetterStack.Telemetry.dataRegions()).map((region) => region.name);
 * ```
 */
export const dataRegions = (
  options?: TeamOptions,
): Effect.Effect<
  Array<Telemetry.DataRegion>,
  Telemetry.ListDataRegionError,
  BetterStackOpContext
> => Effect.map(Telemetry.listDataRegion({ ...team(options) }), (r) => [...(r.data ?? [])]);

/**
 * One data region by name (case-insensitive). Fails with
 * {@link ReferenceNotFound} when the team can't use it.
 *
 * @see https://betterstack.com/docs/logs/api/data-regions/
 *
 * **Example:**
 * ```typescript
 * const region = yield* BetterStack.Telemetry.dataRegion("Europe");
 * ```
 */
export const dataRegion = (name: string, options?: TeamOptions) =>
  Effect.flatMap(dataRegions(options), (all) =>
    findOr(all, (region) => region.name?.toLowerCase() === name.toLowerCase(), "dataRegion", name),
  );

/**
 * The dashboard templates a `Telemetry.Dashboard` can be created from
 * (pass the template's `id` as its `templateId`), with their categories.
 *
 * @see https://betterstack.com/docs/logs/api/dashboards/templates/
 *
 * **Example:**
 * ```typescript
 * const templates = yield* BetterStack.Telemetry.dashboardTemplates();
 * ```
 */
export const dashboardTemplates = (
  options?: TeamOptions,
): Effect.Effect<
  Array<Telemetry.DashboardTemplate>,
  Telemetry.ListDashboardTemplateError,
  BetterStackOpContext
> => collect(Telemetry.listDashboardTemplate.items({ ...team(options) }));

/**
 * One dashboard template by its exact name (the Terraform data source looks
 * it up by `name`). Fails with {@link ReferenceNotFound} when there is none.
 *
 * @see https://betterstack.com/docs/logs/api/dashboards/templates/
 *
 * **Example:**
 * ```typescript
 * const template = yield* BetterStack.Telemetry.findDashboardTemplate("Node.js");
 * ```
 */
export const findDashboardTemplate = (name: string, options?: TeamOptions) =>
  Effect.flatMap(dashboardTemplates(options), (all) =>
    findOr(all, (template) => template.name === name, "dashboardTemplate", name),
  );

/**
 * The Google Cloud metrics a GCP source can collect, each with whether the
 * source's `gcpMetricsFilters` collect it now.
 *
 * @see https://betterstack.com/docs/logs/api/sources/gcp-metrics/
 *
 * **Example:**
 * ```typescript
 * const collected = (yield* BetterStack.Telemetry.gcpMetrics(source.id)).filter((m) => m.collected);
 * ```
 */
export const gcpMetrics = (
  sourceId: string,
  options?: TeamOptions,
): Effect.Effect<Array<Telemetry.GcpMetric>, Telemetry.ListGcpMetricError, BetterStackOpContext> =>
  collect(Telemetry.listGcpMetric.items({ sourceId, ...team(options) }));

/** Options of {@link sourceFields}. */
export interface SourceFieldOptions extends TeamOptions {
  /** Which of the source's data: `logs` (default), `spans`, `exceptions` or `web_events`. */
  readonly sourceType?: Telemetry.ListSourceFieldRequestSourceType | undefined;
}

/**
 * The fields a source's data has carried, with their types and the path
 * parts a `JSONExtract` needs. Use them to write chart queries, alerts and
 * `Telemetry.ExtractedMetric` expressions against fields that exist.
 *
 * @see https://betterstack.com/docs/logs/api/sources/fields/
 *
 * **Example:**
 * ```typescript
 * const fields = yield* BetterStack.Telemetry.sourceFields(source.id, { sourceType: "spans" });
 * ```
 */
export const sourceFields = (
  sourceId: string,
  options?: SourceFieldOptions,
): Effect.Effect<
  Array<Telemetry.SourceField>,
  Telemetry.ListSourceFieldError,
  BetterStackOpContext
> =>
  Effect.map(
    Telemetry.listSourceField({
      sourceId,
      ...team(options),
      ...(options?.sourceType === undefined ? {} : { sourceType: options.sourceType }),
    }),
    (r) => [...(r.data ?? [])],
  );
