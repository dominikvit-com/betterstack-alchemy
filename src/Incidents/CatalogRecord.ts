import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { crud } from "../internal/crud.ts";
import { listWithParent, withParent } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link CatalogRecord}. */
export interface CatalogRecordProps
  extends Omit<Incidents.CreateCatalogRecordRequest, "teamId">, TeamProp {}

/** Attributes of {@link CatalogRecord}: the record as the API returns it, plus its relation. */
export interface CatalogRecordAttributes extends Incidents.CatalogRecord {
  /** The catalog relation the record belongs to. */
  catalogRelationId: string;
}

/** Props for {@link CatalogRecord.lookup}: a record is addressed through its relation. */
export interface CatalogRecordLookup {
  /** The catalog relation's id. */
  catalogRelationId: string;
  /** The record's id. */
  id: string;
  /** Team whose token selects the organization, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type CatalogRecord = Resource<
  "BetterStack.Incidents.CatalogRecord",
  CatalogRecordProps,
  CatalogRecordAttributes,
  never,
  Providers,
  CatalogRecordLookup
>;

/**
 * A Better Stack catalog record: one row of a {@link CatalogRelation}, with
 * values for its attributes. Each entry of `attributes` names a column (by
 * `name` or `id`) and its values: `String`s, or references to catalog items
 * such as an `EscalationPolicy`, `OnCallSchedule`, `User` or `Team` by
 * `itemId`.
 *
 * `attributes` updates in place and replaces every value of the record;
 * `catalogRelationId` (the parent) and `teamId` replace the record.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-catalog-records/
 *
 * ### Adding a record
 * **Example:** Route a service to its escalation policy
 * ```typescript
 * const policy = yield* BetterStack.Incidents.EscalationPolicy("payments", {
 *   name: "Payments on-call",
 *   steps: [{ type: "escalation", waitBefore: 0, stepMembers: [{ type: "current_on_call" }] }],
 * });
 * const routing = yield* BetterStack.Incidents.CatalogRelation("routing", {
 *   name: "Service routing",
 *   attributes: [{ name: "Service", primary: true }, { name: "Escalation policy" }],
 * });
 * yield* BetterStack.Incidents.CatalogRecord("payments-api", {
 *   catalogRelationId: routing.id,
 *   attributes: [
 *     { attribute: { name: "Service" }, values: [{ type: "String", value: "payments-api" }] },
 *     {
 *       attribute: { name: "Escalation policy" },
 *       values: [{ type: "EscalationPolicy", itemId: policy.id }],
 *     },
 *   ],
 * });
 * ```
 *
 * ### Looking up a record
 * **Example:** By relation and id
 * ```typescript
 * const row = BetterStack.Incidents.CatalogRecord.lookup({ catalogRelationId: "123", id: "456" });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const CatalogRecord = Resource<CatalogRecord>("BetterStack.Incidents.CatalogRecord");

export const CatalogRecordProvider = () =>
  crud(CatalogRecord, {
    // The responses don't carry the relation: stamp it from the request.
    ops: {
      create: withParent(Incidents.createCatalogRecord, ["catalogRelationId"]),
      read: withParent(Incidents.getCatalogRecord, ["catalogRelationId"]),
      update: Incidents.updateCatalogRecord,
      delete: Incidents.deleteCatalogRecord,
      list: listWithParent(Incidents.listCatalogRecord, ["catalogRelationId"]),
    },
    key: (record) => ({ catalogRelationId: record.catalogRelationId, id: record.id }),
    // Enumerate every relation's records.
    list: {
      parents: Stream.runCollect(Incidents.listCatalogRelation.items({})).pipe(
        Effect.map((relations) =>
          relations.map((relation) => ({ catalogRelationId: relation.id })),
        ),
      ),
    },
    lookup: { key: ({ catalogRelationId, id }) => ({ catalogRelationId, id }) },
    stables: ["id", "catalogRelationId"],
  });
