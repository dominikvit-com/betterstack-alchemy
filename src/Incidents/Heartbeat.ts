import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link Heartbeat}: the Uptime API's heartbeat fields, camelCased. */
export interface HeartbeatProps
  extends Omit<Incidents.CreateHeartbeatRequest, "teamId" | "name">, TeamProp {
  /** Heartbeat name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link Heartbeat}: the heartbeat as the API returns it, including its secret ping `url`. */
export interface HeartbeatAttributes extends Omit<Incidents.Heartbeat, "relationships"> {}

/** Props for {@link Heartbeat.lookup}: find a heartbeat this stack doesn't manage. */
export type HeartbeatLookup =
  | {
      /** The heartbeat's id. */
      id: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The heartbeat's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type Heartbeat = Resource<
  "BetterStack.Incidents.Heartbeat",
  HeartbeatProps,
  HeartbeatAttributes,
  never,
  Providers,
  HeartbeatLookup
>;

/**
 * A Better Stack Uptime heartbeat: watches a cron job or background service.
 * The job requests the heartbeat's `url` on a schedule (every `period`
 * seconds), and Better Stack alerts when a request doesn't arrive within
 * `grace` seconds after that.
 *
 * Every prop updates in place; only `teamId` replaces the heartbeat. `name`
 * defaults to a generated unique name. Removing a nullable prop from the
 * config (`heartbeatGroupId`, `escalationPolicyId`, `sortIndex`, `teamWait`,
 * the maintenance window, `serverTimezone`) clears it with `null`;
 * `maintenanceDays` and `metadata` keep their last value when removed.
 * Known API gap: the live API ignores `heartbeatGroupId: null`, so removing
 * `heartbeatGroupId` does not take the heartbeat out of its group (move it to
 * another group instead, or delete the group). The
 * ping `url` is a secret and comes back `Redacted` in the attributes.
 *
 * `metadata` here and a separate {@link Metadata} resource on the same
 * heartbeat write the same keys: manage a key in one place only.
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-existing-hearbeats/
 *
 * ### Creating a heartbeat
 * **Example:** A nightly backup that must report once a day
 * ```typescript
 * const backup = yield* BetterStack.Incidents.Heartbeat("backup", {
 *   name: "Nightly database backup",
 *   period: 86400,
 *   grace: 7200,
 *   email: true,
 *   push: true,
 * });
 * // Give the job `backup.url` (Redacted) to request when it finishes.
 * ```
 *
 * ### Grouping and escalation
 * **Example:** A queue worker in a {@link HeartbeatGroup}, paged through an {@link EscalationPolicy}
 * ```typescript
 * const workers = yield* BetterStack.Incidents.HeartbeatGroup("workers", { name: "Workers" });
 * const policy = yield* BetterStack.Incidents.EscalationPolicy("workers-on-call", {
 *   name: "Workers on-call",
 *   steps: [
 *     { type: "escalation", waitBefore: 0, stepMembers: [{ type: "current_on_call" }] },
 *   ],
 * });
 * yield* BetterStack.Incidents.Heartbeat("queue-worker", {
 *   name: "Queue worker",
 *   period: 300,
 *   grace: 300,
 *   heartbeatGroupId: workers.id,
 *   escalationPolicyId: policy.id,
 *   maintenanceDays: ["sat", "sun"],
 *   maintenanceFrom: "00:00:00",
 *   maintenanceTo: "06:00:00",
 *   maintenanceTimezone: "London",
 * });
 * ```
 *
 * ### Looking up an existing heartbeat
 * **Example:** Reference a heartbeat by id
 * ```typescript
 * const existing = BetterStack.Incidents.Heartbeat.lookup({ id: "123456" });
 * ```
 *
 * **Example:** Reference a heartbeat by name (fails with `AmbiguousLookup` when several share it)
 * ```typescript
 * const nightly = BetterStack.Incidents.Heartbeat.lookup({ name: "nightly-backup" });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const Heartbeat = Resource<Heartbeat>("BetterStack.Incidents.Heartbeat");

export const HeartbeatProvider = () =>
  crud(Heartbeat, {
    ops: {
      create: Incidents.createHeartbeat,
      read: Incidents.getHeartbeat,
      update: Incidents.updateHeartbeat,
      delete: Incidents.deleteHeartbeat,
      list: Incidents.listHeartbeat,
    },
    key: (heartbeat) => ({ id: heartbeat.id }),
    toAttributes: ({ relationships: _, ...heartbeat }) => heartbeat,
    physicalName: { prop: "name" },
    // Adopt a heartbeat with the same explicit name.
    adoptBy: {
      match: (props) =>
        props.name === undefined ? undefined : (heartbeat) => heartbeat.name === props.name,
    },
    lookup: { match: (lookup, heartbeat) => "name" in lookup && heartbeat.name === lookup.name },
    nullOnRemove: [
      "escalationPolicyId",
      "heartbeatGroupId",
      "maintenanceFrom",
      "maintenanceTimezone",
      "maintenanceTo",
      "serverTimezone",
      "sortIndex",
      "teamWait",
    ],
    stables: ["id", "teamId", "createdAt", "url"],
  });
