// Adapted from alchemy-run/alchemy, packages/alchemy/src/DeployRetry.ts (Apache-2.0); modified.
/**
 * The retry policy {@link providers} installs on the Better Stack SDK while
 * deploying.
 *
 * Alchemy's `alchemy/DeployRetry` module (added after `2.0.0-beta.87`, the
 * version this package builds against) is the model: distilled's own default
 * is tuned for runtime calls (3 attempts and a retry budget), a deploy wants
 * more patience but must still be bounded (Speed doctrine). This keeps the
 * same numbers, expressed as distilled's declarative backoff:
 *
 * - retries errors marked retryable, throttling, server (5xx), network,
 *   timeout and locked errors, and transport failures;
 * - backs off `250ms × 2^n`, capped at 5s, at least 500ms for throttling,
 *   plus up to 50ms of jitter;
 * - honors a server `Retry-After` / `RateLimit` hint (capped by distilled at
 *   60s, `DISTILLED_SERVER_RETRY_HINT_CAP_MS`);
 * - gives up after 8 retries (9 attempts), about 20s of backoff.
 *
 * Replace with `alchemy/DeployRetry`'s `policy` once the minimum supported
 * alchemy version ships it.
 */
import {
  isLockedError,
  isThrottling,
  isServerError,
  isTimeoutError,
  isTransientError,
} from "@distilled.cloud/core/category";
import type { Options } from "@distilled.cloud/core/retry";

/** Most retries after the first attempt. */
export const MAX_RETRIES = 8;

/** Whether a deploy should retry `error`. */
export const isTransient = (error: unknown): boolean =>
  isTransientError(error) || isServerError(error) || isTimeoutError(error) || isLockedError(error);

/** The deploy policy, for `Layer.succeed(Retry, policy)`. */
export const policy: Options = {
  while: isTransient,
  backoff: {
    baseMs: 250,
    factor: 2,
    capMs: 5_000,
    minThrottleMs: 500,
    jitterMs: 50,
    serverHint: true,
    maxRetries: MAX_RETRIES,
  },
};

/**
 * Whether a create may be sent again after `error` without risking a second
 * object: only when the server refused it before acting on it (throttling,
 * `429`). A `5xx`, a timeout or a lost connection may come after the server
 * created the object, so a create is never blindly retried on those: `crud`
 * first looks the object up (by its ownership marker or generated name) and
 * re-sends only when it finds none.
 */
export const isSafeToResend = (error: unknown): boolean => isThrottling(error);

/** The policy for non-idempotent creates: retries only what {@link isSafeToResend} allows. */
export const createPolicy: Options = { ...policy, while: isSafeToResend };
