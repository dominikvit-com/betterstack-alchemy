/**
 * A bounded waiter for asynchronous Better Stack resources (Cloud servers,
 * databases, clusters): poll a read until a success predicate holds, fail
 * fast on a failure predicate, and give up with a typed {@link WaitTimeout}
 * after the resource's time budget. Never waits unbounded (Speed doctrine).
 */
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

/** A resource did not reach the state it was waited for within its budget. */
export class WaitTimeout extends Data.TaggedError("WaitTimeout")<{
  readonly message: string;
  /** Resource type id, such as `BetterStack.Cloud.Server`. */
  readonly resourceType: string;
  /** What was waited for: `create`, `update`, `delete`, or an action name. */
  readonly phase: string;
  /** The last observed state, `undefined` when it was gone. */
  readonly last: unknown;
}> {}

/** A resource reached a state the wait policy says it never recovers from (e.g. `destroyed`). */
export class WaitFailed extends Data.TaggedError("WaitFailed")<{
  readonly message: string;
  readonly resourceType: string;
  readonly phase: string;
  readonly last: unknown;
}> {}

/** One wait: the predicates over the polled state, and the time budget. */
export interface WaitPolicy<A> {
  /** Done once this holds for the polled state (`undefined` = the object is gone). */
  readonly until: (state: A | undefined) => boolean;
  /** Stop with {@link WaitFailed} as soon as this holds. */
  readonly failWhen?: (state: A) => boolean;
  /** Total time budget. Defaults to 10 minutes. */
  readonly timeout?: Duration.Input;
  /** Delay between polls. Defaults to 5 seconds. */
  readonly interval?: Duration.Input;
}

/**
 * Poll `read` until `policy.until` holds. Returns the last polled state.
 * `read` returns `undefined` for an object that is gone.
 *
 * The budget is wall-clock time from the `Clock` (not a number of polls):
 * a slow read (a loaded process, a slow API) uses up the budget, it never
 * stretches it. The last sleep is cut to the time left, the state is read
 * once more at the deadline, and a wait never gives up before its second
 * read. Under
 * `TestClock`, `TestClock.adjust` drives the wait.
 */
export const waitFor = <A, E, R>(
  read: Effect.Effect<A | undefined, E, R>,
  policy: WaitPolicy<A>,
  context: { readonly resourceType: string; readonly phase: string },
): Effect.Effect<A | undefined, E | WaitTimeout | WaitFailed, R> =>
  Effect.gen(function* () {
    const timeout = Duration.fromInputUnsafe(policy.timeout ?? "10 minutes");
    const interval = Math.max(
      1,
      Duration.toMillis(Duration.fromInputUnsafe(policy.interval ?? "5 seconds")),
    );
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(timeout);
    // At least two reads before giving up: one slow read under load (a busy process,
    // a slow API) must not use up a budget the object would have met on the next poll.
    for (let reads = 1; ; reads++) {
      const last = yield* read;
      if (policy.until(last)) return last;
      if (last !== undefined && policy.failWhen?.(last)) {
        return yield* new WaitFailed({
          message: `${context.resourceType}: ${context.phase} reached a failed state`,
          ...context,
          last,
        });
      }
      const left = deadline - (yield* Clock.currentTimeMillis);
      if (left <= 0 && reads >= 2) {
        return yield* new WaitTimeout({
          message: `${context.resourceType}: ${context.phase} did not finish within ${Duration.format(timeout)}`,
          ...context,
          last,
        });
      }
      yield* Effect.sleep(Duration.millis(Math.max(0, Math.min(interval, left))));
    }
  });
