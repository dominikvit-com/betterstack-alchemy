import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { afterAction } from "../internal/actionWait.ts";
import { budgetsFor, type WaitBudget } from "../internal/budget.ts";
import { AmbiguousLookup } from "../internal/errors.ts";
import { same } from "../internal/fields.ts";
import {
  belongsTo,
  generationOf,
  isAlchemyOwned,
  markerOf,
  ownerOf,
  withOwner,
  withoutOwner,
} from "../internal/ownership.ts";
import { resolveScope, type Scope, type ZoneAttribute, type ZoneProp } from "../internal/scope.ts";
import { waitFor, WaitFailed } from "../internal/wait.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

const TYPE = "BetterStack.Cloud.Volume";

/** Props of {@link Volume}. */
export interface VolumeProps
  // A volume is always in its server's team: `teamId` is read from the server.
  extends
    Omit<Cloud.CreateVolumeRequest, "teamId" | "availabilityZone" | "name" | "serverId">,
    ZoneProp {
  /**
   * The volume's name, unique among the organization's volumes. Defaults to
   * a unique name generated from the stack, stage and logical id. Changes
   * in place.
   */
  name?: string;
  /**
   * The server the volume is attached to. Required when the volume is
   * created (the Cloud API creates volumes attached). Afterwards a new value
   * moves the volume (detach, then attach; its data moves when the server
   * is on another host), `null` detaches it, and leaving it out leaves the
   * attachment to whatever else manages it (e.g. `Cloud.MountVolume`).
   */
  serverId?: string | null;
}

/** Attributes of {@link Volume}: the volume as the API returns it. */
export interface VolumeAttributes extends Omit<Cloud.Volume, "id">, ZoneAttribute {
  /** The volume's ID. */
  id: string;
}

/** Props for {@link Volume.lookup}: a volume this stack doesn't manage. */
export type VolumeLookup =
  | {
      /** The volume's ID. */
      id: string;
      /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    }
  | {
      /** The volume's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    };

export type Volume = Resource<
  "BetterStack.Cloud.Volume",
  VolumeProps,
  VolumeAttributes,
  never,
  Providers,
  VolumeLookup
>;

/**
 * An NVMe block volume, attached to one server at a time, from 1 to 3072
 * GiB, billed per allocated GiB whether attached or not.
 *
 * The volume is created attached to `serverId` and the deploy waits until it
 * is. `sizeGb` grows in place (`resize_volume`, then a wait); a volume never
 * shrinks, so a smaller `sizeGb` fails with `VolumeShrinkRefused` before
 * anything changes. `serverId` moves or (`null`) detaches it in place.
 * `format`, `autoMount`, `volumeType` and `availabilityZone` replace the
 * volume; `name` and `metadata` change in place. Deleting detaches it
 * first and waits until it is gone. A volume belongs to its server's team.
 *
 * With `format` and `autoMount: true` the server mounts the volume under
 * `/mnt` (see `mountPath`); `devicePath` is the stable device for
 * `/etc/fstab`.
 *
 * **Ownership.** Every object the stack creates carries an `alchemy` entry in its
 * `metadata` (`<stack>/<stage>/<resource id>#<instance>`), added on every write and left
 * out of the attributes and of diffs; your own keys are untouched (it takes one of the
 * 10 slots). A deploy that lost track of an object it created (a create that failed
 * or timed out after the API accepted it) finds it by that marker and converges it
 * instead of creating another; `list` (and so `alchemy nuke`) returns only
 * Alchemy-created objects; an object with the same name but no marker of this
 * resource is taken over only with `--adopt`.
 *
 * **`PaymentRequired` on the first create.** The first billable create of an
 * account can be refused with a typed `PaymentRequired` (HTTP 402
 * `payment_required`) whose message carries a payment link. Paying through
 * that link creates the object FROM THE REFUSED REQUEST, later and outside
 * the deploy (observed live 2026-12-01 for a server). Deploy again after paying: the deploy finds
 * the object by its ownership marker and converges it instead of creating a
 * second one.
 *
 * **Verified live** (2026-12-01): create attached (1 GiB, ext4), grow to 2
 * GiB, detach (`serverId: null`), re-attach, mounted by `Cloud.MountVolume`
 * at a custom path, delete. NOT live-verified: moving between servers,
 * replacement, `autoMount: false`, xfs.
 *
 * @see https://betterstack.com/docs/cloud/volumes/volumes/
 *
 * ### Creating a volume
 * **Example:** A formatted volume mounted on a server
 * ```typescript
 * const volume = yield* BetterStack.Cloud.Volume("data", {
 *   serverId: server.id,
 *   sizeGb: 10,
 *   format: "ext4",
 *   autoMount: true,
 * });
 * ```
 *
 * ### Growing and moving
 * **Example:** Grow to 20 GiB and move to another server
 * ```typescript
 * yield* BetterStack.Cloud.Volume("data", {
 *   serverId: other.id,
 *   sizeGb: 20,
 *   format: "ext4",
 *   autoMount: true,
 * });
 * ```
 *
 * **Example:** Detach
 * ```typescript
 * yield* BetterStack.Cloud.Volume("data", { serverId: null, sizeGb: 20, format: "ext4", autoMount: true });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const Volume = Resource<Volume>("BetterStack.Cloud.Volume");

/** A smaller `sizeGb` than the volume has: volumes never shrink. */
export class VolumeShrinkRefused extends Data.TaggedError("VolumeShrinkRefused")<{
  readonly message: string;
  readonly volumeId: string;
  readonly sizeGb: number;
  readonly requested: number;
}> {}

/** A volume is created without `serverId`: the Cloud API creates volumes attached to a server. */
export class VolumeServerRequired extends Data.TaggedError("VolumeServerRequired")<{
  readonly message: string;
}> {}

const GONE = new Set(["destroyed"]);
/**
 * Never coming back: `destroyed`, and `failed` (a create the platform couldn't provision).
 * The API refuses to delete a `failed` volume with `409 volume_destroyed` ("Volume has been
 * destroyed.", observed live 2026-12-01), and it keeps listing it: it is not re-found by its
 * marker, listed, looked up or adopted.
 */
const DEAD = new Set(["destroyed", "failed"]);
const isDead = (v: Cloud.Volume) => v.status !== undefined && DEAD.has(v.status);
/** Checked after success (catalog waits): a settled volume that is not in the requested state failed. */
const SETTLE_FAILED = new Set(["attached", "available", "failed", "deleting", "destroyed"]);
const BROKEN = new Set(["failed", "deleting", "destroyed"]);
/** A change in progress (catalog status list). */
const IN_PROGRESS = new Set(["creating", "attaching", "detaching", "moving", "resizing"]);
const inProgress = (v: Cloud.Volume) => v.status !== undefined && IN_PROGRESS.has(v.status);

const DEFAULTS = {
  create: { timeout: "10 minutes", interval: "3 seconds" },
  attach: { timeout: "20 minutes", interval: "3 seconds" },
  detach: { timeout: "10 minutes", interval: "3 seconds" },
  resize: { timeout: "15 minutes", interval: "3 seconds" },
  delete: { timeout: "10 minutes", interval: "3 seconds" },
} satisfies Record<string, WaitBudget>;

const toAttrs = (volume: Cloud.Volume, scope: Scope): VolumeAttributes => ({
  ...volume,
  metadata: withoutOwner(volume.metadata),
  id: String(volume.id),
  availabilityZone: scope.availabilityZone!,
});

export const VolumeProvider = () =>
  Provider.effect(
    Volume,
    Effect.gen(function* () {
      const budget = yield* budgetsFor(TYPE);

      /** A live volume carrying `marker` (exactly, or any generation of it), except `previous`. */
      const findByMarker = (
        marker: string,
        exact: boolean,
        scope: Scope,
        previous?: VolumeAttributes,
      ) =>
        Cloud.listVolume.items({ availabilityZone: scope.availabilityZone }).pipe(
          Stream.filter((v) => {
            if (isDead(v)) return false;
            if (previous !== undefined && String(v.id) === previous.id) return false;
            const found = markerOf(v.metadata);
            return exact ? found === marker : belongsTo(found, marker);
          }),
          Stream.runHead,
          Effect.map((head) => (head._tag === "Some" ? head.value : undefined)),
        );

      const observe = (id: string, scope: Scope) =>
        Cloud.getVolume({ id, availabilityZone: scope.availabilityZone }).pipe(
          Effect.map((volume) =>
            volume.status !== undefined && GONE.has(volume.status) ? undefined : volume,
          ),
          Effect.catchTag("NotFound", () => Effect.succeed(undefined)),
        );

      /** Wait for a state; `WaitFailed` carries the API's `failureReason`. */
      const settle = (
        id: string,
        scope: Scope,
        phase: string,
        until: (volume: Cloud.Volume) => boolean,
        failWhen: (volume: Cloud.Volume) => boolean,
        window: WaitBudget,
      ) =>
        waitFor(
          observe(id, scope),
          { until: (v) => v !== undefined && until(v), failWhen, ...window },
          { resourceType: TYPE, phase },
        ).pipe(
          Effect.mapError((error) =>
            error._tag === "WaitFailed"
              ? new WaitFailed({
                  ...error,
                  message: `${error.message}: status ${(error.last as Cloud.Volume).status}${
                    (error.last as Cloud.Volume).failureReason
                      ? `, ${(error.last as Cloud.Volume).failureReason}`
                      : ""
                  }`,
                })
              : error,
          ),
          Effect.map((volume) => volume!),
        );

      const attached = (
        id: string,
        scope: Scope,
        serverId: string,
        phase: string,
        window: WaitBudget,
      ) =>
        settle(
          id,
          scope,
          phase,
          (v) => v.status === "attached" && v.serverId === serverId,
          // Right after the call the volume may still answer its old state (finding Y7).
          afterAction((v) => v.status !== undefined && SETTLE_FAILED.has(v.status), inProgress),
          window,
        );

      const detach = (id: string, scope: Scope) =>
        Effect.gen(function* () {
          yield* Cloud.detachVolume({ id, availabilityZone: scope.availabilityZone });
          return yield* settle(
            id,
            scope,
            "detach",
            (v) => v.status === "available" && (v.serverId ?? null) === null,
            (v) => v.status !== undefined && BROKEN.has(v.status),
            budget("detach", DEFAULTS.detach),
          );
        });

      /** Detach (when attached), delete, and wait until the volume is gone. */
      const discard = Effect.fn(function* (id: string, scope: Scope) {
        const live = yield* observe(id, scope);
        // A `failed` volume is already destroyed for the API (it refuses the delete).
        if (live === undefined || isDead(live)) return;
        // The API refuses to delete an attached volume.
        if ((live.serverId ?? null) !== null) {
          yield* detach(id, scope).pipe(Effect.catchTag("WaitFailed", () => Effect.void));
        }
        yield* Cloud.deleteVolume({ id, availabilityZone: scope.availabilityZone }).pipe(
          Effect.catchTag("NotFound", () => Effect.void),
        );
        const window = budget("delete", DEFAULTS.delete);
        yield* waitFor(
          observe(id, scope),
          { until: (v) => v === undefined, ...window },
          { resourceType: TYPE, phase: "delete" },
        );
      });

      const nameOf = (id: string, props: VolumeProps | undefined, output?: VolumeAttributes) =>
        props?.name !== undefined
          ? Effect.succeed(props.name)
          : output?.name
            ? Effect.succeed(output.name)
            : createPhysicalName({ id, maxLength: 64, lowercase: true });

      return {
        stables: ["id", "availabilityZone", "teamId", "createdAt", "format", "volumeType"],

        diff: Effect.fn(function* ({ news, olds, output }) {
          if (!isResolved(news)) return undefined;
          const next = news as VolumeProps;
          const prev = (olds ?? {}) as VolumeProps;
          if (
            next.availabilityZone !== undefined &&
            next.availabilityZone !== (prev.availabilityZone ?? output?.availabilityZone)
          ) {
            return { action: "replace" } as const;
          }
          // Names are unique in the organisation: a replacement keeping an explicit name
          // deletes the old volume first (finding Y6).
          const deleteFirst = next.name !== undefined && next.name === (prev.name ?? output?.name);
          for (const key of ["format", "autoMount", "volumeType"] as const) {
            // A member the last deploy left out (the API filled its default) compares against
            // the live value, so writing that same value explicitly is not a replacement.
            const before = key in prev && prev[key] !== undefined ? prev[key] : output?.[key];
            if (next[key] !== undefined && !same(next[key], before)) {
              return { action: "replace", deleteFirst } as const;
            }
            if (next[key] === undefined && prev[key] !== undefined) {
              return { action: "replace", deleteFirst } as const;
            }
          }
          return same(next, prev) ? ({ action: "noop" } as const) : ({ action: "update" } as const);
        }),

        read: Effect.fn(function* ({ fqn, olds, output, previous }) {
          const props = olds as VolumeProps | undefined;
          const scope = yield* resolveScope(true, TYPE, props as never, output);
          if (output !== undefined) {
            const live = yield* observe(output.id, scope);
            return live === undefined ? undefined : toAttrs(live, scope);
          }
          if (props === undefined) return undefined;
          // No state: a volume this logical id created (its marker) is ours.
          const mine = yield* findByMarker(yield* ownerOf(fqn), false, scope, previous);
          if (mine !== undefined) return toAttrs(mine, scope);
          // Names are unique: an explicit one names the volume to adopt (`--adopt`).
          if (props?.name === undefined) return undefined;
          const found = yield* Cloud.listVolume
            .items({ availabilityZone: scope.availabilityZone })
            .pipe(
              Stream.filter((v) => v.name === props.name && !isDead(v)),
              Stream.runHead,
            );
          if (found._tag === "None") return undefined;
          // The generation being replaced (a replacement keeping the name): not a volume to adopt.
          if (previous !== undefined && String(found.value.id) === previous.id) return undefined;
          return Unowned(toAttrs(found.value, scope));
        }),

        reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, output }) {
          const props = news as VolumeProps;
          const scope = yield* resolveScope(true, TYPE, props as never, output);
          const name = yield* nameOf(id, props, output);
          const az = scope.availabilityZone;
          // This generation's ownership marker, merged into `metadata` on every write.
          const marker = generationOf(yield* ownerOf(fqn), instanceId);
          let live =
            output !== undefined
              ? yield* observe(output.id, scope)
              : // A create of this generation whose state was never saved: take it back.
                yield* findByMarker(marker, true, scope);
          if (live !== undefined && output === undefined && props.serverId != null) {
            live = yield* attached(
              String(live.id),
              scope,
              props.serverId,
              "create",
              budget("create", DEFAULTS.create),
            );
          }

          if (live === undefined) {
            if (props.serverId === undefined || props.serverId === null) {
              return yield* new VolumeServerRequired({
                message: `${TYPE} '${id}': set serverId: the Cloud API creates a volume attached to a server`,
              });
            }
            // A global API token must name the team, and only the server's is accepted.
            const server = yield* Cloud.getServer({
              id: props.serverId,
              availabilityZone: az,
            }).pipe(Effect.catchTag("NotFound", () => Effect.succeed(undefined)));
            const created = yield* Cloud.createVolume({
              teamId: server?.teamId ?? scope.teamId,
              availabilityZone: az,
              name,
              serverId: props.serverId,
              sizeGb: props.sizeGb,
              autoMount: props.autoMount,
              format: props.format,
              volumeType: props.volumeType,
              metadata: withOwner(props.metadata, marker) as Cloud.VolumeMetadataMap,
            });
            const volumeId = String(created.id);
            live = yield* attached(
              volumeId,
              scope,
              props.serverId,
              "create",
              budget("create", DEFAULTS.create),
            ).pipe(
              // A volume that failed to come up still bills: detach (if it got attached) and
              // delete it, then fail — or every later deploy re-finds it by its marker and
              // fails again (finding Y5).
              Effect.tapErrorTag("WaitFailed", () => discard(volumeId, scope).pipe(Effect.ignore)),
            );
            return toAttrs(live, scope);
          }

          const volumeId = String(live.id);
          const size = live.sizeGb ?? 0;
          if (props.sizeGb < size) {
            return yield* new VolumeShrinkRefused({
              message: `${TYPE} '${id}': volumes can't shrink (has ${size} GiB, asked for ${props.sizeGb})`,
              volumeId,
              sizeGb: size,
              requested: props.sizeGb,
            });
          }

          // Update — name and metadata, only what differs.
          const delta: { name?: string; metadata?: Cloud.VolumeMetadataMap } = {};
          if (name !== live.name) delta.name = name;
          // The marker with the user's metadata (an update replaces all of it); no metadata in
          // the config keeps what the volume has.
          const metadata = withOwner(props.metadata ?? live.metadata, marker);
          if (!same(metadata, live.metadata)) {
            delta.metadata = metadata as Cloud.VolumeMetadataMap;
          }
          if (Object.keys(delta).length > 0) {
            yield* Cloud.updateVolume({ id: volumeId, availabilityZone: az, ...delta });
            live = (yield* observe(volumeId, scope)) ?? live;
          }

          // Grow.
          if (props.sizeGb > size) {
            yield* Cloud.resizeVolume({ id: volumeId, availabilityZone: az, sizeGb: props.sizeGb });
            live = yield* settle(
              volumeId,
              scope,
              "sizeGb",
              (v) =>
                (v.status === "attached" || v.status === "available") && v.sizeGb === props.sizeGb,
              afterAction((v) => v.status !== undefined && SETTLE_FAILED.has(v.status), inProgress),
              budget("resize", DEFAULTS.resize),
            );
          }

          // Attachment: move or detach.
          const want = props.serverId;
          const have = live.serverId ?? null;
          if (want !== undefined && want !== have) {
            if (have !== null) live = yield* detach(volumeId, scope);
            if (want !== null) {
              yield* Cloud.attachVolume({ id: volumeId, availabilityZone: az, serverId: want });
              live = yield* attached(
                volumeId,
                scope,
                want,
                "serverId",
                budget("attach", DEFAULTS.attach),
              );
            }
          }
          return toAttrs(live, scope);
        }),

        delete: Effect.fn(function* ({ olds, output }) {
          const scope = yield* resolveScope(true, TYPE, olds as never, output);
          yield* discard(output.id, scope);
        }),

        list: () =>
          Effect.gen(function* () {
            const scope = yield* resolveScope(true, TYPE, undefined, undefined);
            const volumes = yield* Stream.runCollect(
              Cloud.listVolume.items({ availabilityZone: scope.availabilityZone }),
            );
            return (
              Array.from(volumes)
                .filter((v) => !isDead(v))
                // Only volumes some Alchemy stack created (this backs nuke).
                .filter((v) => isAlchemyOwned(v.metadata))
                .map((v) => toAttrs(v, scope))
            );
          }),

        lookup: Effect.fn(function* (lookup: VolumeLookup) {
          const scope = yield* resolveScope(true, TYPE, lookup as never, undefined);
          if ("id" in lookup) {
            const found = yield* observe(lookup.id, scope);
            return found === undefined ? undefined : toAttrs(found, scope);
          }
          // By name: the one listed volume (destroyed ones excluded) with that name.
          const matches = Array.from(
            yield* Cloud.listVolume
              .items({ availabilityZone: scope.availabilityZone, name: lookup.name })
              .pipe(
                Stream.filter((v) => !isDead(v) && v.name === lookup.name),
                Stream.take(2),
                Stream.runCollect,
              ),
          );
          if (matches.length > 1) {
            return yield* new AmbiguousLookup({
              message: `${TYPE}: more than one object matches ${JSON.stringify(lookup)}; look it up by its id`,
              type: TYPE,
              lookup,
              matches: matches.length,
            });
          }
          return matches[0] === undefined ? undefined : toAttrs(matches[0], scope);
        }),
      };
    }),
  );
