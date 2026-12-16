import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { type RotateCredentialsProp, withCredentials } from "../internal/connection.ts";
import { crud } from "../internal/crud.ts";
import { listWithParent, parentIdOf } from "../internal/ops.ts";
import { withRenamed } from "../internal/renamed.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import { unpaged } from "../internal/unpaged.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";
import {
  OBJECT_CACHE_CREDENTIAL_KEYS,
  type ObjectCacheCredentials,
  objectCacheCredentials,
} from "./ObjectCache.ts";

/** Props of {@link ObjectCacheBucket}. */
export interface ObjectCacheBucketProps
  extends
    Omit<
      Cloud.CreateObjectCacheBucketRequest,
      "availabilityZone" | "objectCacheId" | "originAccessKeyId" | "originSecretAccessKey"
    >,
    ZoneProp,
    RotateCredentialsProp {
  /**
   * The object cache that serves the bucket (`cache.id`; the API calls an
   * object cache an "object proxy"). Changing it replaces the bucket.
   */
  objectCacheId: string;
  /**
   * The access key ID for the origin bucket. Stored encrypted and never
   * returned, so a change is detected against the previous deploy's value
   * only (rotating it in the storage provider's console is not seen). Changes in place.
   */
  originAccessKeyId: Redacted.Redacted<string>;
  /** The secret key for the origin bucket. Same rules as `originAccessKeyId`. Changes in place. */
  originSecretAccessKey: Redacted.Redacted<string>;
}

/** Attributes of {@link ObjectCacheBucket}: the bucket as the API returns it (never its keys). */
export interface ObjectCacheBucketAttributes
  extends
    Omit<Cloud.ObjectCacheBucket, "id" | "objectCacheId">,
    ZoneAttribute,
    ObjectCacheCredentials {
  /** The bucket's ID. */
  id: string;
  /** The object cache that serves the bucket. */
  objectCacheId: string;
}

/** Props for {@link ObjectCacheBucket.lookup}. */
export interface ObjectCacheBucketLookup {
  /** The object cache that serves the bucket. */
  objectCacheId: string;
  /** The bucket's ID. */
  id: string;
  /** Zone the object cache lives in. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type ObjectCacheBucket = Resource<
  "BetterStack.Cloud.ObjectCacheBucket",
  ObjectCacheBucketProps,
  ObjectCacheBucketAttributes,
  never,
  Providers,
  ObjectCacheBucketLookup
>;

/**
 * A bucket a Better Stack Cloud {@link ObjectCache} serves. Clients address
 * it by `name` (defaults to `originBucket`); its origin is a bucket on your
 * own S3-compatible storage.
 *
 * `name`, `originBucket`, `originEndpoint`, `originPrefix` and
 * `objectCacheId` replace the bucket. The origin keys, `originRegion` and
 * `originForcePathStyle` change in place. The keys are write-only: the API
 * stores them encrypted and never returns them, so they are compared with
 * the previous deploy, never with the API, and never cause a perpetual
 * diff. Buckets are free; they go away with their object cache.
 *
 * **Connecting.** A bucket can have S3 keys of its own that sign requests
 * for this bucket only (`scopedCredentials`): then `accessKeyId`,
 * `secretAccessKey` (`Redacted`), `endpointUrls` and `endpoint` carry them.
 * A new bucket has none (the API answers `no_credentials`; the attributes
 * stay `undefined`, and clients use the cache's keys): set
 * `rotateCredentials` to create them, and to a new value later to rotate
 * them once (the previous keys keep working for a day). Keys created or
 * rotated in the console or CLI are read on the next deploy.
 *
 * **Zone.** A child doesn't take its zone from its parent: it uses its own
 * `availabilityZone`, else the credentials' zone. When the parent lives in
 * another zone, pass the parent's along (`availabilityZone:
 * parent.availabilityZone`), or every call for it answers `NotFound`.
 *
 * @see https://betterstack.com/docs/cloud/volumes/object-cache/
 * **Ownership.** The API keeps no `metadata` for it and it has no generated name,
 * so nothing marks it as this stack's: `list` enumerates it under every parent, and a
 * create interrupted before its state was saved is not recognised by the next deploy
 * (which creates it again, or gets the API's conflict when its identity is unique).
 *
 * @see https://betterstack.com/docs/cloud/api/object-cache-buckets/credentials-object-cache-bucket/
 *
 * ### Adding a bucket
 * **Example:** Serve a second bucket from an existing cache
 * ```typescript
 * yield* BetterStack.Cloud.ObjectCacheBucket("media", {
 *   objectCacheId: cache.id,
 *   originEndpoint: "https://s3.us-west-2.amazonaws.com",
 *   originBucket: "my-media",
 *   originRegion: "us-west-2",
 *   originAccessKeyId: Redacted.make(process.env.AWS_ACCESS_KEY_ID!),
 *   originSecretAccessKey: Redacted.make(process.env.AWS_SECRET_ACCESS_KEY!),
 * });
 * ```
 *
 * **Example:** Serve one folder of a bucket under its own name
 * ```typescript
 * yield* BetterStack.Cloud.ObjectCacheBucket("tenant-a", {
 *   objectCacheId: cache.id,
 *   name: "tenant-a",
 *   originEndpoint: "https://s3.us-west-2.amazonaws.com",
 *   originBucket: "my-media",
 *   originPrefix: "tenant-a/",
 *   originAccessKeyId: Redacted.make(process.env.AWS_ACCESS_KEY_ID!),
 *   originSecretAccessKey: Redacted.make(process.env.AWS_SECRET_ACCESS_KEY!),
 * });
 * ```
 *
 * ### Looking up an existing bucket
 * **Example:** By object cache and id
 * ```typescript
 * const existing = BetterStack.Cloud.ObjectCacheBucket.lookup({ objectCacheId: "42", id: "7" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const ObjectCacheBucket = Resource<ObjectCacheBucket>("BetterStack.Cloud.ObjectCacheBucket");

export const ObjectCacheBucketProvider = () =>
  // Named `objectProxyId` up to 0.1.0-beta.1.
  withRenamed(
    ObjectCacheBucket,
    { objectProxyId: "objectCacheId" },
    withCredentials(ObjectCacheBucket, objectCacheBucketProvider(), {
      fetch: ({ objectCacheId, id, availabilityZone }) =>
        Cloud.credentialsObjectCacheBucket({ objectCacheId, id, availabilityZone }),
      // A rotation also creates the bucket's first keys.
      rotate: ({ objectCacheId, id, availabilityZone }) =>
        Cloud.rotateObjectCacheBucketCredentials({ objectCacheId, id, availabilityZone }),
      keys: OBJECT_CACHE_CREDENTIAL_KEYS,
      toAttributes: objectCacheCredentials,
      // `NoCredentials` (404 `no_credentials`): the bucket has no keys of its own yet.
      absentWhen: (error) => error._tag === "NoCredentials",
    }),
  );

/** The bucket itself, without its credentials. */
const objectCacheBucketProvider = () =>
  crud(ObjectCacheBucket, {
    ops: {
      create: Cloud.createObjectCacheBucket,
      update: Cloud.updateObjectCacheBucket,
      delete: Cloud.deleteObjectCacheBucket,
      // Not paginated; items don't carry the parent id, so it is stamped from the request.
      list: listWithParent(unpaged(Cloud.listObjectCacheBucket), ["objectCacheId"]),
    },
    key: (bucket) => ({ objectCacheId: bucket.objectCacheId, id: bucket.id }),
    toAttributes: (bucket, props) => ({
      ...bucket,
      id: String(bucket.id),
      objectCacheId: parentIdOf("objectCacheId", bucket, props),
    }),
    // No get endpoint: read lists the cache's buckets. A missing cache answers
    // NotFound, so a bucket is gone with its parent. Without an id (adoption)
    // the bucket name matches: it is unique in its cache.
    readViaList: {
      input: (bucket) => ({ objectCacheId: bucket.objectCacheId }),
      match: (item, bucket) =>
        bucket.id !== undefined ? String(item.id) === String(bucket.id) : item.name === bucket.name,
    },
    adoptBy: {
      key: (props) => ({
        objectCacheId: props.objectCacheId,
        name: props.name ?? props.originBucket,
      }),
    },
    list: {
      parents: Cloud.listObjectCache.items({}).pipe(
        Stream.filter((cache) => cache.status !== "destroyed"),
        Stream.map((cache) => ({ objectCacheId: String(cache.id) })),
        Stream.runCollect,
        Effect.map((parents) => Array.from(parents)),
      ),
    },
    lookup: { key: ({ objectCacheId, id }) => ({ objectCacheId, id }) },
    stables: ["id", "objectCacheId", "availabilityZone", "name", "createdAt"],
  });
