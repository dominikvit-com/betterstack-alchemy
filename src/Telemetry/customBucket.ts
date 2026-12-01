/**
 * `customBucket` of sources and collectors (internal, not exported): your own
 * S3-compatible bucket, set on create. Its `endpoint` and
 * `keepDataAfterRetention` can't change afterwards and the secret key is
 * never returned, so it is compared against the previous deploy's props and
 * synced on its own:
 *
 * - only the key pair changed → an update with just `accessKeyId` and
 *   `secretAccessKey` (the API rotates it, checking the new pair first);
 * - anything else changed (endpoint, retention flag, adding a bucket, or
 *   `customBucket: null`) → fails with {@link CustomBucketImmutable}:
 *   replace the resource (a new logical id) on purpose, since that deletes
 *   its data;
 * - left out of the config → nothing is sent: the bucket stays (it can't be
 *   detached).
 */
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { same } from "../internal/fields.ts";
import type * as Telemetry from "../sdk/services/telemetry.ts";

type Telemetry_CustomBucket = Telemetry.CreateCollectorRequestCustomBucket;
/** The bucket fields both `Source` and `Collector` accept. */
export type CustomBucket = Telemetry_CustomBucket | null;

/** A change to a custom bucket the API can't make in place. */
export class CustomBucketImmutable extends Data.TaggedError("CustomBucketImmutable")<{
  readonly message: string;
  readonly resourceType: string;
}> {}

/**
 * The `inPlace` spec for `customBucket`: sent on create, key rotations by
 * `rotate`, every other change refused with {@link CustomBucketImmutable}.
 */
export const customBucketInPlace = <Attrs, E extends { readonly _tag: string }, R>(
  resourceType: string,
  rotate: (
    attrs: Attrs,
    keys: Pick<Telemetry_CustomBucket, "accessKeyId" | "secretAccessKey">,
  ) => Effect.Effect<unknown, E, R>,
) => ({
  onCreate: true,
  set: (attrs: Attrs, value: CustomBucket | undefined, previous: CustomBucket | undefined) => {
    const fixed = (bucket: CustomBucket | undefined) =>
      bucket == null
        ? null
        : { endpoint: bucket.endpoint, keepDataAfterRetention: bucket.keepDataAfterRetention };
    if (value != null && previous != null && same(fixed(value), fixed(previous))) {
      return rotate(attrs, {
        accessKeyId: value.accessKeyId,
        secretAccessKey: value.secretAccessKey,
      });
    }
    return Effect.fail(
      new CustomBucketImmutable({
        message: `${resourceType}: customBucket can only rotate its key pair after create; adding, removing or moving the bucket needs a new resource (it holds the data)`,
        resourceType,
      }),
    );
  },
});
