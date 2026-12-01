import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { crud } from "../internal/crud.ts";
import { listWithParent, withParent } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import { unpaged } from "../internal/unpaged.ts";
import type { Providers } from "../Providers.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";

/** Props of {@link DashboardSection}. */
export interface DashboardSectionProps
  extends Omit<Telemetry.CreateDashboardSectionRequest, "teamId">, TeamProp {}

/** Attributes of {@link DashboardSection}: the section as the API returns it, with its dashboard. */
export interface DashboardSectionAttributes extends Telemetry.DashboardSection {
  /** The dashboard the section is on. */
  dashboardId: string;
}

/** Props for {@link DashboardSection.lookup}: find a section this stack doesn't manage. */
export type DashboardSectionLookup =
  | {
      /** The dashboard it is on. */
      dashboardId: string;
      /** The section's id. */
      id: string;
      /** Team that owns the dashboard, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The dashboard it is on. */
      dashboardId: string;
      /** The section's name. Names aren't unique within the dashboard: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Team that owns the dashboard, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type DashboardSection = Resource<
  "BetterStack.Telemetry.DashboardSection",
  DashboardSectionProps,
  DashboardSectionAttributes,
  never,
  Providers,
  DashboardSectionLookup
>;

/**
 * A full-width section divider that groups the charts below it on a
 * {@link Dashboard}, optionally `collapsed`. A chart joins a section by its
 * position (`y` below the section's), or on create by the section's name
 * (`DashboardChart`'s `section`).
 *
 * `dashboardId` replaces the section when changed; everything else updates
 * in place. Without `y` the section goes below everything else. When `y`
 * moves the section onto a chart, the dashboard rearranges its layout
 * shortly after, so the section's live `y` can differ from the one sent.
 * Removing `name` or `explanation` from the config clears it.
 *
 * @see https://betterstack.com/docs/logs/api/dashboard-sections/list/
 *
 * ### Sections on a dashboard
 * **Example:** An errors section and a collapsed one
 * ```typescript
 * const app = yield* BetterStack.Telemetry.Dashboard("app", { name: "Production app" });
 * yield* BetterStack.Telemetry.DashboardSection("errors", {
 *   dashboardId: app.id,
 *   name: "Errors",
 *   y: 10,
 * });
 * yield* BetterStack.Telemetry.DashboardSection("jobs", {
 *   dashboardId: app.id,
 *   name: "Background jobs",
 *   collapsed: true,
 * });
 * ```
 *
 * @resource
 * @product Telemetry
 */
export const DashboardSection = Resource<DashboardSection>(
  "BetterStack.Telemetry.DashboardSection",
);

const parent = ["dashboardId"] as const;

export const DashboardSectionProvider = () =>
  crud(DashboardSection, {
    ops: {
      create: withParent(Telemetry.createDashboardSection, parent),
      read: withParent(Telemetry.getDashboardSection, parent),
      update: Telemetry.updateDashboardSection,
      delete: Telemetry.deleteDashboardSection,
      list: listWithParent(unpaged(Telemetry.listDashboardSection), parent),
    },
    key: (section) => ({ dashboardId: section.dashboardId, id: section.id }),
    nullOnRemove: ["explanation", "name"],
    lookup: {
      key: (lookup) => ({
        dashboardId: lookup.dashboardId,
        id: "id" in lookup ? lookup.id : undefined,
      }),
      match: (lookup, section) => "name" in lookup && section.name === lookup.name,
    },
    list: {
      parents: Telemetry.listDashboard.items({}).pipe(
        Stream.runCollect,
        Effect.map((dashboards) =>
          Array.from(dashboards, (dashboard) => ({ dashboardId: dashboard.id })),
        ),
      ),
    },
    stables: ["id", "dashboardId", "teamId"],
  });
