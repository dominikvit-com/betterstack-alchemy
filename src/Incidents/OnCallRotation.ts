import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { pick, same } from "../internal/fields.ts";
import { resolveScope, type TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Incidents from "../sdk/services/incidents.ts";

/** Props of {@link OnCallRotation}. */
export interface OnCallRotationProps
  extends Omit<Incidents.CreateOnCallRotationRequest, "id" | "teamId">, TeamProp {
  /**
   * The on-call schedule the rotation belongs to (its `id`), or `default` for
   * the team's default schedule. A schedule has one rotation; changing it
   * replaces the rotation.
   */
  scheduleId: string;
}

/** Attributes of {@link OnCallRotation}: the rotation as the API returns it, plus its schedule. */
export interface OnCallRotationAttributes extends Omit<Incidents.OnCallRotation, "id"> {
  /** The on-call schedule the rotation belongs to (the rotation's own id is the schedule's). */
  scheduleId: string;
  /** Write-only: when the last change applied from (`applyFrom` as sent). */
  applyFrom?: string | undefined;
  /** Write-only: the time zone of `applyFrom` (as sent). */
  applyFromTimezone?: string | undefined;
}

/** Props for {@link OnCallRotation.lookup}: a rotation is found through its schedule. */
export interface OnCallRotationLookup {
  /** The on-call schedule's id, or `default`. */
  scheduleId: string;
  /** Team that owns the schedule, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type OnCallRotation = Resource<
  "BetterStack.Incidents.OnCallRotation",
  OnCallRotationProps,
  OnCallRotationAttributes,
  never,
  Providers,
  OnCallRotationLookup
>;

/**
 * A Better Stack on-call rotation: puts the `users` of an
 * {@link OnCallSchedule} on call in turns, with shifts of `rotationLength`
 * `rotationInterval`s (hours, days or weeks) starting at
 * `startRotationsAt`, optionally only inside weekly `workingHours`.
 *
 * A schedule has exactly one rotation, living at the schedule's address, so
 * the rotation is identified by `scheduleId`. Create and update are the same
 * replacing request: any change re-sends the whole rotation and replaces the
 * schedule's future shifts (from `applyFrom` when given, otherwise from
 * `startRotationsAt` or now); overrides stay. Changing `scheduleId` or
 * `teamId` replaces the rotation (the old schedule's rotation is removed).
 * Deleting it clears the shifts from today on; past shifts and overrides
 * stay. `applyFrom` and `applyFromTimezone` are never returned by the API:
 * they are compared against the previous deploy's props. `endRotationsAt`,
 * `timezone` and `workingHours` keep their last value when removed from the
 * config (the API keeps them).
 *
 * `users` are e-mail addresses of responders in the schedule's team; putting
 * someone in a rotation makes them reachable by every escalation policy that
 * pages the schedule.
 *
 * @see https://betterstack.com/docs/uptime/api/create-on-call-calendar-rotation/
 *
 * ### A weekly rotation
 * **Example:** Two people, a week each, handing over on Monday morning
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
 * ```
 *
 * ### Business hours only
 * **Example:** Daily shifts that page only on weekdays from 9 to 17
 * ```typescript
 * yield* BetterStack.Incidents.OnCallRotation("support-rotation", {
 *   scheduleId: schedule.id,
 *   users: ["carol@example.com", "dave@example.com"],
 *   rotationLength: 1,
 *   rotationInterval: "day",
 *   startRotationsAt: "2030-01-07T09:00:00Z",
 *   timezone: "Europe/Prague",
 *   workingHours: [
 *     { day: "monday", startTime: "09:00", endTime: "17:00" },
 *     { day: "tuesday", startTime: "09:00", endTime: "17:00" },
 *     { day: "wednesday", startTime: "09:00", endTime: "17:00" },
 *     { day: "thursday", startTime: "09:00", endTime: "17:00" },
 *     { day: "friday", startTime: "09:00", endTime: "17:00" },
 *   ],
 * });
 * ```
 *
 * @resource
 * @product Incidents
 */
export const OnCallRotation = Resource<OnCallRotation>("BetterStack.Incidents.OnCallRotation");

/** Members the API never returns: compared against the previous props. */
const WRITE_ONLY = ["applyFrom", "applyFromTimezone"] as const;

/** Members of the replacing POST (everything but the address). */
const BODY = [
  "users",
  "rotationLength",
  "rotationInterval",
  "startRotationsAt",
  "endRotationsAt",
  "timezone",
  "applyFrom",
  "applyFromTimezone",
  "workingHours",
] as const;

/** Timestamps compare as instants: the API may answer another notation of the same time. */
const TIMESTAMPS = new Set<string>(["startRotationsAt", "endRotationsAt"]);

const sameValue = (key: string, want: unknown, have: unknown): boolean => {
  if (TIMESTAMPS.has(key) && typeof want === "string" && typeof have === "string") {
    const a = Date.parse(want);
    const b = Date.parse(have);
    if (!Number.isNaN(a) && !Number.isNaN(b)) return a === b;
  }
  return same(want, have);
};

/** Response → attributes: the rotation's id is its schedule's id. */
const toAttributes = (
  rotation: Incidents.OnCallRotation,
  scheduleId: string,
  props: Partial<OnCallRotationProps> | undefined,
): OnCallRotationAttributes => {
  const { id: _, ...rest } = rotation;
  return {
    ...rest,
    scheduleId,
    ...pick(props as Record<string, unknown> | undefined, WRITE_ONLY),
  };
};

/** Does the live rotation already hold what `props` asks for? */
const converged = (
  live: Incidents.OnCallRotation,
  props: OnCallRotationProps,
  previous: OnCallRotationProps | undefined,
): boolean =>
  BODY.every((key) => {
    // Casts: the props/live interfaces have no index signature; `BODY` names their members.
    const want = (props as unknown as Record<string, unknown>)[key];
    // Left out: the API keeps its current value (`keptOnRemoval`).
    if (want === undefined) return true;
    const have = (WRITE_ONLY as ReadonlyArray<string>).includes(key)
      ? (previous as unknown as Record<string, unknown> | undefined)?.[key]
      : (live as Record<string, unknown>)[key];
    return sameValue(key, want, have);
  });

/**
 * The documented 409 on the rotation's POST and DELETE: "Another change to this on-call
 * schedule is in progress. Try again in a moment." Retried a few times, for about 15 seconds.
 */
const whileScheduleBusy = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.retry(effect, {
    while: (error) => error._tag === "Conflict",
    schedule: Schedule.exponential("500 millis"),
    times: 5,
  });

export const OnCallRotationProvider = () =>
  Provider.effect(
    OnCallRotation,
    Effect.sync(() => {
      const type = OnCallRotation.Type;

      /** The live rotation of a schedule, `undefined` when it has none (or the schedule is gone). */
      const observe = (scheduleId: string, teamId: string | undefined) =>
        Incidents.getOnCallRotation({ id: scheduleId, teamId }).pipe(
          Effect.catchTag("NotFound", () => Effect.succeed(undefined)),
        );

      return {
        stables: ["scheduleId", "teamId"],

        diff: Effect.fn(function* ({ news, olds, output }) {
          // The schedule identifies the rotation: a new one (unresolved while it is created in
          // this deploy) or another one replaces it.
          const scheduleId = (news as { readonly scheduleId?: unknown }).scheduleId;
          if (!isResolved(scheduleId) || scheduleId !== olds.scheduleId) {
            return { action: "replace" } as const;
          }
          if (!isResolved(news)) return undefined;
          // `teamId` defaults from the credentials: leaving it out is no change.
          if (news.teamId !== undefined && news.teamId !== (olds.teamId ?? output?.teamId)) {
            return { action: "replace" } as const;
          }
          return same(news, olds) ? ({ action: "noop" } as const) : ({ action: "update" } as const);
        }),

        read: Effect.fn(function* ({ olds, output, previous }) {
          const props = olds as OnCallRotationProps | undefined;
          const scheduleId = output?.scheduleId ?? props?.scheduleId;
          if (scheduleId === undefined) return undefined;
          const { teamId } = yield* resolveScope(
            false,
            type,
            props as Record<string, unknown> | undefined,
            output,
          );
          const live = yield* observe(scheduleId, teamId);
          if (live === undefined) return undefined;
          const attrs = toAttributes(live, scheduleId, props);
          if (output !== undefined) return attrs;
          // No state yet: the schedule already has a rotation. It is a
          // singleton under the schedule, so it is only taken over with
          // `--adopt`, unless it is the generation being replaced.
          if (previous !== undefined && previous.scheduleId === scheduleId) return undefined;
          return Unowned(attrs);
        }),

        reconcile: Effect.fn(function* ({ news, olds, output }) {
          const { teamId } = yield* resolveScope(
            false,
            type,
            // Cast: `resolveScope` reads props generically (no index signature on the props).
            news as unknown as Record<string, unknown>,
            output,
          );
          // Observe — `output` is only a cache; the schedule may have lost its rotation.
          const live = yield* observe(news.scheduleId, teamId);
          // Sync — the POST replaces the whole rotation, so skip it when nothing differs.
          // Ensure — create and update are the same replacing POST.
          const { scheduleId, teamId: _, ...body } = news;
          const attrs =
            live !== undefined && converged(live, news, olds)
              ? toAttributes(live, scheduleId, news)
              : toAttributes(
                  yield* whileScheduleBusy(
                    Incidents.createOnCallRotation({ ...body, id: scheduleId, teamId }),
                  ),
                  scheduleId,
                  news,
                );
          return attrs;
        }),

        delete: Effect.fn(function* ({ olds, output }) {
          const { teamId } = yield* resolveScope(
            false,
            type,
            // Cast: as in `reconcile`.
            olds as unknown as Record<string, unknown>,
            output,
          );
          yield* whileScheduleBusy(
            Incidents.deleteOnCallRotation({ id: output.scheduleId, teamId }),
          ).pipe(Effect.catchTag("NotFound", () => Effect.void));
        }),

        // Every schedule's rotation (schedules without one are skipped).
        list: () =>
          Effect.gen(function* () {
            const schedules = yield* Stream.runCollect(Incidents.listOnCallSchedule.items({}));
            const rotations: Array<OnCallRotationAttributes> = [];
            for (const schedule of schedules) {
              const live = yield* observe(schedule.id, undefined);
              if (live !== undefined) rotations.push(toAttributes(live, schedule.id, undefined));
            }
            return rotations;
          }),

        lookup: Effect.fn(function* ({ scheduleId, teamId }: OnCallRotationLookup) {
          const live = yield* observe(scheduleId, teamId);
          return live === undefined ? undefined : toAttributes(live, scheduleId, undefined);
        }),
      };
    }),
  );
