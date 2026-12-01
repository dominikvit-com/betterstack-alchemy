import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link StatusPageGroup}. */
export interface StatusPageGroupProps
  extends Omit<Incidents.CreateStatusPageGroupRequest, "teamId" | "name">, TeamProp {
  /** Group name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link StatusPageGroup}: the group as the API returns it. */
export interface StatusPageGroupAttributes extends Incidents.StatusPageGroup {}

/** Props for {@link StatusPageGroup.lookup}: find a status page group this stack doesn't manage. */
export interface StatusPageGroupLookup {
  /** The group's id. */
  id: string;
  /** Team whose token selects the organization, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type StatusPageGroup = Resource<
  "BetterStack.Incidents.StatusPageGroup",
  StatusPageGroupProps,
  StatusPageGroupAttributes,
  never,
  Providers,
  StatusPageGroupLookup
>;

/**
 * A Better Stack status page group: keeps related {@link StatusPage} pages
 * together. Status page groups belong to the organization, not to one team;
 * pages join a group through their `statusPageGroupId`.
 *
 * `name` defaults to a generated unique name; `name` and `sortIndex` update
 * in place (removing `sortIndex` clears it). `organizationId` and `teamId`
 * replace the group. `organizationId` is never returned by the API: it is
 * compared against the previous deploy's props.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-status-page-groups/
 *
 * ### Creating a status page group
 * **Example:** Group a product's status pages
 * ```typescript
 * const pages = yield* BetterStack.Incidents.StatusPageGroup("acme", { name: "Acme Cloud" });
 * yield* BetterStack.Incidents.StatusPage("acme-status", {
 *   companyName: "Acme Cloud",
 *   subdomain: "acme-cloud-status",
 *   timezone: "UTC",
 *   statusPageGroupId: pages.id,
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const StatusPageGroup = Resource<StatusPageGroup>("BetterStack.Incidents.StatusPageGroup");

export const StatusPageGroupProvider = () =>
  crud(StatusPageGroup, {
    ops: {
      create: Incidents.createStatusPageGroup,
      read: Incidents.getStatusPageGroup,
      update: Incidents.updateStatusPageGroup,
      delete: Incidents.deleteStatusPageGroup,
      list: Incidents.listStatusPageGroup,
    },
    key: (group) => ({ id: group.id }),
    physicalName: { prop: "name" },
    nullOnRemove: ["sortIndex"],
    // Adopt a group with the same explicit name.
    adoptBy: {
      match: (props) =>
        props.name === undefined ? undefined : (group) => group.name === props.name,
    },
    stables: ["id", "createdAt"],
  });
