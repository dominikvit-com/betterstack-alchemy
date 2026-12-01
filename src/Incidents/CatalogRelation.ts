import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link CatalogRelation}. */
export interface CatalogRelationProps
  extends Omit<Incidents.CreateCatalogRelationRequest, "teamId" | "name">, TeamProp {
  /** Catalog relation name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link CatalogRelation}: the relation as the API returns it, attribute ids included. */
export interface CatalogRelationAttributes extends Incidents.CatalogRelation {}

/** Props for {@link CatalogRelation.lookup}: find a catalog relation this stack doesn't manage. */
export interface CatalogRelationLookup {
  /** The relation's id. */
  id: string;
  /** Team whose token selects the organization, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type CatalogRelation = Resource<
  "BetterStack.Incidents.CatalogRelation",
  CatalogRelationProps,
  CatalogRelationAttributes,
  never,
  Providers,
  CatalogRelationLookup
>;

/**
 * A Better Stack catalog relation: a table in the on-call catalog, such as
 * services or teams. Its `attributes` are the columns; {@link CatalogRecord}
 * rows fill them. When an incident's metadata matches a record's primary
 * attributes, the incident gets the record's other attributes as metadata
 * (an owner, an escalation policy, …).
 *
 * `name`, `description`, `matchMode` and `attributes` update in place;
 * `organizationId` and `teamId` replace the relation. `name` defaults to a
 * generated unique name. `attributes` sent on update replaces every column:
 * a column left out is removed with its values in every record, and a column
 * kept by name keeps its values. List primary attributes first (the API
 * always orders them first). Removing `description` clears it.
 * `organizationId` is never returned: it is compared against the previous
 * deploy's props.
 *
 * The catalog needs a paid plan: on a plan without it every create fails with
 * a typed `Forbidden` ("You can't add a Catalog relation. Please upgrade your
 * account to add Catalog relations.").
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-catalog-relations/
 *
 * ### Creating a catalog relation
 * **Example:** Who owns each service
 * ```typescript
 * const services = yield* BetterStack.Incidents.CatalogRelation("services", {
 *   name: "Services",
 *   description: "Who owns each service",
 *   attributes: [{ name: "Service", primary: true }, { name: "Owner" }],
 * });
 * yield* BetterStack.Incidents.CatalogRecord("checkout", {
 *   catalogRelationId: services.id,
 *   attributes: [
 *     { attribute: { name: "Service" }, values: [{ type: "String", value: "checkout-api" }] },
 *     { attribute: { name: "Owner" }, values: [{ type: "String", value: "Payments team" }] },
 *   ],
 * });
 * ```
 *
 * **Example:** Match on service and environment together
 * ```typescript
 * yield* BetterStack.Incidents.CatalogRelation("service-environments", {
 *   name: "Service environments",
 *   matchMode: "all",
 *   attributes: [
 *     { name: "Service", primary: true },
 *     { name: "Environment", primary: true },
 *     { name: "Escalation policy" },
 *   ],
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const CatalogRelation = Resource<CatalogRelation>("BetterStack.Incidents.CatalogRelation");

export const CatalogRelationProvider = () =>
  crud(CatalogRelation, {
    ops: {
      create: Incidents.createCatalogRelation,
      read: Incidents.getCatalogRelation,
      update: Incidents.updateCatalogRelation,
      delete: Incidents.deleteCatalogRelation,
      list: Incidents.listCatalogRelation,
    },
    key: (relation) => ({ id: relation.id }),
    physicalName: { prop: "name" },
    // the API answers each attribute with its id: compare only what the config declares (same items, same order).
    compare: { attributes: "subset" },
    nullOnRemove: ["description"],
    // Adopt a relation with the same explicit name.
    adoptBy: {
      match: (props) =>
        props.name === undefined ? undefined : (relation) => relation.name === props.name,
    },
    stables: ["id"],
  });
