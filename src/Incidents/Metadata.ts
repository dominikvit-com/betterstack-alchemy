import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import { mapOutput, withoutNulls } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link Metadata}. */
export interface MetadataProps extends Omit<Incidents.CreateMetadataRequest, "teamId">, TeamProp {}

/** Attributes of {@link Metadata}: the metadata entry as the API returns it. */
export interface MetadataAttributes extends Omit<Incidents.Metadata, "relationships"> {}

/** Props for {@link Metadata.lookup}: find a metadata entry this stack doesn't manage. */
export type MetadataLookup =
  | {
      /** The metadata entry's id. */
      id: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The metadata key, such as `Owner`. A key is unique per owner; more than one match fails with `AmbiguousLookup`. */
      key: string;
      /** The kind of object the key is attached to, such as `Monitor` or `Heartbeat`. */
      ownerType: Incidents.CreateMetadataRequest["ownerType"];
      /** The id of the object the key is attached to. */
      ownerId: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type Metadata = Resource<
  "BetterStack.Incidents.Metadata",
  MetadataProps,
  MetadataAttributes,
  never,
  Providers,
  MetadataLookup
>;

/**
 * A Better Stack metadata entry: a key with one or more values attached to a
 * monitor, heartbeat, incident or integration (`ownerType` + `ownerId`), such
 * as the team that owns it. Values are `String`s or references to catalog
 * items (`EscalationPolicy`, `OnCallSchedule`, `User`, `Team`, …), and
 * escalation policies and catalog relations match incidents on them.
 *
 * `key`, `values`, `ownerType` and `ownerId` update in place (changing the
 * owner moves the key to another object); `teamId` replaces the entry. `mode`
 * only says what create does when the owner already has the key (`replace`
 * or `merge`): the API never returns it, and changing it later does nothing.
 *
 * A monitor's or heartbeat's own `metadata` prop writes the same keys: manage
 * a key in one place only.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-existing-metadata/
 *
 * ### Tagging a monitor
 * **Example:** The team that owns a monitor
 * ```typescript
 * const site = yield* BetterStack.Incidents.Monitor("site", {
 *   url: "https://example.com",
 *   monitorType: "status",
 * });
 * yield* BetterStack.Incidents.Metadata("site-owner", {
 *   ownerType: "Monitor",
 *   ownerId: site.id,
 *   key: "Owner",
 *   values: [{ type: "String", value: "Platform team" }],
 * });
 * ```
 *
 * ### Pointing a heartbeat at its escalation policy
 * **Example:** A reference value
 * ```typescript
 * const policy = yield* BetterStack.Incidents.EscalationPolicy("payments", {
 *   name: "Payments on-call",
 *   steps: [{ type: "escalation", waitBefore: 0, stepMembers: [{ type: "current_on_call" }] }],
 * });
 * const job = yield* BetterStack.Incidents.Heartbeat("settlement", {
 *   name: "Settlement job",
 *   period: 3600,
 *   grace: 600,
 * });
 * yield* BetterStack.Incidents.Metadata("settlement-policy", {
 *   ownerType: "Heartbeat",
 *   ownerId: job.id,
 *   key: "Escalation policy",
 *   values: [{ type: "EscalationPolicy", itemId: policy.id }],
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const Metadata = Resource<Metadata>("BetterStack.Incidents.Metadata");

/** The API answers `name: null` on values that never had one: drop it, so values compare as sent. */
const normalized = (entry: Incidents.Metadata): Incidents.Metadata =>
  entry.values === undefined ? entry : { ...entry, values: entry.values.map(withoutNulls) };

export const MetadataProvider = () =>
  crud(Metadata, {
    ops: {
      create: mapOutput(Incidents.createMetadata, normalized),
      read: mapOutput(Incidents.getMetadata, normalized),
      update: Incidents.updateMetadata,
      delete: Incidents.deleteMetadata,
      list: Incidents.listMetadata,
    },
    key: (entry) => ({ id: entry.id }),
    toAttributes: ({ relationships: _, ...entry }) => entry,
    // `mode` only steers create (replace vs merge into an existing key); a
    // later change neither replaces nor updates.
    ignoreChanges: ["mode"],
    // Adopt the entry with the same owner and key (unique per owner).
    adoptBy: {
      match: (props) => (entry) =>
        entry.ownerType === props.ownerType &&
        entry.ownerId === props.ownerId &&
        entry.key === props.key,
    },
    // By owner and key (the list filters on the owner).
    lookup: {
      match: (lookup, entry) =>
        "key" in lookup &&
        entry.ownerType === lookup.ownerType &&
        String(entry.ownerId) === String(lookup.ownerId) &&
        entry.key === lookup.key,
    },
    stables: ["id", "teamId"],
  });
