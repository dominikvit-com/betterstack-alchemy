import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { crud } from "../internal/crud.ts";
import { listWithParent, withParent } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link StatusPageResource}. */
export interface StatusPageResourceProps
  extends Omit<Incidents.CreateStatusPageResourceRequest, "teamId">, TeamProp {}

/**
 * Attributes of {@link StatusPageResource}: the resource as the API returns
 * it, including its current `status`, `availability` and `statusHistory`
 * (a snapshot from the last deploy or read).
 */
export interface StatusPageResourceAttributes extends Incidents.StatusPageResource {
  /** The status page the resource is on. */
  statusPageId: string;
}

/** Props for {@link StatusPageResource.lookup}: a resource is addressed through its page. */
export interface StatusPageResourceLookup {
  /** The status page's id. */
  statusPageId: string;
  /** The status page resource's id. */
  id: string;
  /** Team whose token selects the page, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type StatusPageResource = Resource<
  "BetterStack.Incidents.StatusPageResource",
  StatusPageResourceProps,
  StatusPageResourceAttributes,
  never,
  Providers,
  StatusPageResourceLookup
>;

/**
 * An item shown on a Better Stack {@link StatusPage}: a {@link Monitor},
 * {@link Heartbeat}, {@link MonitorGroup} or {@link HeartbeatGroup} (by
 * `resourceType` + `resourceId`), an integration, a logs chart, a catalog
 * reference, or a manually tracked item, under its `publicName`. It sits in a
 * {@link StatusPageSection} (`statusPageSectionId`), or in the page's first
 * section when that is left out.
 *
 * Every prop updates in place (moving between sections included) except
 * `statusPageId` (the parent) and `teamId`, which replace it. `position`
 * counts from 0 within the section; `fixedPosition` is never returned by the
 * API. Deleting it never affects the monitor or heartbeat it shows; a
 * manually tracked item or catalog reference nothing else uses is deleted
 * with it.
 *
 * @see https://betterstack.com/docs/uptime/api/list-existing-resources-of-a-status-page/
 *
 * ### Showing a monitor
 * **Example:** The public API's response times
 * ```typescript
 * const api = yield* BetterStack.Incidents.Monitor("api", {
 *   url: "https://api.acme.example.com/health",
 *   monitorType: "status",
 * });
 * const page = yield* BetterStack.Incidents.StatusPage("status", {
 *   companyName: "Acme Cloud",
 *   timezone: "UTC",
 * });
 * const section = yield* BetterStack.Incidents.StatusPageSection("api-section", {
 *   statusPageId: page.id,
 *   name: "API",
 * });
 * yield* BetterStack.Incidents.StatusPageResource("api-item", {
 *   statusPageId: page.id,
 *   statusPageSectionId: section.id,
 *   resourceType: "Monitor",
 *   resourceId: api.id,
 *   publicName: "Public API",
 *   explanation: "Requests to api.acme.example.com",
 *   widgetType: "response_times",
 * });
 * ```
 *
 * ### Showing a heartbeat
 * **Example:** A nightly job on the same page
 * ```typescript
 * const backup = yield* BetterStack.Incidents.Heartbeat("backup", {
 *   name: "Nightly backup",
 *   period: 86400,
 *   grace: 3600,
 * });
 * yield* BetterStack.Incidents.StatusPageResource("backup-item", {
 *   statusPageId: page.id,
 *   resourceType: "Heartbeat",
 *   resourceId: backup.id,
 *   publicName: "Backups",
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const StatusPageResource = Resource<StatusPageResource>(
  "BetterStack.Incidents.StatusPageResource",
);

export const StatusPageResourceProvider = () =>
  crud(StatusPageResource, {
    // The responses don't carry the page: stamp it from the request.
    ops: {
      create: withParent(Incidents.createStatusPageResource, ["statusPageId"]),
      read: withParent(Incidents.getStatusPageResource, ["statusPageId"]),
      update: Incidents.updateStatusPageResource,
      delete: Incidents.deleteStatusPageResource,
      list: listWithParent(Incidents.listStatusPageResource, ["statusPageId"]),
    },
    key: (resource) => ({ statusPageId: resource.statusPageId, id: resource.id }),
    // Enumerate every status page's resources.
    list: {
      parents: Stream.runCollect(Incidents.listStatusPage.items({})).pipe(
        Effect.map((pages) => pages.map((page) => ({ statusPageId: page.id }))),
      ),
    },
    lookup: { key: ({ statusPageId, id }) => ({ statusPageId, id }) },
    stables: ["id", "statusPageId"],
  });
