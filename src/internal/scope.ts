/**
 * Where a resource lives: its team (`teamId`, team-scoped Incidents,
 * Telemetry and Errors resources and every Cloud resource) and, for Cloud,
 * its availability zone. Both are create-only props that default from the
 * credentials; once created, the attributes remember them so the object is
 * always addressed where it was made, whatever the credentials say later.
 */
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { Credentials } from "../sdk/credentials.ts";

/** The scope members sent with a request. `undefined` lets the SDK use the credentials' team. */
export interface Scope {
  readonly teamId?: string | undefined;
  readonly availabilityZone?: string | undefined;
}

/** A Cloud resource has no availability zone: neither in its props nor in the credentials. */
export class MissingAvailabilityZone extends Data.TaggedError("MissingAvailabilityZone")<{
  readonly message: string;
  readonly resourceType: string;
}> {}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/**
 * The scope of a resource: the props' value, else the one recorded in its
 * attributes, else the credentials' default.
 */
export const resolveScope = (
  cloud: boolean,
  resourceType: string,
  props: Record<string, unknown> | undefined,
  attrs: object | undefined,
): Effect.Effect<Scope, never, Credentials> =>
  Effect.gen(function* () {
    const recorded = attrs as Record<string, unknown> | undefined;
    const teamId = text(props?.teamId) ?? text(recorded?.teamId);
    if (!cloud) return { teamId };
    const config = yield* yield* Credentials;
    const availabilityZone =
      text(props?.availabilityZone) ?? text(recorded?.availabilityZone) ?? config.availabilityZone;
    if (availabilityZone === undefined) {
      return yield* Effect.die(
        new MissingAvailabilityZone({
          message: `${resourceType}: set availabilityZone on the resource, or BETTERSTACK_AVAILABILITY_ZONE / the profile's availability zone`,
          resourceType,
        }),
      );
    }
    return { teamId: teamId ?? config.teamId, availabilityZone };
  });

/** Create-only team prop shared by team-scoped resources. */
export interface TeamProp {
  /**
   * Team that owns the resource, such as `t123`. Defaults to the credentials'
   * team (`BETTERSTACK_TEAM_ID`, or the profile's team). Changing it replaces
   * the resource.
   */
  teamId?: string;
}

/** Create-only zone prop shared by Cloud resources. */
export interface ZoneProp {
  /**
   * Availability zone the resource lives in, such as `us-west-2a`. Defaults to
   * the credentials' zone (`BETTERSTACK_AVAILABILITY_ZONE`, or the profile's).
   * Changing it replaces the resource.
   *
   * A child of a resource in another zone (a firewall rule, a node pool, a
   * snapshot of an instance outside the credentials' zone) must repeat the
   * parent's `availabilityZone`: it receives only the parent's id, so its zone
   * cannot be derived.
   */
  availabilityZone?: string;
}

/** Attribute every Cloud resource records. */
export interface ZoneAttribute {
  /** Availability zone the resource lives in, such as `us-west-2a`. */
  availabilityZone: string;
}
