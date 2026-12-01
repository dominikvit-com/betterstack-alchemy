/**
 * Typed errors the shared providers fail with (besides the SDK's own and the
 * waits' `WaitTimeout` / `WaitFailed`). Exported from the package root.
 */
import * as Data from "effect/Data";

/**
 * A take-over resource (one the API never creates: an integration connected
 * in the Better Stack app, a source's cloud account) names an object that
 * does not exist, or no longer does.
 */
export class TakeOverTargetNotFound extends Data.TaggedError("TakeOverTargetNotFound")<{
  readonly message: string;
  /** Resource type id, such as `BetterStack.Incidents.JiraIntegration`. */
  readonly type: string;
  /** The members that name the object (`{ id }`). */
  readonly key: Record<string, unknown>;
}> {}

/**
 * A lookup by a key that isn't unique (a name) matched more than one object.
 * Look the object up by its id instead, or narrow the lookup.
 */
export class AmbiguousLookup extends Data.TaggedError("AmbiguousLookup")<{
  readonly message: string;
  /** Resource type id, such as `BetterStack.Telemetry.Source`. */
  readonly type: string;
  /** What the lookup was given. */
  readonly lookup: Record<string, unknown>;
  /** How many objects matched. */
  readonly matches: number;
}> {}
