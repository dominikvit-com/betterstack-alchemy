import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/**
 * Props of {@link StatusPage}: the Uptime API's status page fields, camelCased.
 * The page's sections and the monitors on it are separate resources
 * ({@link StatusPageSection}, {@link StatusPageResource}).
 */
export interface StatusPageProps
  extends Omit<Incidents.CreateStatusPageRequest, "teamId" | "subdomain">, TeamProp {
  /**
   * Subdomain of the page's default address (see `publicUrl`). Must be unique across Better Stack, up to 63 characters of letters,
   * digits, dashes and underscores. Defaults to a unique lowercase name
   * generated from the stack, stage and logical id, kept across updates.
   */
  subdomain?: string;
}

/**
 * Attributes of {@link StatusPage}: the page as the API returns it, including
 * its `publicUrl`, `aggregateState` and a snapshot of its `sections`. The
 * write-only `password` is never returned.
 */
export interface StatusPageAttributes extends Incidents.StatusPage {}

/** Props for {@link StatusPage.lookup}: find a status page this stack doesn't manage. */
export interface StatusPageLookup {
  /** The status page's id. */
  id: string;
  /** Team whose token selects the page, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type StatusPage = Resource<
  "BetterStack.Incidents.StatusPage",
  StatusPageProps,
  StatusPageAttributes,
  never,
  Providers,
  StatusPageLookup
>;

/**
 * A Better Stack status page: a public or private page that shows your
 * users the health of your services, with incident history, maintenance and
 * subscriptions. What it shows is organized in {@link StatusPageSection}s,
 * each listing {@link StatusPageResource}s (monitors, heartbeats, groups, …).
 *
 * Every prop updates in place except `organizationId` and `teamId`, which
 * replace the page. `subdomain` defaults to a generated unique name. The
 * `password` (with `passwordEnabled: true`) is never returned by the API:
 * changes are detected against the previous deploy's props, and removing it
 * clears it. Removing other nullable props (`customDomain`, `companyUrl`,
 * logos, `customCss`, `announcement`, `statusPageGroupId`, …) clears them;
 * `ipAllowlist` and `navigationLinks` keep their last value when removed.
 *
 * The API's update-only `sections` (all sections and resources in one
 * request) is not a prop here: manage them with {@link StatusPageSection} and
 * {@link StatusPageResource}, so each one is created, changed and deleted on
 * its own.
 *
 * @see https://betterstack.com/docs/uptime/api/create-a-new-status-page/
 *
 * ### Creating a status page
 * **Example:** A public page for a product, with its own domain
 * ```typescript
 * const status = yield* BetterStack.Incidents.StatusPage("status", {
 *   companyName: "Acme Cloud",
 *   companyUrl: "https://acme.example.com",
 *   subdomain: "acme-cloud-status",
 *   customDomain: "status.acme.example.com",
 *   timezone: "UTC",
 *   design: "v2",
 *   theme: "system",
 *   subscribable: true,
 *   automaticReports: true,
 * });
 * ```
 *
 * ### Showing monitors in sections
 * **Example:** A website section and an API section
 * ```typescript
 * const website = yield* BetterStack.Incidents.Monitor("website", {
 *   url: "https://acme.example.com",
 *   monitorType: "status",
 * });
 * const api = yield* BetterStack.Incidents.Monitor("api", {
 *   url: "https://api.acme.example.com/health",
 *   monitorType: "status",
 * });
 * const page = yield* BetterStack.Incidents.StatusPage("status", {
 *   companyName: "Acme Cloud",
 *   timezone: "UTC",
 * });
 * const core = yield* BetterStack.Incidents.StatusPageSection("core", {
 *   statusPageId: page.id,
 *   name: "Core services",
 *   position: 0,
 * });
 * yield* BetterStack.Incidents.StatusPageResource("website-item", {
 *   statusPageId: page.id,
 *   statusPageSectionId: core.id,
 *   resourceType: "Monitor",
 *   resourceId: website.id,
 *   publicName: "Website",
 *   widgetType: "history",
 * });
 * yield* BetterStack.Incidents.StatusPageResource("api-item", {
 *   statusPageId: page.id,
 *   statusPageSectionId: core.id,
 *   resourceType: "Monitor",
 *   resourceId: api.id,
 *   publicName: "Public API",
 *   widgetType: "response_times",
 * });
 * ```
 *
 * ### A private page
 * **Example:** Password-protected, hidden from search engines
 * ```typescript
 * yield* BetterStack.Incidents.StatusPage("internal", {
 *   companyName: "Acme internal",
 *   timezone: "UTC",
 *   passwordEnabled: true,
 *   password: Redacted.make(process.env.STATUS_PAGE_PASSWORD ?? ""),
 *   hideFromSearchEngines: true,
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const StatusPage = Resource<StatusPage>("BetterStack.Incidents.StatusPage");

export const StatusPageProvider = () =>
  crud(StatusPage, {
    ops: {
      create: Incidents.createStatusPage,
      read: Incidents.getStatusPage,
      update: Incidents.updateStatusPage,
      delete: Incidents.deleteStatusPage,
      list: Incidents.listStatusPage,
    },
    key: (page) => ({ id: page.id }),
    physicalName: { prop: "subdomain", maxLength: 63, lowercase: true },
    // Adopt the page with the same explicit subdomain (unique across Better Stack).
    adoptBy: {
      match: (props) =>
        props.subdomain === undefined ? undefined : (page) => page.subdomain === props.subdomain,
    },
    nullOnRemove: [
      "announcement",
      "announcementEmbedCss",
      "announcementEmbedLink",
      "companyUrl",
      "contactUrl",
      "customCss",
      "customDomain",
      "customJavascript",
      "darkLogoRemoteUrl",
      "darkLogoUrl",
      "faviconRemoteUrl",
      "googleAnalyticsId",
      "logoRemoteUrl",
      "logoUrl",
      "password",
      "statusPageGroupId",
    ],
    // The subdomain and custom domain are unique across Better Stack: a replacement that
    // keeps an explicit one can only be created once the old page is gone.
    deleteFirst: (news, olds) =>
      (news.subdomain !== undefined && news.subdomain === olds.subdomain) ||
      (news.customDomain != null && news.customDomain === olds.customDomain),
    stables: ["id", "organizationId", "createdAt"],
  });
