import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AmbiguousLookup } from "../internal/errors.ts";
import { same } from "../internal/fields.ts";
import { orUndefined } from "../internal/gone.ts";
import type { Providers } from "../Providers.ts";
import * as Errors from "../sdk/services/errors.ts";

/** Props of {@link Release}. Every change replaces the release (the API has no update). */
export interface ReleaseProps extends Pick<Errors.CreateReleaseRequest, "version" | "teamId"> {
  /** The {@link Application} to register the release on: its `id`. */
  applicationId: string;
  /**
   * Environments this release was deployed to, such as `["production"]`.
   * Added to any environments the release already has. Never returned by the
   * API on its own: the attributes keep what was sent.
   */
  environment?: Errors.CreateReleaseRequestEnvironmentList;
}

/** Attributes of {@link Release}: the release as the API returns it, plus what was sent. */
export interface ReleaseAttributes extends Omit<Errors.Release, "applicationId"> {
  /**
   * The application the props named (for a release found by `list`/`lookup`,
   * the one the API answers). A connected application's release lives on the
   * application it is connected to, whose id the API answers instead.
   */
  applicationId: string;
  /** Environments sent on create (`environments` is what the API holds). */
  environment?: Errors.CreateReleaseRequestEnvironmentList | undefined;
  /** The team sent on create, if any. Never returned by the API. */
  teamId?: string | undefined;
}

/** Props for {@link Release.lookup}: find a release this stack doesn't manage. */
export type ReleaseLookup =
  | {
      /** The release's id. */
      id: string;
    }
  | {
      /** The {@link Application} the release is on: its `id`. */
      applicationId: string;
      /** The release's version, such as `v1.2.3`. More than one match fails with `AmbiguousLookup`. */
      version: string;
    };

export type Release = Resource<
  "BetterStack.Errors.Release",
  ReleaseProps,
  ReleaseAttributes,
  never,
  Providers,
  ReleaseLookup
>;

/** `create_release` answered without a release on the requested application. */
export class ReleaseNotRegistered extends Data.TaggedError("ReleaseNotRegistered")<{
  readonly message: string;
  readonly applicationId: string;
  readonly version: string;
}> {}

/**
 * A release of an error-tracking {@link Application}: registers a version
 * (and the environments it was deployed to) so it appears the moment it
 * deploys, before the first event that carries it, and errors can be
 * resolved "in the current release".
 *
 * The API has no update: changing `version`, `applicationId`, `environment`
 * or `teamId` replaces the release. When `version` and `applicationId` stay
 * the same (an `environment` or `teamId` change), the old release is deleted
 * first, because registering the same version again answers the same
 * release. A version the application already reports (detected from events)
 * is that existing release: it is adopted only with `--adopt`.
 *
 * Destroying the release deletes it; its errors are kept, and a version that
 * still receives events is detected again by Better Stack's next scan.
 *
 * @see https://betterstack.com/docs/errors/api/releases/create/
 *
 * ### Registering a release
 * **Example:** The version a deploy ships
 * ```typescript
 * const errors = yield* BetterStack.Errors.Application("api-errors", {
 *   platform: "bun_errors",
 * });
 * yield* BetterStack.Errors.Release("v1", {
 *   applicationId: errors.id,
 *   version: "v1.2.3",
 *   environment: ["production"],
 * });
 * ```
 *
 * The service reports the same version with `SENTRY_RELEASE` (or `release`
 * in `Sentry.init`), so its events land on this release.
 *
 * ### Looking up an existing release
 * **Example:** By id, or by its application and version (a version Better Stack detected from events)
 * ```typescript
 * const byId = BetterStack.Errors.Release.lookup({ id: "123456" });
 * const detected = BetterStack.Errors.Release.lookup({ applicationId: "4321", version: "v1.2.2" });
 * ```
 *
 * @resource
 * @product Errors
 */
export const Release = Resource<Release>("BetterStack.Errors.Release");

const toAttrs = (release: Errors.Release, props: ReleaseProps | undefined): ReleaseAttributes => {
  const { applicationId, ...rest } = release;
  return {
    ...rest,
    // The application named in the props; the API's own when there are none (list, lookup).
    applicationId:
      props?.applicationId ?? (applicationId === undefined ? "" : String(applicationId)),
    ...(props?.environment !== undefined ? { environment: props.environment } : {}),
    ...(props?.teamId !== undefined ? { teamId: props.teamId } : {}),
  };
};

/** The members whose change replaces a release (all of them). */
const MEMBERS = ["version", "applicationId", "environment", "teamId"] as const;

export const ReleaseProvider = () =>
  Provider.effect(
    Release,
    Effect.succeed({
      stables: ["id", "applicationId", "version", "createdAt", "firstSeenAt"],

      diff: Effect.fn(function* ({ news, olds }) {
        // Every member replaces, so one still unknown at plan time (an application created
        // or replaced in this deploy) is a replace: an update would keep the release on
        // the old application.
        if (!isResolved(news)) return { action: "replace" } as const;
        const changed = MEMBERS.some((key) => !same(news[key], olds?.[key]));
        if (!changed) return { action: "noop" } as const;
        // Same version on the same application: registering again answers the
        // same release, so the old generation must go first.
        const sameRelease =
          news.version === olds?.version && news.applicationId === olds?.applicationId;
        return { action: "replace", deleteFirst: sameRelease } as const;
      }),

      read: Effect.fn(function* ({ olds, output, previous }) {
        if (output !== undefined) {
          const found = yield* orUndefined(Errors.getRelease({ id: output.id }));
          return found === undefined ? undefined : toAttrs(found, olds);
        }
        if (olds === undefined) return undefined;
        // No state yet: a version the application already reports is that release.
        const head = yield* Errors.listRelease
          .items({ applicationId: olds.applicationId, version: olds.version })
          .pipe(
            Stream.filter(
              (r) => r.version === olds.version && String(r.applicationId) === olds.applicationId,
            ),
            Stream.runHead,
          );
        if (head._tag === "None") return undefined;
        // During a replacement, the generation being replaced is not the replacement.
        if (previous !== undefined && previous.id === head.value.id) return undefined;
        return Unowned(toAttrs(head.value, olds));
      }),

      reconcile: Effect.fn(function* ({ news, output }) {
        if (output !== undefined) {
          const found = yield* orUndefined(Errors.getRelease({ id: output.id }));
          // Nothing to sync: every prop change is a replace.
          if (found !== undefined) return toAttrs(found, news);
        }
        // The official create_release schema takes `applications` (integer ids);
        // the Terraform provider sends `application_id` instead (catalog disagreement).
        const created = yield* Errors.createRelease({
          version: news.version,
          applications: [Number(news.applicationId)],
          ...(news.environment !== undefined ? { environment: news.environment } : {}),
          ...(news.teamId !== undefined ? { teamId: news.teamId } : {}),
        });
        // One application was asked for. A connected application's release is
        // registered on the application it is connected to, so a single answer is
        // the release even when its application differs.
        const releases = created.releases ?? [];
        const registered =
          releases.find((r) => String(r.applicationId) === news.applicationId) ??
          (releases.length === 1 ? releases[0] : undefined);
        if (registered?.id === undefined) {
          return yield* new ReleaseNotRegistered({
            message: `Errors.Release: ${news.version} was not registered on application ${news.applicationId}`,
            applicationId: news.applicationId,
            version: news.version,
          });
        }
        const release = yield* Errors.getRelease({ id: String(registered.id) });
        return toAttrs(release, news);
      }),

      delete: Effect.fn(function* ({ output }) {
        yield* Effect.asVoid(orUndefined(Errors.deleteRelease({ id: output.id })));
      }),

      list: () =>
        Stream.runCollect(Errors.listRelease.items({})).pipe(
          Effect.map((items) => Array.from(items, (r) => toAttrs(r, undefined))),
        ),

      lookup: Effect.fn(function* (lookup: ReleaseLookup) {
        if ("id" in lookup) {
          const found = yield* orUndefined(Errors.getRelease({ id: lookup.id }));
          return found === undefined ? undefined : toAttrs(found, undefined);
        }
        // By application and version: the one listed release that has both.
        const matches = Array.from(
          yield* Errors.listRelease
            .items({ applicationId: lookup.applicationId, version: lookup.version })
            .pipe(
              Stream.filter(
                (r) =>
                  r.version === lookup.version && String(r.applicationId) === lookup.applicationId,
              ),
              Stream.take(2),
              Stream.runCollect,
            ),
        );
        if (matches.length > 1) {
          return yield* new AmbiguousLookup({
            message: `BetterStack.Errors.Release: more than one release matches ${JSON.stringify(lookup)}; look it up by its id`,
            type: "BetterStack.Errors.Release",
            lookup,
            matches: matches.length,
          });
        }
        return matches[0] === undefined ? undefined : toAttrs(matches[0], undefined);
      }),
    }),
  );
