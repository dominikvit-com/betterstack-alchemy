import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import { syncAttachments } from "../internal/attachments.ts";
import { budgetsFor, type WaitBudget } from "../internal/budget.ts";
import {
  present,
  preferHttps,
  redacted,
  type RotateCredentialsProp,
  withCredentials,
} from "../internal/connection.ts";
import { crud } from "../internal/crud.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import { waitFor, type WaitPolicy } from "../internal/wait.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** A bucket the object cache serves, given at create. */
export interface ObjectCacheBucketSpec extends Omit<
  Cloud.CreateObjectCacheRequestBucketsItem,
  "originAccessKeyId" | "originSecretAccessKey"
> {
  /** The access key ID for the origin bucket. Never returned by the API. */
  originAccessKeyId: Redacted.Redacted<string>;
  /** The secret key for the origin bucket. Never returned by the API. */
  originSecretAccessKey: Redacted.Redacted<string>;
}

/** Props of {@link ObjectCache}. */
export interface ObjectCacheProps
  extends
    Omit<
      Cloud.CreateObjectCacheRequest,
      | "teamId"
      | "availabilityZone"
      | "name"
      | "type"
      | "term"
      | "buckets"
      | "networkIds"
      | "firewallIds"
    >,
    TeamProp,
    ZoneProp,
    RotateCredentialsProp {
  /** The object cache's name, at most 255 characters. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
  /**
   * The object cache's type, such as `OP100` (`listObjectCacheType` lists
   * them). Changing it rescales the object cache in place, and the deploy
   * waits until it is `running` with the new type.
   */
  type: string;
  /**
   * The billing term, `monthly` (the default) or `annual`. `annual` commits
   * you to paying for a year. A change applies at once, in place: billing
   * ends the current term and starts the new one.
   */
  term?: "monthly" | "annual";
  /**
   * The buckets to serve at create, from 1 to 20: each maps a bucket name to
   * a bucket at your S3-compatible storage and its keys. Sent on create only:
   * a later change is neither applied nor a replacement. Add, change or
   * remove buckets afterwards with {@link ObjectCacheBucket}.
   */
  buckets: ReadonlyArray<ObjectCacheBucketSpec>;
  /**
   * The IDs of the private networks to attach (`network.id`); clients reach
   * the cache's HTTP endpoint in each. Changes attach and detach in place.
   * Leaving the prop out keeps whatever is attached; `[]` detaches every network.
   */
  networkIds?: ReadonlyArray<string>;
  /**
   * The ID of the firewall to attach, at most one. The API never returns it,
   * so the stack remembers what it attached. A change detaches the old
   * firewall before attaching the new one, in place. Leaving the prop out
   * keeps whatever is attached; `[]` detaches it.
   */
  firewallIds?: ReadonlyArray<string>;
}

/**
 * Attributes of {@link ObjectCache}: the object cache as the API returns it,
 * plus the S3 keys clients use with it (`GET /v1/object-proxies/{id}/credentials`).
 */
export interface ObjectCacheAttributes
  extends Omit<Cloud.ObjectCache, "id">, ZoneAttribute, ObjectCacheCredentials {
  /** The object cache's ID. Pass it to {@link ObjectCacheBucket} as `objectCacheId`. */
  id: string;
  /** The firewall this stack attached (the API never returns it). */
  firewallIds?: ReadonlyArray<string> | undefined;
}

/** The S3 credentials of an object cache or of one of its buckets, as attributes. */
export interface ObjectCacheCredentials {
  /** The S3 access key ID (credentials `access_key_id`). */
  accessKeyId: Redacted.Redacted<string> | undefined;
  /** The S3 secret access key (credentials `secret_access_key`). */
  secretAccessKey: Redacted.Redacted<string> | undefined;
  /**
   * The S3 endpoint URLs: an HTTP URL in each attached network, plus the
   * public HTTPS URL with `publicAccess` (credentials `endpoints`).
   */
  endpointUrls: ReadonlyArray<string> | undefined;
  /** The endpoint to give an S3 client: the HTTPS one when there is one, else the first. */
  endpoint: string | undefined;
  /** After a rotation: the previous access key ID, still valid until `rotatingUntil`. */
  previousAccessKeyId: Redacted.Redacted<string> | undefined;
  /** After a rotation: until when the previous keys keep working. */
  rotatingUntil: string | undefined;
}

/** The attributes {@link objectCacheCredentials} sets (shared with {@link ObjectCacheBucket}). */
export const OBJECT_CACHE_CREDENTIAL_KEYS = [
  "accessKeyId",
  "secretAccessKey",
  "endpointUrls",
  "endpoint",
  "previousAccessKeyId",
  "rotatingUntil",
] as const;

/** An object cache's (or a bucket's) credentials document as attributes. */
export const objectCacheCredentials = (
  credentials: Cloud.CredentialsObjectCacheResponse | Cloud.CredentialsObjectCacheBucketResponse,
): ObjectCacheCredentials => ({
  accessKeyId: redacted(credentials.accessKeyId),
  secretAccessKey: redacted(credentials.secretAccessKey),
  endpointUrls: credentials.endpoints,
  endpoint: preferHttps(credentials.endpoints),
  previousAccessKeyId: redacted(credentials.previousAccessKeyId),
  rotatingUntil: present(credentials.rotatingUntil),
});

/** Props for {@link ObjectCache.lookup}: find an object cache this stack doesn't manage. */
export type ObjectCacheLookup =
  | {
      /** The object cache's ID. */
      id: string;
      /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    }
  | {
      /** The object cache's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    };

export type ObjectCache = Resource<
  "BetterStack.Cloud.ObjectCache",
  ObjectCacheProps,
  ObjectCacheAttributes,
  never,
  Providers,
  ObjectCacheLookup
>;

const FAILED = ["failed", "destroyed", "degraded"];

/** Live wait budgets (overridable per phase with a `WaitBudgets` layer, see `internal/budget.ts`). */
export const OBJECT_CACHE_WAITS = {
  /** Provisioning a new object cache. */
  create: { timeout: "30 minutes", interval: "10 seconds" },
  /** A rescale to another type. */
  rescale: { timeout: "30 minutes", interval: "10 seconds" },
  /** Back to `running` after an in-place change. */
  update: { timeout: "10 minutes", interval: "5 seconds" },
  /** A delete: accepted with 202, the object answers until it is gone. */
  delete: { timeout: "15 minutes", interval: "5 seconds" },
} as const satisfies Record<string, WaitBudget>;

/** `provisioning` (create) or settling (update) until `running`; `failed`, `degraded` or `destroyed` stops the deploy. */
const runningWait = (budget: WaitBudget): WaitPolicy<Cloud.ObjectCache> => ({
  until: (cache) => cache?.status === "running",
  failWhen: (cache) => FAILED.includes(cache.status ?? ""),
  ...budget,
});

/** Rescale: `rescaling` until `running` with the requested type. */
const rescaleWait = (type: string, budget: WaitBudget): WaitPolicy<Cloud.ObjectCache> => ({
  until: (cache) => cache?.status === "running" && cache.type === type,
  failWhen: (cache) => FAILED.includes(cache.status ?? ""),
  ...budget,
});

/**
 * A Better Stack Cloud object cache: an S3-compatible cache in front of
 * buckets at another storage provider (AWS S3, R2, …). It serves reads from
 * fast local disks and passes writes on to the original buckets. S3 clients
 * connect to `endpoints` (an HTTP endpoint in each attached network, plus a
 * public HTTPS endpoint with `publicAccess: true`), with path-style
 * addressing and SigV4.
 *
 * An object cache bills by its `type` for the billing `term`: `monthly` by
 * default; `annual` commits you to paying for a year. Creating one waits
 * until it is `running` (up to 30 minutes; `failed` or `degraded` stops the
 * deploy).
 *
 * What changes in place: `name`, `metadata`, `term`, `cacheTtlSeconds`,
 * `listingCacheTtlSeconds`, `evictionPolicy`, `fsync`, `maxCapacityGb`,
 * `publicAccess` (update; the API applies them in the background, see
 * `configAppliedAt`); `type` (a rescale, waited for until `running` with the
 * new type); `networkIds` and `firewallIds` (attach/detach actions).
 * `placementGroupId`, `publicIpv4`, `teamId` and `availabilityZone`
 * replace it. `buckets` is sent on create only; manage buckets after that
 * with {@link ObjectCacheBucket}.
 *
 * **Connecting.** The attributes carry the S3 keys (`accessKeyId`,
 * `secretAccessKey`, `Redacted`) and the endpoint URLs (`endpointUrls`;
 * `endpoint` picks the HTTPS one when there is one), read from the
 * credentials endpoint once the cache is `running`. Use path-style
 * addressing and SigV4; any region name works. Buckets can have keys of
 * their own ({@link ObjectCacheBucket}).
 *
 * Credentials: the deploy never rotates the keys on its own. Set
 * `rotateCredentials` to a new value to rotate them once (the previous keys
 * keep working for a day: `previousAccessKeyId`, `rotatingUntil`); a
 * rotation done in the console or CLI is read on the next deploy.
 *
 * @see https://betterstack.com/docs/cloud/volumes/object-cache/
 * **Ownership.** Every object the stack creates carries an `alchemy` entry in its
 * `metadata` (`<stack>/<stage>/<resource id>#<instance>`), added on every write and left out of
 * the attributes and of diffs; your own keys are untouched (it takes one of the 10
 * slots). A deploy that lost track of an object it created (a create that failed or
 * was interrupted after the API accepted it) finds it by that marker and converges
 * it instead of creating another; `list` (and so `alchemy nuke`) returns only
 * Alchemy-created objects; an object that matches but carries no marker of this
 * resource is taken over only with `--adopt`.
 *
 * @see https://betterstack.com/docs/cloud/api/object-caches/credentials-object-cache/
 *
 * ### Creating an object cache
 * **Example:** Cache an S3 bucket
 * ```typescript
 * const cache = yield* BetterStack.Cloud.ObjectCache("assets", {
 *   type: "OP100",
 *   buckets: [
 *     {
 *       originEndpoint: "https://s3.us-west-2.amazonaws.com",
 *       originBucket: "my-assets",
 *       originRegion: "us-west-2",
 *       originAccessKeyId: Redacted.make(process.env.AWS_ACCESS_KEY_ID!),
 *       originSecretAccessKey: Redacted.make(process.env.AWS_SECRET_ACCESS_KEY!),
 *     },
 *   ],
 *   cacheTtlSeconds: 3600,
 *   publicAccess: true,
 * });
 * ```
 *
 * ### Private access
 * **Example:** Reachable only from a private network
 * ```typescript
 * const network = yield* BetterStack.Cloud.Network("private", {
 *   ipPrefix: "10.0.0.0",
 *   ipPrefixLength: 24,
 * });
 * const cache = yield* BetterStack.Cloud.ObjectCache("internal", {
 *   type: "OP100",
 *   buckets: [bucket],
 *   networkIds: [network.id],
 *   publicAccess: false,
 * });
 * ```
 *
 * ### Connecting
 * **Example:** An S3 client in a `Cloud.Service`
 * ```typescript
 * // env: {
 * //   S3_ENDPOINT: cache.endpoint,
 * //   AWS_ACCESS_KEY_ID: cache.accessKeyId,
 * //   AWS_SECRET_ACCESS_KEY: cache.secretAccessKey,
 * // }
 * ```
 *
 * ### Looking up an existing object cache
 * **Example:** Reference an object cache by id
 * ```typescript
 * const existing = BetterStack.Cloud.ObjectCache.lookup({ id: "42" });
 * ```
 *
 * **Example:** Reference an object cache by name (fails with `AmbiguousLookup` when several share it)
 * ```typescript
 * const byName = BetterStack.Cloud.ObjectCache.lookup({ name: "assets-cache" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const ObjectCache = Resource<ObjectCache>("BetterStack.Cloud.ObjectCache");

export const ObjectCacheProvider = () =>
  withCredentials(ObjectCache, objectCacheProvider(), {
    fetch: ({ id, availabilityZone }) => Cloud.credentialsObjectCache({ id, availabilityZone }),
    rotate: ({ id, availabilityZone }) =>
      Cloud.rotateObjectCacheCredentials({ id, availabilityZone }),
    keys: OBJECT_CACHE_CREDENTIAL_KEYS,
    toAttributes: objectCacheCredentials,
  });

/** The object cache itself, without its credentials. */
const objectCacheProvider = () =>
  Layer.unwrap(
    Effect.map(budgetsFor(ObjectCache.Type), (budgetOf) =>
      crud(ObjectCache, {
        ops: {
          create: Cloud.createObjectCache,
          read: Cloud.getObjectCache,
          update: Cloud.updateObjectCache,
          delete: Cloud.deleteObjectCache,
          list: Cloud.listObjectCache,
        },
        key: (cache) => ({ id: cache.id }),
        // Ownership: an `alchemy` marker in `metadata` (see the Ownership note in the JSDoc).
        owner: { metadata: "metadata" },
        // The spec leaves the wire type of `id` open (`unknown`); attributes carry it as a string.
        toAttributes: (cache) => ({ ...cache, id: String(cache.id) }),
        physicalName: { prop: "name" },
        // Terraform sends `buckets` on create only, with no replace: so do we.
        ignoreChanges: ["buckets"],
        // Never returned by the API: the attributes keep what was sent.
        echo: ["firewallIds"],
        // The API keeps answering `status: "destroyed"` for a while after delete.
        goneWhen: (cache) => cache.status === "destroyed",
        wait: {
          create: runningWait(budgetOf("create", OBJECT_CACHE_WAITS.create)),
          // Read again after in-place actions, so the attributes show their effect.
          update: runningWait(budgetOf("update", OBJECT_CACHE_WAITS.update)),
          // Until gone (404, or `destroyed`): a network or firewall deleted after it
          // must not still be held.
          delete: budgetOf("delete", OBJECT_CACHE_WAITS.delete),
        },
        inPlace: {
          type: {
            set: (cache, type: string) =>
              Cloud.rescaleObjectCache({
                id: cache.id,
                availabilityZone: cache.availabilityZone,
                type,
              }).pipe(
                Effect.andThen(
                  waitFor(
                    Cloud.getObjectCache({
                      id: cache.id,
                      availabilityZone: cache.availabilityZone,
                    }),
                    rescaleWait(type, budgetOf("rescale", OBJECT_CACHE_WAITS.rescale)),
                    { resourceType: ObjectCache.Type, phase: "rescale" },
                  ),
                ),
              ),
            onCreate: true,
          },
          networkIds: {
            set: (cache, networkIds: ReadonlyArray<string>, previous) =>
              syncAttachments({
                current: cache.networkIds ?? previous,
                desired: networkIds,
                attach: (networkId) =>
                  Cloud.attachObjectCacheNetwork({
                    id: cache.id,
                    availabilityZone: cache.availabilityZone,
                    networkId,
                  }),
                detach: (networkId) =>
                  Cloud.detachObjectCacheNetwork({
                    id: cache.id,
                    availabilityZone: cache.availabilityZone,
                    networkId,
                  }),
              }),
            onCreate: true,
          },
          firewallIds: {
            // Write-only: what was attached is the previous config, never the API.
            set: (cache, firewallIds: ReadonlyArray<string>, previous) =>
              syncAttachments({
                current: previous,
                desired: firewallIds,
                attach: (firewallId) =>
                  Cloud.attachObjectCacheFirewall({
                    id: cache.id,
                    availabilityZone: cache.availabilityZone,
                    firewallId,
                  }),
                detach: (firewallId) =>
                  Cloud.detachObjectCacheFirewall({
                    id: cache.id,
                    availabilityZone: cache.availabilityZone,
                    firewallId,
                  }),
              }),
            onCreate: true,
          },
        },
        // Names aren't unique: adopt only an object cache with the same explicit name and type.
        adoptBy: {
          match: (props) =>
            props.name === undefined
              ? undefined
              : (cache) =>
                  cache.name === props.name &&
                  cache.type === props.type &&
                  cache.status !== "destroyed",
        },
        lookup: { match: (lookup, cache) => "name" in lookup && cache.name === lookup.name },
        stables: [
          "id",
          "teamId",
          "availabilityZone",
          "placementGroupId",
          "publicIpv4",
          "createdAt",
        ],
      }),
    ),
  );
