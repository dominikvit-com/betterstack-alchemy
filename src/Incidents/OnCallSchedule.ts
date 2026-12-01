import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link OnCallSchedule}. */
export interface OnCallScheduleProps
  extends Omit<Incidents.CreateOnCallScheduleRequest, "teamId" | "name">, TeamProp {
  /** Schedule name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/**
 * Attributes of {@link OnCallSchedule}: the schedule as the API returns it.
 * `shifts` and `slackGroups` are a snapshot from the last deploy or read.
 */
export interface OnCallScheduleAttributes extends Omit<Incidents.OnCallSchedule, "relationships"> {}

/** Props for {@link OnCallSchedule.lookup}: find an on-call schedule this stack doesn't manage. */
export type OnCallScheduleLookup =
  | {
      /** The schedule's id, or `default` for the team's default schedule. */
      id: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The schedule's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type OnCallSchedule = Resource<
  "BetterStack.Incidents.OnCallSchedule",
  OnCallScheduleProps,
  OnCallScheduleAttributes,
  never,
  Providers,
  OnCallScheduleLookup
>;

/**
 * A Better Stack on-call schedule: says who on the team is on call and when.
 * Who is on call comes from the schedule's {@link OnCallRotation} (people in
 * turns, with shifts of a set length) plus overrides. Escalation policies page
 * it with a `current_on_call` step member whose `id` is the schedule's id.
 *
 * Every prop updates in place; `teamId` replaces the schedule. `name`
 * defaults to a generated unique name. Removing `slackGroupHandle` stops
 * tagging who is on call in Slack. Deleting a schedule also deletes its
 * rotation and events. The team's default schedule is not created by this
 * resource (look it up by its numeric id: the live API answers `500` for
 * `lookup({ id: "default" })`).
 *
 * The free plan includes one on-call schedule per team: creating another
 * fails with a typed `Forbidden` ("Your plan includes one on-call schedule per
 * team. Upgrade your plan to add more.").
 *
 * @see https://betterstack.com/docs/uptime/api/list-all-existing-on-call-calendars/
 *
 * ### Creating a schedule with a rotation
 * **Example:** A weekly rotation the on-call escalation policy pages
 * ```typescript
 * const schedule = yield* BetterStack.Incidents.OnCallSchedule("primary", {
 *   name: "Primary on-call",
 * });
 * yield* BetterStack.Incidents.OnCallRotation("primary-rotation", {
 *   scheduleId: schedule.id,
 *   users: ["alice@example.com", "bob@example.com"],
 *   rotationLength: 1,
 *   rotationInterval: "week",
 *   startRotationsAt: "2030-01-07T09:00:00Z",
 * });
 * yield* BetterStack.Incidents.EscalationPolicy("primary-policy", {
 *   name: "Primary on-call",
 *   steps: [
 *     { type: "escalation", waitBefore: 0, stepMembers: [{ type: "current_on_call", id: schedule.id }] },
 *   ],
 * });
 * ```
 *
 * ### Looking up a schedule by name
 * **Example:** Fails with `AmbiguousLookup` when several schedules share the name
 * ```typescript
 * const primary = BetterStack.Incidents.OnCallSchedule.lookup({ name: "Primary on-call" });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const OnCallSchedule = Resource<OnCallSchedule>("BetterStack.Incidents.OnCallSchedule");

export const OnCallScheduleProvider = () =>
  crud(OnCallSchedule, {
    ops: {
      create: Incidents.createOnCallSchedule,
      read: Incidents.getOnCallSchedule,
      update: Incidents.updateOnCallSchedule,
      delete: Incidents.deleteOnCallSchedule,
      list: Incidents.listOnCallSchedule,
    },
    key: (schedule) => ({ id: schedule.id }),
    toAttributes: ({ relationships: _, ...schedule }) => schedule,
    physicalName: { prop: "name" },
    nullOnRemove: ["slackGroupHandle"],
    // Adopt a schedule with the same explicit name.
    adoptBy: {
      match: (props) =>
        props.name === undefined ? undefined : (schedule) => schedule.name === props.name,
    },
    lookup: { match: (lookup, schedule) => "name" in lookup && schedule.name === lookup.name },
    stables: ["id", "teamId", "defaultSchedule"],
  });
