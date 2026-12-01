import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { crud } from "../internal/crud.ts";
import { listWithParent, withParent } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link StatusPageSection}. */
export interface StatusPageSectionProps
  extends Omit<Incidents.CreateStatusPageSectionRequest, "teamId">, TeamProp {}

/** Attributes of {@link StatusPageSection}: the section as the API returns it. */
export interface StatusPageSectionAttributes extends Omit<
  Incidents.StatusPageSection,
  "statusPageId"
> {
  /** The status page the section is on. */
  statusPageId: string;
}

/** Props for {@link StatusPageSection.lookup}: a section is addressed through its page. */
export interface StatusPageSectionLookup {
  /** The status page's id. */
  statusPageId: string;
  /** The section's id. */
  id: string;
  /** Team whose token selects the page, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type StatusPageSection = Resource<
  "BetterStack.Incidents.StatusPageSection",
  StatusPageSectionProps,
  StatusPageSectionAttributes,
  never,
  Providers,
  StatusPageSectionLookup
>;

/**
 * A section of a Better Stack {@link StatusPage}: a titled block that groups
 * the {@link StatusPageResource}s shown on the page (a "Website" section, an
 * "API" section, …).
 *
 * `name`, `position` and `fixedPosition` update in place; `statusPageId`
 * (the parent) and `teamId` replace the section. `position` counts from 0:
 * inserting at a position shifts the sections at or after it, and with
 * `fixedPosition: true` the position is saved as given and nothing moves.
 * `fixedPosition` is never returned by the API.
 *
 * Deleting a section also deletes the status page resources placed in it
 * (the monitors and heartbeats they show are not affected); a
 * {@link StatusPageResource} that pointed into a deleted section is created
 * again on its next deploy.
 *
 * @see https://betterstack.com/docs/uptime/api/list-existing-sections-of-a-status-page/
 *
 * ### Adding sections to a page
 * **Example:** Two sections in a fixed order
 * ```typescript
 * const page = yield* BetterStack.Incidents.StatusPage("status", {
 *   companyName: "Acme Cloud",
 *   timezone: "UTC",
 * });
 * const website = yield* BetterStack.Incidents.StatusPageSection("website", {
 *   statusPageId: page.id,
 *   name: "Website",
 *   position: 0,
 * });
 * const api = yield* BetterStack.Incidents.StatusPageSection("api", {
 *   statusPageId: page.id,
 *   name: "API",
 *   position: 1,
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const StatusPageSection = Resource<StatusPageSection>(
  "BetterStack.Incidents.StatusPageSection",
);

export const StatusPageSectionProvider = () =>
  crud(StatusPageSection, {
    // The responses carry the page id as a number (or not at all): stamp it from the request.
    ops: {
      create: withParent(Incidents.createStatusPageSection, ["statusPageId"]),
      read: withParent(Incidents.getStatusPageSection, ["statusPageId"]),
      update: Incidents.updateStatusPageSection,
      delete: Incidents.deleteStatusPageSection,
      list: listWithParent(Incidents.listStatusPageSection, ["statusPageId"]),
    },
    key: (section) => ({ statusPageId: section.statusPageId, id: section.id }),
    // Enumerate every status page's sections.
    list: {
      parents: Stream.runCollect(Incidents.listStatusPage.items({})).pipe(
        Effect.map((pages) => pages.map((page) => ({ statusPageId: page.id }))),
      ),
    },
    lookup: { key: ({ statusPageId, id }) => ({ statusPageId, id }) },
    stables: ["id", "statusPageId"],
  });
