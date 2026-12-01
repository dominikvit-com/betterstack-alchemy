/**
 * Shared pieces of the read-only reference data each namespace exposes in
 * its `Reference.ts` (server types, images, engine versions, roles, the
 * monitor IP list, …): the typed not-found error the finders fail with, and
 * small helpers to collect lists and compare versions.
 *
 * The error is re-exported from every namespace's `Reference.ts`, so
 * `BetterStack.Cloud.ReferenceNotFound` and
 * `BetterStack.Incidents.ReferenceNotFound` are the same class.
 */
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

/** What a reference finder looked for. */
export type ReferenceKind =
  | "serverType"
  | "image"
  | "postgresType"
  | "postgresVersion"
  | "mysqlType"
  | "mysqlVersion"
  | "clickhouseType"
  | "clickhouseVersion"
  | "kafkaType"
  | "kafkaVersion"
  | "valkeyType"
  | "valkeyVersion"
  | "objectCacheType"
  | "loadBalancerType"
  | "kubernetesVersion"
  | "monitorIpCluster"
  | "slackIntegration"
  | "integrationAuthorization"
  | "dashboardTemplate"
  | "dataRegion"
  | "gitHubIntegration"
  | "role"
  | "team";

/**
 * A reference finder found nothing: no server type, image, version, role, …
 * matches what was asked for. `ref` says what was asked for (a name, or the
 * criteria of a search).
 */
export class ReferenceNotFound extends Data.TaggedError("ReferenceNotFound")<{
  readonly kind: ReferenceKind;
  readonly ref: string;
  readonly message: string;
}> {}

/** A {@link ReferenceNotFound} for `kind` and `ref`. */
export const referenceNotFound = (kind: ReferenceKind, ref: string, detail?: string) =>
  new ReferenceNotFound({
    kind,
    ref,
    message: `No ${kind} matches ${ref}${detail === undefined ? "" : `: ${detail}`}`,
  });

/** The SDK's typed `NotFound` (a get by name or id answered 404) becomes a {@link ReferenceNotFound}. */
export const notFoundAsReference =
  (kind: ReferenceKind, ref: string) =>
  <A, E extends { readonly _tag: string }, R>(
    self: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, Exclude<E, { readonly _tag: "NotFound" }> | ReferenceNotFound, R> =>
    Effect.catchIf(
      self,
      (error): error is Extract<E, { readonly _tag: "NotFound" }> => error._tag === "NotFound",
      () => Effect.fail(referenceNotFound(kind, ref)),
    ) as Effect.Effect<A, Exclude<E, { readonly _tag: "NotFound" }> | ReferenceNotFound, R>;

/** Every item of a paginated list (all pages), as an array. */
export const collect = <A, E, R>(stream: Stream.Stream<A, E, R>): Effect.Effect<Array<A>, E, R> =>
  Effect.map(Stream.runCollect(stream), (items) => Array.from(items));

/** The first element `f` accepts, or a `ReferenceNotFound`. */
export const findOr = <A>(
  items: ReadonlyArray<A>,
  f: (item: A) => boolean,
  kind: ReferenceKind,
  ref: string,
): Effect.Effect<A, ReferenceNotFound> => {
  const found = items.find(f);
  return found === undefined ? Effect.fail(referenceNotFound(kind, ref)) : Effect.succeed(found);
};

/** Numeric parts of a version-ish string: `"v1.37.2+k3s1"` → `[1, 37, 2, 3, 1]`, `"ubuntu-26-04"` → `[26, 4]`. */
export const versionParts = (value: string): number[] =>
  (value.match(/\d+/g) ?? []).map((part) => Number(part));

/** Compare two version-ish strings by their numeric parts (ascending). */
export const compareVersions = (a: string, b: string): number => {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? -1) - (y[i] ?? -1);
    if (d !== 0) return d;
  }
  return a.localeCompare(b);
};
