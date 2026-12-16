import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as State from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as CredsRedacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";
import { isolated as credsAccount } from "../support/index.ts";

// Offline, the parent object cache's create wait polls the mock every few milliseconds.
const waits =
  mode === "offline"
    ? Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } })
    : Layer.empty;
const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });
const adopting = Test.make({ providers: providers().pipe(Layer.provide(waits)), adopt: true });

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 3_600_000 : 60_000,
};
// A bucket needs an object cache, which bills: live only behind BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(!enabled.cloudBillable);

const team = mode === "offline" ? { teamId: "t1" } : {};

/** The origin. Live runs need a real S3-compatible bucket and keys (`BETTERSTACK_TEST_S3_*`). */
const endpoint = process.env.BETTERSTACK_TEST_S3_ENDPOINT ?? "https://s3.us-west-2.amazonaws.com";
const bucket = process.env.BETTERSTACK_TEST_S3_BUCKET ?? "alchemy-test-origin";
const keyId = process.env.BETTERSTACK_TEST_S3_ACCESS_KEY_ID ?? "AKIAEXAMPLE";
const secret = process.env.BETTERSTACK_TEST_S3_SECRET ?? "secret-example";
const keys = {
  originAccessKeyId: Redacted.make(keyId),
  originSecretAccessKey: Redacted.make(secret),
};

/** The bucket as the API lists it, or `undefined` once it (or its cache) is gone. */
const getBucket = (objectCacheId: string, id: string) =>
  sdk(Cloud.listObjectCacheBucket({ objectCacheId })).pipe(
    Effect.map((list) => list.data?.find((b) => String(b.id) === id)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** An object cache and one extra bucket on it. */
const withBucket = (
  suffix: string,
  props: Omit<BetterStack.Cloud.ObjectCacheBucketProps, "objectCacheId">,
) =>
  Effect.gen(function* () {
    const cache = yield* BetterStack.Cloud.ObjectCache("Cache", {
      ...team,
      name: name(`ocb-${suffix}`),
      type: "OP100",
      buckets: [{ originEndpoint: endpoint, originBucket: bucket, ...keys }],
    });
    const extra = yield* BetterStack.Cloud.ObjectCacheBucket("Bucket", {
      objectCacheId: cache.id,
      ...props,
    });
    return { cache, extra };
  });

run(
  "create, no-op with write-only keys, update keys in place, list, lookup, replace and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const base = {
        name: "media",
        originEndpoint: endpoint,
        originBucket: bucket,
        originPrefix: "media/",
        ...keys,
      };

      // Create, with the parent's id
      const created = yield* stack.deploy(withBucket("main", base));
      expect(created.extra.id).toEqual(expect.any(String));
      expect(created.extra.objectCacheId).toEqual(created.cache.id);
      expect(created.extra.name).toEqual("media");
      expect(created.extra.originPrefix).toEqual("media/");
      // The keys are never returned
      expect(created.extra).not.toHaveProperty("originSecretAccessKey");
      expect((yield* getBucket(created.cache.id, created.extra.id))?.originBucket).toEqual(bucket);

      // No-op redeploy: the write-only keys don't cause a write
      const before = writes();
      yield* stack.deploy(withBucket("main", base));
      expect(writes()).toEqual(before);

      // Rotate the secret and change the region, in place
      const mark = mode === "offline" ? mock.mark() : 0;
      const rotated = yield* stack.deploy(
        withBucket("main", {
          ...base,
          originRegion: "eu-central-1",
          originSecretAccessKey: Redacted.make(`${secret}-rotated`),
        }),
      );
      expect(rotated.extra.id).toEqual(created.extra.id);
      expect((yield* getBucket(created.cache.id, created.extra.id))?.originRegion).toEqual(
        "eu-central-1",
      );
      if (mode === "offline") {
        const patches = mock.requests({ operationId: "update_object_cache_bucket", since: mark });
        expect(patches.map((r) => r.body)).toEqual([
          { origin_region: "eu-central-1", origin_secret_access_key: `${secret}-rotated` },
        ]);
        expect(patches[0]!.path).toEqual(
          `/v1/object-proxies/${created.cache.id}/buckets/${created.extra.id}`,
        );
      }

      // list (per cache) and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.ObjectCacheBucket);
      const mine = (yield* provider.list()).find((b) => b.id === created.extra.id);
      expect(mine?.objectCacheId).toEqual(created.cache.id);
      const found = yield* provider.lookup!({
        objectCacheId: created.cache.id,
        id: created.extra.id,
      });
      expect(found?.originRegion).toEqual("eu-central-1");

      // Replace via a create-only field: new id, the old bucket is gone
      const replaced = yield* stack.deploy(
        withBucket("main", { ...base, name: "media-2", originPrefix: "media-2/" }),
      );
      expect(replaced.extra.id).not.toEqual(created.extra.id);
      expect(replaced.extra.originPrefix).toEqual("media-2/");
      expect(yield* getBucket(created.cache.id, created.extra.id)).toBeUndefined();

      // Delete
      yield* stack.destroy();
      expect(yield* getBucket(created.cache.id, replaced.extra.id)).toBeUndefined();
    }),
  options,
);

run(
  "a bucket deleted out of band is created again; it is gone with its object cache",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const base = { name: "oob", originEndpoint: endpoint, originBucket: bucket, ...keys };
      const first = yield* stack.deploy(withBucket("oob", base));
      yield* sdk(
        Cloud.deleteObjectCacheBucket({ objectCacheId: first.cache.id, id: first.extra.id }),
      );
      const again = yield* stack.deploy(withBucket("oob", { ...base, originRegion: "auto" }));
      expect(again.extra.id).not.toEqual(first.extra.id);
      expect((yield* getBucket(first.cache.id, again.extra.id))?.originRegion).toEqual("auto");

      yield* sdk(Cloud.deleteObjectCache({ id: again.cache.id }));
      const provider = yield* Provider.findProvider(BetterStack.Cloud.ObjectCacheBucket);
      expect(
        yield* provider.lookup!({ objectCacheId: again.cache.id, id: again.extra.id }),
      ).toBeUndefined();
      yield* stack.destroy();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloudBillable)(
  "an existing bucket with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const cacheOnly = BetterStack.Cloud.ObjectCache("Cache", {
        ...team,
        name: name("ocb-adopt"),
        type: "OP100",
        buckets: [{ originEndpoint: endpoint, originBucket: bucket, ...keys }],
      });
      const cache = yield* stack.deploy(cacheOnly);
      const outside = yield* sdk(
        Cloud.createObjectCacheBucket({
          objectCacheId: cache.id,
          name: "adopted",
          originEndpoint: endpoint,
          originBucket: bucket,
          ...keys,
        }),
      );
      const adopted = yield* stack.deploy(
        Effect.gen(function* () {
          const parent = yield* cacheOnly;
          return yield* BetterStack.Cloud.ObjectCacheBucket("Bucket", {
            objectCacheId: parent.id,
            name: "adopted",
            originEndpoint: endpoint,
            originBucket: bucket,
            originRegion: "auto",
            ...keys,
          });
        }),
      );
      expect(adopted.id).toEqual(String(outside.id));
      expect((yield* getBucket(cache.id, adopted.id))?.originRegion).toEqual("auto");
      yield* stack.destroy();
      expect(yield* getBucket(cache.id, adopted.id)).toBeUndefined();
    }),
  options,
);

run(
  "a rejected create fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The bucket name must be 3-63 lowercase characters; the manual spec can't say so.
      if (mode === "offline") {
        mock.failNext({ operationId: "create_object_cache_bucket" }, { status: 422 });
      }
      const error = yield* Effect.flip(
        stack.deploy(
          withBucket("bad", {
            name: "No",
            originEndpoint: endpoint,
            originBucket: bucket,
            ...keys,
          }),
        ),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

// ---------------------------------------------------------------------------
// Credentials: the connection attributes from the credentials endpoint
// ---------------------------------------------------------------------------

/** A secret as the SDK answers it (`Redacted` or a string), in clear, for comparison only. */
const credsReveal = (value: unknown): unknown =>
  CredsRedacted.isRedacted(value) ? CredsRedacted.value(value) : value;

/** A stack holding the resource under test, logical id `Creds` (with its parent, if any). */
const credsStack = (suffix: string, extra: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const cache = yield* BetterStack.Cloud.ObjectCache("CredsCache", {
      ...team,
      name: name(`ocb-creds-${suffix}`),
      type: "OP100",
      buckets: [{ originEndpoint: endpoint, originBucket: bucket, ...keys }],
    });
    return yield* BetterStack.Cloud.ObjectCacheBucket("Creds", {
      objectCacheId: cache.id,
      name: "creds",
      originEndpoint: endpoint,
      originBucket: bucket,
      ...keys,
      ...extra,
    });
  });

/** The live credentials of `target`, through the SDK. */
const credsOf = (target: any) =>
  sdk(Cloud.credentialsObjectCacheBucket({ objectCacheId: target.objectCacheId, id: target.id }));

/** The secret attributes and the credentials member each one carries. */
const credsSecrets = (attrs: any, live: any): ReadonlyArray<[string, unknown, unknown]> => [
  ["secretAccessKey", attrs.secretAccessKey, live.secretAccessKey],
  ["accessKeyId", attrs.accessKeyId, live.accessKeyId],
];

/** The plain attributes and the credentials member each one carries. */
const credsPlain = (attrs: any, live: any): ReadonlyArray<[string, unknown, unknown]> => [
  ["endpointUrls", attrs.endpointUrls, live.endpoints],
];

/** Write requests against the object since `mark` (offline only). */
const credsCalls = (account: { mock: typeof mock }, path: string, mark: number) =>
  account.mock
    .requests({ since: mark, writes: true })
    .filter((r) => r.path === path || r.path.startsWith(`${path}/`))
    .map((r) => r.operationId);

run(
  "credentials: attributes match the API after create, secrets Redacted and never serialized",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(credsStack("attrs"));
      const live = yield* credsOf(created);
      const json = JSON.stringify(created);
      for (const [key, attr, value] of credsSecrets(created, live)) {
        // Present, Redacted, the API's value, and nowhere in the serialized attributes.
        expect([key, CredsRedacted.isRedacted(attr)]).toEqual([key, true]);
        expect([key, credsReveal(attr)]).toEqual([key, credsReveal(value)]);
        expect(String(credsReveal(value)).length).toBeGreaterThan(0);
        expect(json).not.toContain(String(credsReveal(value)));
        expect(String(attr)).not.toContain(String(credsReveal(value)));
      }
      for (const [key, attr, value] of credsPlain(created, live)) {
        expect([key, attr]).toEqual([key, value]);
      }
      // A redeploy with the same props makes no write and plans nothing.
      const mark = mode === "offline" ? mock.mark() : 0;
      const again = yield* stack.deploy(credsStack("attrs"));
      if (mode === "offline") {
        expect(mock.requests({ since: mark, writes: true })).toEqual([]);
      }
      // The secrets survive the state round trip still Redacted.
      for (const [key, attr] of credsSecrets(again, live)) {
        expect([key, CredsRedacted.isRedacted(attr)]).toEqual([key, true]);
      }
      const plan = yield* stack.plan(credsStack("attrs"));
      expect((plan.resources as Record<string, { action?: string }>).Creds?.action).toEqual("noop");
      yield* stack.destroy();
    }),
  options,
);

run(
  "credentials: a rotation made elsewhere is read on the next deploy, without a replace",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(credsStack("elsewhere"));
      const before = credsReveal(credsSecrets(created, {})[0]![1]);
      // Rotated in the console / CLI: the props didn't change.
      yield* sdk(
        Cloud.rotateObjectCacheBucketCredentials({
          objectCacheId: created.objectCacheId,
          id: created.id,
        }),
      );
      const plan = yield* stack.plan(credsStack("elsewhere"));
      expect((plan.resources as Record<string, { action?: string }>).Creds?.action).toEqual(
        "update",
      );
      const mark = mode === "offline" ? mock.mark() : 0;
      const after = yield* stack.deploy(credsStack("elsewhere"));
      expect(after.id).toEqual(created.id);
      const live = yield* credsOf(after);
      const [, attr, value] = credsSecrets(after, live)[0]!;
      expect(credsReveal(attr)).toEqual(credsReveal(value));
      expect(credsReveal(attr)).not.toEqual(before);
      if (mode === "offline") {
        // Only reads: nothing created, deleted or rotated by the deploy.
        expect(mock.requests({ since: mark, writes: true })).toEqual([]);
      }
      expect(
        (
          (yield* stack.plan(credsStack("elsewhere"))).resources as Record<
            string,
            { action?: string }
          >
        ).Creds?.action,
      ).toEqual("noop");
      yield* stack.destroy();
    }),
  options,
);

run(
  "credentials: rotateCredentials rotates once per new value, never on create",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const mark = mode === "offline" ? mock.mark() : 0;
      const created = yield* stack.deploy(credsStack("keeper", { rotateCredentials: "v1" }));
      const path = `/v1/object-proxies/${created.objectCacheId}/buckets/${created.id}`;
      const rotations = () =>
        mode === "offline"
          ? credsCalls({ mock }, path, mark).filter(
              (op) => op === "rotate_object_cache_bucket_credentials",
            ).length
          : undefined;
      if (mode === "offline") expect(rotations()).toEqual(0);
      const first = credsReveal(credsSecrets(created, {})[0]![1]);
      const rotated = yield* stack.deploy(credsStack("keeper", { rotateCredentials: "v2" }));
      if (mode === "offline") expect(rotations()).toEqual(1);
      expect(rotated.id).toEqual(created.id);
      const live = yield* credsOf(rotated);
      const [, attr, value] = credsSecrets(rotated, live)[0]!;
      expect(credsReveal(attr)).toEqual(credsReveal(value));
      expect(credsReveal(attr)).not.toEqual(first);
      // Same value again, then the prop left out: no further rotation.
      yield* stack.deploy(credsStack("keeper", { rotateCredentials: "v2" }));
      yield* stack.deploy(credsStack("keeper"));
      if (mode === "offline") expect(rotations()).toEqual(1);
      yield* stack.destroy();
    }),
  options,
);

const credsBusy = credsAccount("creds-busy");
const credsBusyTest = Test.make({
  providers: credsBusy.providers().pipe(Layer.provide(waits)),
}).test;

credsBusyTest.provider.skipIf(mode !== "offline")(
  "credentials: a typed not-ready 409 is retried; a destroyed one is not; a read keeps the previous ones",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Not ready twice (`object_proxy_busy`), then served: the deploy succeeds.
      credsBusy.mock.failNext(
        { operationId: "credentials_object_cache_bucket" },
        {
          status: 409,
          body: { error: { code: "object_proxy_busy", message: "Not ready." } },
          times: 2,
        },
      );
      const created = yield* stack.deploy(credsStack("busy"));
      const path = `/v1/object-proxies/${created.objectCacheId}/buckets/${created.id}`;
      const fetches = () =>
        credsBusy.mock
          .requests({ operationId: "credentials_object_cache_bucket" })
          .filter((r) => r.path.startsWith(path)).length;
      expect(fetches()).toEqual(3);
      expect(CredsRedacted.isRedacted(credsSecrets(created, {})[0]![1])).toEqual(true);

      // A read while the credentials are refused (an object being destroyed) keeps the previous ones.
      credsBusy.mock.failNext(
        { operationId: "credentials_object_cache_bucket" },
        { status: 409, body: { error: { code: "object_proxy_destroyed", message: "Destroyed." } } },
      );
      const provider = yield* Provider.findProvider(BetterStack.Cloud.ObjectCacheBucket);
      const read = (yield* provider.read!({
        id: "Creds",
        instanceId: "creds",
        olds: {},
        output: created,
      } as any)) as any;
      expect(read?.id).toEqual(created.id);
      expect(credsReveal(credsSecrets(read, {})[0]![1])).toEqual(
        credsReveal(credsSecrets(created, {})[0]![1]),
      );

      // A deploy that needs them fails on `object_proxy_destroyed` at once (not retried).
      const before = fetches();
      credsBusy.mock.failNext(
        { operationId: "credentials_object_cache_bucket" },
        { status: 409, body: { error: { code: "object_proxy_destroyed", message: "Destroyed." } } },
      );
      const error = yield* Effect.flip(
        stack.deploy(credsStack("busy", { originRegion: "eu-west-1" })),
      );
      expect(error._tag).toEqual("ObjectProxyDestroyed");
      expect(fetches()).toEqual(before + 1);
      // Its message carries no secret.
      expect(String((error as { message?: string }).message)).not.toContain(
        String(credsReveal(credsSecrets(created, {})[0]![1])),
      );

      // Destroy needs no credentials: it succeeds while they are refused.
      credsBusy.mock.failNext(
        { operationId: "credentials_object_cache_bucket" },
        {
          status: 409,
          body: { error: { code: "object_proxy_destroyed", message: "Destroyed." } },
          times: 5,
        },
      );
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "state from 0.1.0-beta.1 (`objectProxyId`): upgraded by the next deploy, or destroyed as it is",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { name: "upgraded", originEndpoint: endpoint, originBucket: bucket, ...keys };
      const created = yield* stack.deploy(withBucket("upgrade", props));
      const row = { stack: stack.name, stage: stack.stage, fqn: "Bucket" };
      const saved = Effect.flatMap(State.State, (state) =>
        Effect.flatMap(state, (store) => store.get(row)),
      ).pipe(Effect.provide(stack.state));
      /** Save the bucket's state the way beta.1 did. */
      const downgrade = Effect.gen(function* () {
        const store = yield* yield* State.State;
        const { props: p, attr, ...rest } = (yield* store.get(row)) as any;
        const old = ({ objectCacheId, ...members }: any) => ({
          ...members,
          objectProxyId: objectCacheId,
        });
        yield* store.set({ ...row, value: { ...rest, props: old(p), attr: old(attr) } });
      }).pipe(Effect.provide(stack.state));

      yield* downgrade;
      expect(((yield* saved) as any).attr.objectCacheId).toBeUndefined();
      const before = writes();
      const plan = yield* stack.plan(withBucket("upgrade", props));
      expect(plan.resources.Bucket?.action).toEqual("update");
      const upgraded = yield* stack.deploy(withBucket("upgrade", props));
      expect(upgraded.extra.id).toEqual(created.extra.id);
      expect(upgraded.extra.objectCacheId).toEqual(created.cache.id);
      // Nothing about the bucket changed, so nothing is written to it.
      expect(writes()).toEqual(before);
      const state = (yield* saved) as any;
      expect(state.attr.objectCacheId).toEqual(created.cache.id);
      expect("objectProxyId" in state.attr).toBe(false);
      const again = yield* stack.plan(withBucket("upgrade", props));
      expect(again.resources.Bucket?.action).toEqual("noop");

      // A destroy straight after the upgrade finds the bucket too.
      yield* downgrade;
      yield* stack.destroy();
      expect(yield* getBucket(created.cache.id, created.extra.id)).toBeUndefined();
      expect(
        mock.requests({ operationId: "delete_object_cache_bucket" }).map((r) => r.path),
      ).toContain(`/v1/object-proxies/${created.cache.id}/buckets/${created.extra.id}`);
    }),
  options,
);

const credsNone = credsAccount("creds-none");
const credsNoneTest = Test.make({
  providers: credsNone.providers().pipe(Layer.provide(waits)),
}).test;

credsNoneTest.provider.skipIf(mode !== "offline")(
  "credentials: a bucket without keys of its own (no_credentials) has none; rotateCredentials creates them",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The API's answer for a bucket that has no scoped keys yet: not an error for the deploy.
      credsNone.mock.failNext(
        { operationId: "credentials_object_cache_bucket" },
        // The docs' 404 `no_credentials` (typed `NoCredentials`).
        { status: 404, body: { error: { code: "no_credentials", message: "No keys." } } },
      );
      const created = yield* stack.deploy(credsStack("none"));
      expect(created.accessKeyId).toBeUndefined();
      expect(created.secretAccessKey).toBeUndefined();
      expect(
        credsNone.mock.requests({ operationId: "credentials_object_cache_bucket" }).length,
      ).toEqual(1);
      // Asking for a rotation creates the bucket's keys; they become attributes.
      const keyed = yield* stack.deploy(credsStack("none", { rotateCredentials: "first" }));
      expect(
        credsNone.mock.requests({ operationId: "rotate_object_cache_bucket_credentials" }).length,
      ).toEqual(1);
      expect(CredsRedacted.isRedacted(keyed.secretAccessKey)).toEqual(true);
      const live = yield* credsNone.sdk(
        Cloud.credentialsObjectCacheBucket({ objectCacheId: keyed.objectCacheId, id: keyed.id }),
      );
      expect(credsReveal(keyed.secretAccessKey)).toEqual(credsReveal(live.secretAccessKey));
      yield* stack.destroy();
    }),
  options,
);
