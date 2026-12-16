import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import { variablesMatch } from "../internal/fields.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";

/** Props of {@link Exploration}. Build `chart` and `queries` with `Chart.exploration(...)`. */
export interface ExplorationProps
  extends Omit<Telemetry.CreateExplorationRequest, "teamId" | "name">, TeamProp {
  /** Exploration name (the chart is named after it). Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link Exploration}: the exploration as the API returns it. */
export interface ExplorationAttributes extends Telemetry.Exploration {}

/** Props for {@link Exploration.lookup}: find an exploration this stack doesn't manage. */
export type ExplorationLookup =
  | {
      /** The exploration's id. */
      id: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The exploration's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type Exploration = Resource<
  "BetterStack.Telemetry.Exploration",
  ExplorationProps,
  ExplorationAttributes,
  never,
  Providers,
  ExplorationLookup
>;

/**
 * A saved exploration: one chart with its queries and variables over logs,
 * metrics or traces, kept in Explore (and in an {@link ExplorationGroup}
 * through `explorationGroupId`). `Chart.exploration(...)` turns any
 * {@link Chart} helper's chart into its `chart` and `queries`. An
 * {@link Alert} can watch it through `explorationId`.
 *
 * `name` defaults to a generated unique name. `sourceId` and `sourceType`
 * are never returned by the API: changes are detected against the previous
 * deploy and switch the source in place. `chart` and `queries` are compared member by member
 * with the live exploration, so what the API fills in (the chart's name,
 * setting defaults) is not a change; `variables` are matched by name,
 * ignoring the built-in variables it adds. An update replaces each of them
 * whole. Removing `explorationGroupId` clears it.
 *
 * @see https://betterstack.com/docs/logs/api/explorations/list/
 *
 * ### Saving an exploration
 * **Example:** Error rate as a line chart
 * ```typescript
 * const Chart = BetterStack.Telemetry.Chart;
 * yield* BetterStack.Telemetry.Exploration("error-rate", {
 *   name: "Error rate",
 *   dateRangeFrom: "now-24h",
 *   dateRangeTo: "now",
 *   ...Chart.exploration(
 *     Chart.line({ sql: Chart.timeSeries({ where: `${Chart.json("level")} = 'error'` }) }),
 *   ),
 * });
 * ```
 *
 * **Example:** As the API takes it
 * ```typescript
 * yield* BetterStack.Telemetry.Exploration("errors-raw", {
 *   name: "Errors",
 *   chart: { chartType: "line_chart" },
 *   queries: [
 *     {
 *       queryType: "sql_expression",
 *       sqlQuery:
 *         "SELECT {{time}} AS time, count(*) AS value FROM {{source}} WHERE dt BETWEEN {{start_time}} AND {{end_time}} GROUP BY time",
 *     },
 *   ],
 * });
 * ```
 *
 * @resource
 * @product Telemetry
 */
export const Exploration = Resource<Exploration>("BetterStack.Telemetry.Exploration");

export const ExplorationProvider = () =>
  crud(Exploration, {
    ops: {
      create: Telemetry.createExploration,
      read: Telemetry.getExploration,
      update: Telemetry.updateExploration,
      delete: Telemetry.deleteExploration,
      list: Telemetry.listExploration,
    },
    key: (exploration) => ({ id: exploration.id }),
    physicalName: { prop: "name" },
    nullOnRemove: ["explorationGroupId"],
    sentWith: { sourceType: "sourceId" },
    // Compared member by member with the live value: the API answers them with the
    // chart's name, setting defaults and the built-in variables filled in.
    inPlace: {
      chart: {
        onCreate: true,
        set: (exploration, chart) =>
          Telemetry.updateExploration({ id: exploration.id, teamId: exploration.teamId, chart }),
      },
      queries: {
        onCreate: true,
        set: (exploration, queries) =>
          Telemetry.updateExploration({ id: exploration.id, teamId: exploration.teamId, queries }),
      },
      variables: {
        onCreate: true,
        // By name against the live list, ignoring the built-ins the API adds.
        matches: variablesMatch,
        set: (exploration, variables) =>
          Telemetry.updateExploration({
            id: exploration.id,
            teamId: exploration.teamId,
            variables,
          }),
      },
    },
    // Adopt an exploration with the same explicit name.
    adoptBy: {
      match: (props) =>
        props.name === undefined ? undefined : (exploration) => exploration.name === props.name,
    },
    lookup: {
      match: (lookup, exploration) => "name" in lookup && exploration.name === lookup.name,
    },
    stables: ["id", "teamId", "createdAt"],
  });
