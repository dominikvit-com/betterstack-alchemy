import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as CredsRedacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, forFile, mock, mode, name, providers, sdk } from "../support/index.ts";
import { isolated as credsAccount } from "../support/index.ts";

// Offline, the mock settles a wait after a poll or two: poll it every few
// milliseconds, and give up after two seconds (the WaitTimeout case).
const waits =
  mode === "offline"
    ? Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } })
    : Layer.empty;
const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });
const adopting = Test.make({ providers: providers().pipe(Layer.provide(waits)), adopt: true });

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 3_600_000 : 60_000,
  // The tests steer shared mock knobs (polls, injected answers): one at a time.
  exclusive: "w3-object-cache",
};
// Object caches bill: live only behind BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(!enabled.cloudBillable);
const offline = test.provider.skipIf(mode !== "offline");

const team = mode === "offline" ? { teamId: "t1" } : {};

/**
 * The origin bucket. Live runs need a real S3-compatible bucket and keys
 * (`BETTERSTACK_TEST_S3_*`); offline, any values do.
 */
const origin = {
  originEndpoint: process.env.BETTERSTACK_TEST_S3_ENDPOINT ?? "https://s3.us-west-2.amazonaws.com",
  originBucket: process.env.BETTERSTACK_TEST_S3_BUCKET ?? "alchemy-test-origin",
  originRegion: process.env.BETTERSTACK_TEST_S3_REGION ?? "us-west-2",
  originAccessKeyId: Redacted.make(process.env.BETTERSTACK_TEST_S3_ACCESS_KEY_ID ?? "AKIAEXAMPLE"),
  originSecretAccessKey: Redacted.make(process.env.BETTERSTACK_TEST_S3_SECRET ?? "secret-example"),
};

/** Restore polls from a finalizer, which runs with no test-file frame on the stack. */
const restorePolls = (operationId: string) =>
  Effect.sync(() => forFile(import.meta.path).mock.setPolls({ [operationId]: 1 }));

/** The object cache as the API answers it, or `undefined` once it is gone (404 or `destroyed`). */
const getCache = (id: string) =>
  sdk(Cloud.getObjectCache({ id })).pipe(
    Effect.map((cache) => (cache.status === "destroyed" ? undefined : cache)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create (waited until running), no-op, update, buckets ignored, rescale, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const start = mode === "offline" ? mock.mark() : 0;
      if (mode === "offline") mock.setPolls({ create_object_cache: 2, rescale_object_cache: 2 });
      const cacheName = name("object-cache");
      const props = { ...team, name: cacheName, type: "OP100", buckets: [origin] };

      // Create: the API answers `provisioning`; the deploy returns once it is `running`.
      const created = yield* stack.deploy(BetterStack.Cloud.ObjectCache("Cache", props));
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(cacheName);
      expect(created.type).toEqual("OP100");
      expect(created.status).toEqual("running");
      if (mode === "offline") {
        const [create] = mock.requests({ operationId: "create_object_cache", since: start });
        const body = create!.body as { buckets: Array<Record<string, unknown>> };
        // The keys reach the API revealed, inside the create only.
        expect(body.buckets[0]!.origin_secret_access_key).toEqual("secret-example");
        expect(body.buckets[0]!.origin_bucket).toEqual("alchemy-test-origin");
        expect(
          mock.requests({ operationId: "get_object_cache", since: start }).length,
        ).toBeGreaterThanOrEqual(3);
      }
      expect((yield* getCache(created.id))?.status).toEqual("running");

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(BetterStack.Cloud.ObjectCache("Cache", props));
      expect(writes()).toEqual(before);

      // Update in place
      const tuned = {
        ...props,
        cacheTtlSeconds: 600,
        evictionPolicy: "least_recently_used" as const,
      };
      const updated = yield* stack.deploy(BetterStack.Cloud.ObjectCache("Cache", tuned));
      expect(updated.id).toEqual(created.id);
      const live = yield* getCache(created.id);
      expect(live?.cacheTtlSeconds).toEqual(600);
      expect(live?.evictionPolicy).toEqual("least_recently_used");

      // `buckets` is create-only without a replace: a change writes nothing
      const quiet = writes();
      const same = yield* stack.deploy(
        BetterStack.Cloud.ObjectCache("Cache", {
          ...tuned,
          buckets: [{ ...origin, originBucket: "another-bucket" }],
        }),
      );
      expect(same.id).toEqual(created.id);
      expect(writes()).toEqual(quiet);

      // Rescale in place, waited on until running with the new type
      const rescaled = yield* stack.deploy(
        BetterStack.Cloud.ObjectCache("Cache", { ...tuned, type: "OP200" }),
      );
      expect(rescaled.id).toEqual(created.id);
      expect(rescaled.type).toEqual("OP200");
      expect(rescaled.status).toEqual("running");
      if (mode === "offline") {
        expect(
          mock.requests({ operationId: "rescale_object_cache", since: start }).map((r) => r.body),
        ).toEqual([{ type: "OP200" }]);
      }

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.ObjectCache);
      expect((yield* provider.list()).map((cache) => cache.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.type).toEqual("OP200");

      // Delete: the API keeps answering `destroyed`, which reads as gone
      if (mode === "offline") mock.setPolls({ create_object_cache: 1, rescale_object_cache: 1 });
      yield* stack.destroy();
      expect(yield* getCache(created.id)).toBeUndefined();
      expect(yield* provider.lookup!({ id: created.id })).toBeUndefined();
    }),
  options,
);

run(
  "networks attach in place; the write-only firewall is remembered and swapped detach-first",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const net = String(
        (yield* sdk(
          Cloud.createNetwork({
            ...team,
            name: name("object-cache-net"),
            ipPrefix: "10.91.0.0",
            ipPrefixLength: 24,
          } as Cloud.CreateNetworkRequest),
        )).id,
      );
      const firewall = (suffix: string) =>
        sdk(
          Cloud.createFirewall({
            ...team,
            name: name(`object-cache-${suffix}`),
          } as Cloud.CreateFirewallRequest),
        ).pipe(Effect.map((f) => String(f.id)));
      const fwA = yield* firewall("fw-a");
      const fwB = yield* firewall("fw-b");
      const props = {
        ...team,
        name: name("object-cache-attach"),
        type: "OP100",
        buckets: [origin],
      };

      const created = yield* stack.deploy(
        BetterStack.Cloud.ObjectCache("Cache", { ...props, firewallIds: [fwA] }),
      );
      // Never returned by the API, kept from the config
      expect(created.firewallIds).toEqual([fwA]);
      expect((yield* sdk(Cloud.getObjectCache({ id: created.id }))).networkIds ?? []).toEqual([]);

      const mark = mode === "offline" ? mock.mark() : 0;
      const changed = yield* stack.deploy(
        BetterStack.Cloud.ObjectCache("Cache", { ...props, networkIds: [net], firewallIds: [fwB] }),
      );
      expect(changed.id).toEqual(created.id);
      expect(changed.networkIds).toEqual([net]);
      expect(changed.firewallIds).toEqual([fwB]);
      expect((yield* getCache(created.id))?.networkIds).toEqual([net]);
      if (mode === "offline") {
        const at = `/v1/object-proxies/${created.id}`;
        expect(
          mock
            .requests({ since: mark })
            .filter((r) => /_object_cache_(network|firewall)$/.test(r.operationId ?? ""))
            .map((r) => `${r.method} ${r.path}${r.body ? ` ${JSON.stringify(r.body)}` : ""}`),
        ).toEqual([
          `POST ${at}/networks {"network_id":"${net}"}`,
          `DELETE ${at}/firewalls/${fwA}`,
          `POST ${at}/firewalls {"firewall_id":"${fwB}"}`,
        ]);
      }

      // No-op: the write-only firewall causes no diff
      const before = writes();
      yield* stack.deploy(
        BetterStack.Cloud.ObjectCache("Cache", { ...props, networkIds: [net], firewallIds: [fwB] }),
      );
      expect(writes()).toEqual(before);

      yield* stack.destroy();
      expect(yield* getCache(created.id)).toBeUndefined();
      yield* sdk(Cloud.deleteNetwork({ id: net }));
      for (const id of [fwA, fwB]) yield* sdk(Cloud.deleteFirewall({ id }));
    }),
  options,
);

run(
  "a create-only field (publicIpv4) replaces the object cache",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { ...team, name: name("object-cache-ipv4"), type: "OP100", buckets: [origin] };
      const first = yield* stack.deploy(
        BetterStack.Cloud.ObjectCache("Cache", { ...props, publicIpv4: false }),
      );
      const second = yield* stack.deploy(
        BetterStack.Cloud.ObjectCache("Cache", { ...props, publicIpv4: true }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.publicIpv4).toEqual(true);
      expect(yield* getCache(first.id)).toBeUndefined();
      yield* stack.destroy();
      expect(yield* getCache(second.id)).toBeUndefined();
    }),
  options,
);

run(
  "an object cache deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { ...team, name: name("object-cache-oob"), type: "OP100", buckets: [origin] };
      const first = yield* stack.deploy(BetterStack.Cloud.ObjectCache("Cache", props));
      yield* sdk(Cloud.deleteObjectCache({ id: first.id }));
      // The delete is asynchronous (202): reads until it answers `destroyed` (or 404).
      yield* sdk(Cloud.getObjectCache({ id: first.id })).pipe(
        Effect.repeat({ until: (o) => o.status === "destroyed", times: 5 }),
        Effect.catchTag("NotFound", () => Effect.void),
      );
      const again = yield* stack.deploy(
        BetterStack.Cloud.ObjectCache("Cache", { ...props, cacheTtlSeconds: 120 }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getCache(again.id))?.cacheTtlSeconds).toEqual(120);
      yield* stack.destroy();
      expect(yield* getCache(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloudBillable)(
  "an existing object cache with the same name and type is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const cacheName = name("object-cache-adopt");
      const outside = yield* sdk(
        Cloud.createObjectCache({
          ...team,
          name: cacheName,
          type: "OP100",
          buckets: [origin],
        } as Cloud.CreateObjectCacheRequest),
      );
      const id = String(outside.id);
      const props = { ...team, name: cacheName, type: "OP100", buckets: [origin] };
      const adopted = yield* stack.deploy(BetterStack.Cloud.ObjectCache("Cache", props));
      expect(adopted.id).toEqual(id);
      yield* stack.deploy(BetterStack.Cloud.ObjectCache("Cache", { ...props, fsync: true }));
      expect((yield* getCache(id))?.fsync).toEqual(true);
      yield* stack.destroy();
      expect(yield* getCache(id)).toBeUndefined();
    }),
  options,
);

run(
  "a rejected create fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // An origin endpoint must be https with a hostname; the manual spec can't say so.
      if (mode === "offline")
        mock.failNext({ operationId: "create_object_cache" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.ObjectCache("Bad", {
            ...team,
            name: name("object-cache-bad"),
            type: "OP100",
            buckets: [{ ...origin, originEndpoint: "http://10.0.0.1" }],
          }),
        ),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "a create that ends degraded stops with WaitFailed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      mock.setPolls({ create_object_cache: 5 });
      mock.failNext(
        { operationId: "get_object_cache" },
        { status: 200, body: { id: 1, name: "c", type: "OP100", status: "degraded" } },
      );
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.ObjectCache("Degraded", {
            ...team,
            name: name("object-cache-degraded"),
            type: "OP100",
            buckets: [origin],
          }),
        ),
      ).pipe(Effect.ensuring(restorePolls("create_object_cache")));
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { phase?: string }).phase).toEqual("create");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "a create still provisioning after the budget fails with WaitTimeout",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      mock.setPolls({ create_object_cache: 1_000_000 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.ObjectCache("Slow", {
            ...team,
            name: name("object-cache-slow"),
            type: "OP100",
            buckets: [origin],
          }),
        ),
      ).pipe(Effect.ensuring(restorePolls("create_object_cache")));
      expect(error._tag).toEqual("WaitTimeout");
      expect((error as { last?: { status?: string } }).last?.status).toEqual("provisioning");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "a rescale that fails stops with WaitFailed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = {
        ...team,
        name: name("object-cache-rescale-fail"),
        type: "OP100",
        buckets: [origin],
      };
      const created = yield* stack.deploy(BetterStack.Cloud.ObjectCache("Cache", props));
      // The read before the rescale answers `running` on OP100; the poll after it `failed`.
      mock.failNext(
        { operationId: "get_object_cache" },
        { status: 200, body: { id: created.id, status: "running", type: "OP100" } },
      );
      mock.failNext(
        { operationId: "get_object_cache" },
        { status: 200, body: { id: created.id, status: "failed", type: "OP100" } },
      );
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Cloud.ObjectCache("Cache", { ...props, type: "OP200" })),
      );
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { phase?: string }).phase).toEqual("rescale");
      yield* stack.destroy();
    }),
  options,
);

/**
 * The JSDoc examples of `ObjectCache` and `ObjectCacheBucket`, verbatim, so
 * they type-check. They omit `teamId` (the live API takes the token's team),
 * which the offline mock requires, so they are compiled here and exercised
 * by the cases above with `...team`.
 */
export const documented = (bucket: BetterStack.Cloud.ObjectCacheBucketSpec) =>
  Effect.gen(function* () {
    {
      const cache = yield* BetterStack.Cloud.ObjectCache("assets", {
        type: "OP100",
        buckets: [
          {
            originEndpoint: "https://s3.us-west-2.amazonaws.com",
            originBucket: "my-assets",
            originRegion: "us-west-2",
            originAccessKeyId: Redacted.make(process.env.AWS_ACCESS_KEY_ID!),
            originSecretAccessKey: Redacted.make(process.env.AWS_SECRET_ACCESS_KEY!),
          },
        ],
        cacheTtlSeconds: 3600,
        publicAccess: true,
      });
      yield* BetterStack.Cloud.ObjectCacheBucket("media", {
        objectProxyId: cache.id,
        originEndpoint: "https://s3.us-west-2.amazonaws.com",
        originBucket: "my-media",
        originRegion: "us-west-2",
        originAccessKeyId: Redacted.make(process.env.AWS_ACCESS_KEY_ID!),
        originSecretAccessKey: Redacted.make(process.env.AWS_SECRET_ACCESS_KEY!),
      });
      yield* BetterStack.Cloud.ObjectCacheBucket("tenant-a", {
        objectProxyId: cache.id,
        name: "tenant-a",
        originEndpoint: "https://s3.us-west-2.amazonaws.com",
        originBucket: "my-media",
        originPrefix: "tenant-a/",
        originAccessKeyId: Redacted.make(process.env.AWS_ACCESS_KEY_ID!),
        originSecretAccessKey: Redacted.make(process.env.AWS_SECRET_ACCESS_KEY!),
      });
    }
    {
      const network = yield* BetterStack.Cloud.Network("private", {
        ipPrefix: "10.0.0.0",
        ipPrefixLength: 24,
      });
      const cache = yield* BetterStack.Cloud.ObjectCache("internal", {
        type: "OP100",
        buckets: [bucket],
        networkIds: [network.id],
        publicAccess: false,
      });
      const existing = BetterStack.Cloud.ObjectCache.lookup({ id: "42" });
      const existingBucket = BetterStack.Cloud.ObjectCacheBucket.lookup({
        objectProxyId: "42",
        id: "7",
      });
      return { cache, existing, existingBucket };
    }
  });

// ---------------------------------------------------------------------------
// Credentials: the connection attributes from the credentials endpoint
// ---------------------------------------------------------------------------

/** A secret as the SDK answers it (`Redacted` or a string), in clear, for comparison only. */
const credsReveal = (value: unknown): unknown =>
  CredsRedacted.isRedacted(value) ? CredsRedacted.value(value) : value;

/** A stack holding the resource under test, logical id `Creds` (with its parent, if any). */
const credsStack = (suffix: string, extra: Record<string, unknown> = {}) =>
  BetterStack.Cloud.ObjectCache("Creds", {
    ...team,
    name: name(`object-cache-creds-${suffix}`),
    type: "OP100",
    buckets: [origin],
    ...extra,
  });

/** The live credentials of `target`, through the SDK. */
const credsOf = (target: any) => sdk(Cloud.credentialsObjectCache({ id: target.id }));

/** The secret attributes and the credentials member each one carries. */
const credsSecrets = (attrs: any, live: any): ReadonlyArray<[string, unknown, unknown]> => [
  ["secretAccessKey", attrs.secretAccessKey, live.secretAccessKey],
  ["accessKeyId", attrs.accessKeyId, live.accessKeyId],
];

/** The plain attributes and the credentials member each one carries. */
const credsPlain = (attrs: any, live: any): ReadonlyArray<[string, unknown, unknown]> => [
  ["endpointUrls", attrs.endpointUrls, live.endpoints],
  [
    "endpoint",
    attrs.endpoint,
    live.endpoints?.find((url: string) => url.startsWith("https://")) ?? live.endpoints?.[0],
  ],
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
      yield* sdk(Cloud.rotateCredentialsObjectCache({ id: created.id }));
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
      const path = `/v1/object-proxies/${created.id}`;
      const rotations = () =>
        mode === "offline"
          ? credsCalls({ mock }, path, mark).filter(
              (op) => op === "rotate_credentials_object_cache",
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
        { operationId: "credentials_object_cache" },
        {
          status: 409,
          body: { error: { code: "object_proxy_busy", message: "Not ready." } },
          times: 2,
        },
      );
      const created = yield* stack.deploy(credsStack("busy"));
      const path = `/v1/object-proxies/${created.id}`;
      const fetches = () =>
        credsBusy.mock
          .requests({ operationId: "credentials_object_cache" })
          .filter((r) => r.path.startsWith(path)).length;
      expect(fetches()).toEqual(3);
      expect(CredsRedacted.isRedacted(credsSecrets(created, {})[0]![1])).toEqual(true);

      // A read while the credentials are refused (an object being destroyed) keeps the previous ones.
      credsBusy.mock.failNext(
        { operationId: "credentials_object_cache" },
        { status: 409, body: { error: { code: "object_proxy_destroyed", message: "Destroyed." } } },
      );
      const provider = yield* Provider.findProvider(BetterStack.Cloud.ObjectCache);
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
        { operationId: "credentials_object_cache" },
        { status: 409, body: { error: { code: "object_proxy_destroyed", message: "Destroyed." } } },
      );
      const error = yield* Effect.flip(
        stack.deploy(credsStack("busy", { metadata: { round: "2" } })),
      );
      expect(error._tag).toEqual("Conflict");
      expect(fetches()).toEqual(before + 1);
      // Its message carries no secret.
      expect(String((error as { message?: string }).message)).not.toContain(
        String(credsReveal(credsSecrets(created, {})[0]![1])),
      );

      // Destroy needs no credentials: it succeeds while they are refused.
      credsBusy.mock.failNext(
        { operationId: "credentials_object_cache" },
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
