/**
 * `withCredentials(resource, layer, spec)` — the connection side of Better
 * Stack Cloud's managed services (Postgres, MySQL, Valkey, ClickHouse, Kafka
 * and their users, object caches and buckets, Kubernetes clusters): the
 * credentials the API serves from its own endpoint (`credentials_<x>`,
 * `kubeconfig_<x>`) become attributes of the resource, next to what
 * `crud` derives from the object itself.
 *
 * It wraps a provider layer (usually `crud`'s) and adds, per hook:
 *
 * - `reconcile`: once the object is ready (the wrapped reconcile has
 *   waited), fetch the credentials and merge them. The endpoint may answer
 *   a typed `Conflict` while the object is not ready yet (a kubeconfig
 *   before the control plane issued its token): retried, bounded, on that
 *   typed error only — never on `<x>_destroyed`.
 * - `rotateCredentials`: a prop whose every change (after create) calls the
 *   rotate/reset operation once, the way Terraform "keepers" work. Leaving
 *   it out, or keeping its value, never rotates.
 * - `read` / `lookup`: fetch them too, but a read never fails on them: when
 *   they are unavailable (an object being destroyed, a transient refusal)
 *   the previous attributes' values are kept.
 * - `diff`: when the props are unchanged, compare the live credentials with
 *   the recorded ones; a rotation made elsewhere (console, CLI) is an
 *   `update` that only re-reads them (no write, never a replace).
 *
 * Secrets are `Redacted` in the attributes (see {@link redacted}); a
 * `Redacted` prints and serializes as `<redacted>`.
 */
import { isRetryable, isRetryableError } from "@distilled.cloud/core/category";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import type { ResourceClassLike, ResourceLike } from "alchemy/Resource";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import type { BetterStackOpContext } from "../sdk/protocol.ts";
import { budgetsFor, type WaitBudget } from "./budget.ts";
import type { CrudRequirements, Tagged } from "./crud.ts";
import { same } from "./fields.ts";

/** A secret as the attributes carry it: `Redacted`, or `undefined` when the API has none. */
export const redacted = (
  value: string | Redacted.Redacted<string> | null | undefined,
): Redacted.Redacted<string> | undefined =>
  value === undefined || value === null
    ? undefined
    : Redacted.isRedacted(value)
      ? value
      : Redacted.make(value);

/** `null` → `undefined` (attributes leave out what the API answers as `null`). */
export const present = <A>(value: A | null | undefined): A | undefined =>
  value === null ? undefined : value;

/** The structured error code of a Cloud API failure (`postgres_busy`, `kubeconfig_not_ready`). */
export const errorCode = (error: unknown): string | undefined => {
  const body = (error as { body?: unknown }).body;
  if (body === null || typeof body !== "object") return undefined;
  const inner = (body as { error?: unknown }).error;
  return inner !== null && typeof inner === "object"
    ? ((inner as { code?: unknown }).code as string | undefined)
    : undefined;
};

/**
 * The credentials endpoint (or a rotate) refused because the object is not
 * ready for it yet. Retried, bounded.
 *
 * - A typed transient code (`KafkaBusy`, `ValkeyBusy`, `ObjectProxyBusy`,
 *   `KubeconfigNotReady`, ... -- the SDK marks them retryable from the docs)
 *   is not ready; a typed gone code (`KafkaDestroyed`, ...) is not retryable.
 * - A bare `Conflict` remains for the credential operations whose docs give
 *   the 409 no code (`credentials_postgres`, `credentials_mysql`,
 *   `credentials_clickhouse`, the rotates of Postgres/MySQL/ClickHouse/object
 *   cache): retried unless its body names a destroyed object -- the one
 *   remaining code read, because those pages document no typed code.
 */
export const notReady = (error: Tagged): boolean => {
  if (isRetryableError(error) || isRetryable(error)) return true;
  if (error._tag !== "Conflict") return false;
  const code = errorCode(error) ?? "";
  return !code.endsWith("_destroyed") && code !== "no_credentials";
};

/** Live budget for credentials that are not served yet (a control plane still starting). */
export const CREDENTIALS_WAIT: WaitBudget = { timeout: "10 minutes", interval: "10 seconds" };

type Op<A = unknown> = Effect.Effect<A, Tagged, BetterStackOpContext>;

export interface CredentialsSpec<Attrs, Cred> {
  /** Fetch the credentials of the object `attrs` addresses. */
  readonly fetch: (attrs: Attrs) => Op<Cred>;
  /** The credentials as attributes. Every key listed in {@link keys}; secrets `Redacted`. */
  readonly toAttributes: (credentials: Cred, attrs: Attrs) => object;
  /** The attribute names `toAttributes` sets (kept from the previous attributes when unavailable). */
  readonly keys: ReadonlyArray<string>;
  /** Rotate the credentials (`rotate_credentials_<x>`, `reset_password_<x>`, `rotate_kubeconfig_<x>`). */
  readonly rotate?: (attrs: Attrs) => Op;
  /**
   * A typed refusal that means "this object has no credentials" (a bucket
   * without keys of its own: `no_credentials`): the attributes are left
   * empty instead of failing.
   */
  readonly absentWhen?: (error: Tagged) => boolean;
}

/** The prop that asks for a rotation: any new value rotates once. */
export interface RotateCredentialsProp {
  /**
   * Rotate the credentials: every change of this value after create (for
   * example a date, `"2026-12"`) calls the API's rotate operation once on
   * the next deploy, and the new secrets replace the old ones in the
   * attributes (and so in every `env` that references them). Leaving it
   * out, or keeping the same value, never rotates. A rotation done in the
   * console or CLI is simply read on the next deploy.
   */
  rotateCredentials?: string;
}

/** Wrap a provider layer so the resource carries its credentials (see the module doc). */
export const withCredentials = <R extends ResourceLike, Cred>(
  resource: ResourceClassLike<R>,
  layer: Layer.Layer<Provider.Provider<R>, never, CrudRequirements>,
  spec: CredentialsSpec<any, Cred>,
): Layer.Layer<Provider.Provider<R>, never, CrudRequirements> => {
  const tag = Provider.Provider<R>(resource.Type);
  return Layer.effect(
    // The Provider service key (as `Provider.effect` passes it).
    tag as any,
    Effect.gen(function* () {
      const service = yield* tag;
      const lookup = service.lookup;
      const rotate = spec.rotate;
      const limits = (yield* budgetsFor(resource.Type))("credentials", CREDENTIALS_WAIT);
      const interval = Duration.fromInputUnsafe(limits.interval);
      const times = Math.ceil(
        Duration.toMillis(Duration.fromInputUnsafe(limits.timeout)) /
          Math.max(1, Duration.toMillis(interval)),
      );
      /** `op`, retried while the object is not ready for it (bounded). */
      const whenReady = <A>(op: Op<A>): Op<A> =>
        Effect.retry(op, { while: notReady, schedule: Schedule.spaced(interval), times });

      /** `attrs` with the credentials merged in (failing when they can't be fetched). */
      const absent = spec.absentWhen;
      const withSecrets = (attrs: any) =>
        Effect.map(whenReady(spec.fetch(attrs)), (credentials) => ({
          ...attrs,
          ...spec.toAttributes(credentials, attrs),
        })).pipe(
          Effect.catchIf(
            (error: Tagged) => absent !== undefined && absent(error),
            () =>
              Effect.succeed({
                ...attrs,
                ...Object.fromEntries(spec.keys.map((key) => [key, undefined])),
              }),
          ),
        );

      /** `attrs` with the credentials, or with the previous ones when unavailable. */
      const withSecretsOrPrevious = (attrs: any, previous: any) =>
        Effect.map(Effect.result(spec.fetch(attrs)), (result) =>
          Result.isSuccess(result)
            ? { ...attrs, ...spec.toAttributes(result.success, attrs) }
            : {
                ...attrs,
                ...Object.fromEntries(
                  spec.keys
                    .filter((key) => previous?.[key] !== undefined)
                    .map((key) => [key, previous[key]]),
                ),
              },
        );

      const pickKeys = (attrs: any) =>
        Object.fromEntries(spec.keys.map((key) => [key, attrs?.[key]]));

      return {
        ...service,
        reconcile: (input: any) =>
          Effect.gen(function* () {
            const attrs = yield* service.reconcile(input);
            const next = input.news?.rotateCredentials;
            const before = input.olds?.rotateCredentials;
            if (
              rotate !== undefined &&
              input.output !== undefined &&
              next !== undefined &&
              next !== before
            ) {
              yield* whenReady(rotate(attrs));
            }
            return yield* withSecrets(attrs);
          }),
        read: (input: any) =>
          Effect.gen(function* () {
            const found = yield* service.read!(input);
            // Not found, or found for adoption (reconcile fetches them once it takes over).
            if (found === undefined || Unowned.is(found)) return found;
            return yield* withSecretsOrPrevious(found, input.output);
          }),
        lookup:
          lookup === undefined
            ? undefined
            : (input: any) =>
                Effect.gen(function* () {
                  const found = yield* lookup(input);
                  return found === undefined
                    ? undefined
                    : yield* withSecretsOrPrevious(found, undefined);
                }),
        diff: (input: any) =>
          Effect.gen(function* () {
            const diff = yield* service.diff!(input);
            if (diff?.action !== "noop" || input.output === undefined) return diff;
            // Unchanged props: re-read the credentials only when they changed elsewhere.
            const live = yield* Effect.result(spec.fetch(input.output));
            if (Result.isFailure(live)) return diff;
            const fresh = pickKeys(spec.toAttributes(live.success, input.output));
            return same(fresh, pickKeys(input.output)) ? diff : ({ action: "update" } as const);
          }),
      };
    }),
  ).pipe(Layer.provide(layer)) as any;
};

/** The first URL of `urls` with the scheme `https:`, else the first one. */
export const preferHttps = (urls: ReadonlyArray<string> | undefined): string | undefined =>
  urls?.find((url) => url.startsWith("https://")) ?? urls?.[0];
