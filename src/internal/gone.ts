/**
 * "The object is gone" as the providers read it from an SDK error: one
 * definition for `crud` and the hand-written providers.
 */
import { isNotFoundError } from "@distilled.cloud/core/category";
import * as Effect from "effect/Effect";

/**
 * Whether `error` says the object is gone: the typed `NotFound`, or an error the SDK
 * categorises as not-found (a Cloud `KafkaDestroyed`: 409 "already destroyed").
 */
export const isGone = <E extends { readonly _tag: string }>(error: E): boolean =>
  error._tag === "NotFound" || isNotFoundError(error);

/** `undefined` for a gone object ({@link isGone}); every other error fails. */
export const orUndefined = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A | undefined, E, R> =>
  Effect.catchIf(effect, isGone, () => Effect.succeed(undefined));
