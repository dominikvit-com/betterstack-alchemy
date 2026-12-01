import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as CredsRedacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import { withoutOwner } from "../../src/internal/ownership.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, isolated, mock, mode, name, providers, sdk } from "../support/index.ts";
import { isolated as credsAccount } from "../support/index.ts";

// Offline, the mock settles a wait after one poll: poll it every few
// milliseconds, and give up after two seconds.
const waits =
  mode === "offline"
    ? Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } })
    : Layer.empty;
const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });
const adopting = Test.make({ providers: providers().pipe(Layer.provide(waits)), adopt: true });
/** An account of its own for the test that turns `setPolls`: tests in a file run concurrently. */
const slow = isolated("slow");
const slowTest = Test.make({ providers: slow.providers().pipe(Layer.provide(waits)) }).test;

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 3_600_000 : 60_000,
};
// Managed databases bill: live only behind BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(!enabled.cloudBillable);
const offline = test.provider.skipIf(mode !== "offline");

const team = mode === "offline" ? { teamId: "t1" } : {};

/** The instance as the API answers it, or `undefined` once it is gone (404 or `destroyed`). */
const getValkey = (id: string) =>
  sdk(Cloud.getValkey({ id })).pipe(
    Effect.map((db) => (db.status === "destroyed" ? undefined : db)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;
/** The write requests sent for instance `id` since `mark` (offline only). */
const actions = (id: string, mark: number) =>
  mock
    .requests({ since: mark, writes: true })
    .filter((r) => r.path.startsWith(`/v1/valkey/${id}/`))
    .map((r) => [r.method, r.path, r.body]);

run(
  "create (waited until running), no-op, update, rescale, upgrade, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const dbName = name("valkey");
      const props = {
        ...team,
        name: dbName,
        type: "VK1",
        engineVersion: "8.0",
        persistence: "rdb",
      };

      const created = yield* stack.deploy(BetterStack.Cloud.Valkey("Db", props));
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(dbName);
      expect(created.status).toEqual("running");
      expect(created.type).toEqual("VK1");
      expect(created.host).toEqual(expect.any(String));
      expect(created.port).toEqual(expect.any(Number));
      if (mode === "offline") {
        // The wait polled through the in-progress state.
        expect(mock.requests({ operationId: "get_valkey" }).length).toBeGreaterThanOrEqual(2);
      }
      expect((yield* getValkey(created.id))?.status).toEqual("running");

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(BetterStack.Cloud.Valkey("Db", props));
      expect(writes()).toEqual(before);

      // Update in place
      const updated = yield* stack.deploy(
        BetterStack.Cloud.Valkey("Db", {
          ...props,
          evictionPolicy: "allkeys-lru",
          replicaCount: 1,
        }),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getValkey(created.id);
      expect(live?.evictionPolicy).toEqual("allkeys-lru");
      expect(live?.replicaCount).toEqual(1);

      // Rescale and upgrade in place, each waited on until running with the new value
      const mark = mode === "offline" ? mock.mark() : 0;
      const changed = yield* stack.deploy(
        BetterStack.Cloud.Valkey("Db", {
          ...props,
          evictionPolicy: "allkeys-lru",
          replicaCount: 1,
          type: "VK2",
          engineVersion: "8.1",
        }),
      );
      expect(changed.id).toEqual(created.id);
      expect(changed.type).toEqual("VK2");
      expect(changed.engineVersion).toEqual("8.1");
      expect(changed.status).toEqual("running");
      expect((yield* getValkey(created.id))?.type).toEqual("VK2");
      if (mode === "offline") {
        expect(actions(created.id, mark)).toEqual([
          ["POST", `/v1/valkey/${created.id}/rescale`, { type: "VK2" }],
          ["POST", `/v1/valkey/${created.id}/upgrade`, { engine_version: "8.1" }],
        ]);
      }

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.Valkey);
      expect((yield* provider.list()).map((db) => db.id)).toContain(created.id);
      const found = yield* provider.lookup!({ id: created.id });
      expect(found?.type).toEqual("VK2");
      expect(found?.host).toEqual(changed.host);

      // Delete
      yield* stack.destroy();
      expect(yield* getValkey(created.id)).toBeUndefined();
    }),
  options,
);

offline(
  "a new teamId replaces the instance (the explicit name is freed first)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { name: name("valkey-team"), type: "VK1" };
      const first = yield* stack.deploy(BetterStack.Cloud.Valkey("Db", { ...props, teamId: "t1" }));
      const mark = mock.mark();
      const second = yield* stack.deploy(
        BetterStack.Cloud.Valkey("Db", { ...props, teamId: "t2" }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.teamId).toEqual("t2");
      expect(yield* getValkey(first.id)).toBeUndefined();
      // Delete first: the name is unique among live instances.
      expect(
        mock
          .requests({ since: mark, writes: true })
          .map((r) => r.operationId)
          .filter((op) => op === "delete_valkey" || op === "create_valkey"),
      ).toEqual(["delete_valkey", "create_valkey"]);
      yield* stack.destroy();
      expect(yield* getValkey(second.id)).toBeUndefined();
    }),
  options,
);

run(
  "networks and firewalls are attached and detached in place",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const network = yield* sdk(
        Cloud.createNetwork({
          ...team,
          name: name("valkey-net"),
          ipPrefix: "10.84.0.0",
          ipPrefixLength: 24,
        } as Cloud.CreateNetworkRequest),
      );
      const firewall = yield* sdk(Cloud.createFirewall({ ...team, name: name("valkey-fw") }));
      const [netId, fwId] = [String(network.id), String(firewall.id)];
      const base = { ...team, name: name("valkey-net"), type: "VK1" };

      const created = yield* stack.deploy(BetterStack.Cloud.Valkey("Db", base));
      const mark = mode === "offline" ? mock.mark() : 0;
      const attached = yield* stack.deploy(
        BetterStack.Cloud.Valkey("Db", { ...base, networkIds: [netId], firewallIds: [fwId] }),
      );
      expect(attached.id).toEqual(created.id);
      expect(attached.networkIds).toEqual([netId]);
      expect(attached.firewallIds).toEqual([fwId]);

      const detached = mode === "offline" ? mock.mark() : 0;
      yield* stack.deploy(
        BetterStack.Cloud.Valkey("Db", { ...base, networkIds: [], firewallIds: [] }),
      );
      if (mode === "offline") {
        expect(actions(created.id, mark).slice(0, 2)).toEqual([
          ["POST", `/v1/valkey/${created.id}/networks`, { network_id: netId }],
          ["POST", `/v1/valkey/${created.id}/firewalls`, { firewall_id: fwId }],
        ]);
        expect(actions(created.id, detached)).toEqual([
          ["DELETE", `/v1/valkey/${created.id}/networks/${netId}`, undefined],
          ["DELETE", `/v1/valkey/${created.id}/firewalls/${fwId}`, undefined],
        ]);
      }
      {
        const after = yield* getValkey(created.id);
        expect(after?.networkIds ?? []).toEqual([]);
        expect(after?.firewallIds ?? []).toEqual([]);
      }

      yield* stack.destroy();
      expect(yield* getValkey(created.id)).toBeUndefined();
      yield* sdk(Cloud.deleteNetwork({ id: netId }));
      yield* sdk(Cloud.deleteFirewall({ id: fwId }));
    }),
  options,
);

run(
  "an instance deleted out of band (still answering `destroyed`) is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { ...team, name: name("valkey-oob"), type: "VK1" };
      const first = yield* stack.deploy(BetterStack.Cloud.Valkey("Db", props));
      yield* sdk(Cloud.deleteValkey({ id: first.id }));
      if (mode === "offline") {
        // The delete is asynchronous (202): a few reads, then it answers `destroyed`.
        const settled = yield* sdk(Cloud.getValkey({ id: first.id })).pipe(
          Effect.repeat({ until: (db) => db.status === "destroyed", times: 5 }),
        );
        expect(settled.status).toEqual("destroyed");
      }
      // A changed prop makes the deploy reconcile (a no-op diff never reads).
      const again = yield* stack.deploy(
        BetterStack.Cloud.Valkey("Db", { ...props, metadata: { round: "2" } }),
      );
      expect(again.id).not.toEqual(first.id);
      expect(again.status).toEqual("running");
      yield* stack.destroy();
      expect(yield* getValkey(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloudBillable)(
  "an existing instance with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const dbName = name("valkey-adopt");
      const outside = yield* sdk(
        Cloud.createValkey({ ...team, name: dbName, type: "VK1" } as Cloud.CreateValkeyRequest),
      );
      const id = String(outside.id);
      const mark = mode === "offline" ? mock.mark() : 0;
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.Valkey("Db", {
          ...team,
          name: dbName,
          type: "VK1",
          metadata: { owner: "stack" },
        }),
      );
      expect(adopted.id).toEqual(id);
      expect(withoutOwner((yield* getValkey(id))?.metadata)).toEqual({ owner: "stack" });
      if (mode === "offline") {
        // Already on VK1: adopting it rescales nothing.
        expect(mock.requests({ operationId: "rescale_valkey", since: mark })).toEqual([]);
      }
      yield* stack.destroy();
      expect(yield* getValkey(id)).toBeUndefined();
    }),
  options,
);

run(
  "a rejected create fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The spec carries no list of types, so offline the mock is told to refuse it.
      if (mode === "offline") mock.failNext({ operationId: "create_valkey" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.Valkey("Bad", { ...team, name: name("valkey-bad"), type: "NOPE" }),
        ),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "a create that ends `degraded` fails with WaitFailed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      mock.failNext(
        { operationId: "get_valkey" },
        { status: 200, body: { id: "1", status: "degraded", status_message: "a member is down" } },
      );
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.Valkey("Failed", { ...team, name: name("valkey-failed"), type: "VK1" }),
        ),
      );
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { phase?: string }).phase).toEqual("create");
      yield* stack.destroy();
    }),
  options,
);

slowTest.provider.skipIf(mode !== "offline")(
  "a create still provisioning after the budget fails with WaitTimeout",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      slow.mock.setPolls({ create_valkey: 1_000_000 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.Valkey("Slow", { ...team, name: name("valkey-slow"), type: "VK1" }),
        ),
      );
      expect(error._tag).toEqual("WaitTimeout");
      expect((error as { last?: { status?: string } }).last?.status).toEqual("provisioning");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "an upgrade that settles on the old version fails with WaitFailed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = {
        ...team,
        name: name("valkey-upgrade-fail"),
        type: "VK1",
        engineVersion: "8.0",
      };
      const created = yield* stack.deploy(BetterStack.Cloud.Valkey("Db", props));
      // Every read of this instance answers `running` on 8.0: the upgrade settled without effect.
      mock.failNext(
        { operationId: "get_valkey", path: new RegExp(`^/v1/valkey/${created.id}$`) },
        {
          status: 200,
          body: { id: created.id, status: "running", engine_version: "8.0" },
          times: 20,
        },
      );
      const mark = mock.mark();
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Cloud.Valkey("Db", { ...props, engineVersion: "8.1" })),
      );
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { phase?: string }).phase).toEqual("engineVersion");
      expect(mock.requests({ operationId: "upgrade_valkey", since: mark })).toHaveLength(1);
      // Use up the injected answers left over, so destroy (which waits until the
      // instance is gone) reads the real instance.
      yield* sdk(Cloud.getValkey({ id: created.id })).pipe(
        Effect.repeat({ until: (db) => db.engineVersion === "8.1", times: 25 }),
      );
      yield* stack.destroy();
    }),
  options,
);

offline(
  "the documented examples deploy (instance on a network, snapshot schedule)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const out = yield* stack.deploy(
        Effect.gen(function* () {
          const network = yield* BetterStack.Cloud.Network("private", {
            ...team,
            ipPrefix: "10.0.2.0",
            ipPrefixLength: 24,
          });
          const db = yield* BetterStack.Cloud.Valkey("db", {
            ...team,
            type: "VK1",
            persistence: "none",
            evictionPolicy: "allkeys-lru",
            networkIds: [network.id],
          });
          const schedule = yield* BetterStack.Cloud.ValkeyScheduledSnapshot("daily", {
            valkeyId: db.id,
            frequency: "daily",
          });
          return { network, db, schedule };
        }),
      );
      expect(out.db.networkIds).toEqual([out.network.id]);
      expect(out.schedule.valkeyId).toEqual(out.db.id);
      yield* stack.destroy();
      expect(yield* getValkey(out.db.id)).toBeUndefined();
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
  BetterStack.Cloud.Valkey("Creds", {
    ...team,
    name: name(`valkey-creds-${suffix}`),
    type: "VK1",
    ...extra,
  });

/** The live credentials of `target`, through the SDK. */
const credsOf = (target: any) => sdk(Cloud.credentialsValkey({ id: target.id }));

/** The secret attributes and the credentials member each one carries. */
const credsSecrets = (attrs: any, live: any): ReadonlyArray<[string, unknown, unknown]> => [
  ["authToken", attrs.authToken, live.authToken],
  ["connectionUri", attrs.connectionUri, live.uri],
];

/** The plain attributes and the credentials member each one carries. */
const credsPlain = (attrs: any, live: any): ReadonlyArray<[string, unknown, unknown]> => [
  ["user", attrs.user, live.user],
  ["caCertificate", attrs.caCertificate, live.caCertificate ?? undefined],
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
      yield* sdk(Cloud.rotateCredentialsValkey({ id: created.id }));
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
      const path = `/v1/valkey/${created.id}`;
      const rotations = () =>
        mode === "offline"
          ? credsCalls({ mock }, path, mark).filter((op) => op === "rotate_credentials_valkey")
              .length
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
      // Not ready twice (`valkey_busy`), then served: the deploy succeeds.
      credsBusy.mock.failNext(
        { operationId: "credentials_valkey" },
        { status: 409, body: { error: { code: "valkey_busy", message: "Not ready." } }, times: 2 },
      );
      const created = yield* stack.deploy(credsStack("busy"));
      const path = `/v1/valkey/${created.id}`;
      const fetches = () =>
        credsBusy.mock
          .requests({ operationId: "credentials_valkey" })
          .filter((r) => r.path.startsWith(path)).length;
      expect(fetches()).toEqual(3);
      expect(CredsRedacted.isRedacted(credsSecrets(created, {})[0]![1])).toEqual(true);

      // A read while the credentials are refused (an object being destroyed) keeps the previous ones.
      credsBusy.mock.failNext(
        { operationId: "credentials_valkey" },
        { status: 409, body: { error: { code: "valkey_destroyed", message: "Destroyed." } } },
      );
      const provider = yield* Provider.findProvider(BetterStack.Cloud.Valkey);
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

      // A deploy that needs them fails on `valkey_destroyed` at once (not retried).
      const before = fetches();
      credsBusy.mock.failNext(
        { operationId: "credentials_valkey" },
        { status: 409, body: { error: { code: "valkey_destroyed", message: "Destroyed." } } },
      );
      const error = yield* Effect.flip(
        stack.deploy(credsStack("busy", { metadata: { round: "2" } })),
      );
      expect(error._tag).toEqual("ValkeyDestroyed");
      expect(fetches()).toEqual(before + 1);
      // Its message carries no secret.
      expect(String((error as { message?: string }).message)).not.toContain(
        String(credsReveal(credsSecrets(created, {})[0]![1])),
      );

      // Destroy needs no credentials: it succeeds while they are refused.
      credsBusy.mock.failNext(
        { operationId: "credentials_valkey" },
        {
          status: 409,
          body: { error: { code: "valkey_destroyed", message: "Destroyed." } },
          times: 5,
        },
      );
      yield* stack.destroy();
    }),
  options,
);

const gone = credsAccount("gone");
const goneTest = Test.make({ providers: gone.providers().pipe(Layer.provide(waits)) }).test;

goneTest.provider.skipIf(mode !== "offline")(
  "an instance already destroyed out of band is not deleted again: destroy succeeds",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(
        BetterStack.Cloud.Valkey("Gone", { ...team, name: name("valkey-gone"), type: "VK1" }),
      );
      yield* gone.sdk(Cloud.deleteValkey({ id: created.id }));
      // The delete is asynchronous (202): reads until it answers `destroyed` (or 404).
      yield* gone.sdk(Cloud.getValkey({ id: created.id })).pipe(
        Effect.repeat({ until: (o) => o.status === "destroyed", times: 5 }),
        Effect.catchTag("NotFound", () => Effect.void),
      );
      // Any delete now answers what the API answers for a destroyed object.
      gone.mock.failNext(
        { operationId: "delete_valkey" },
        {
          status: 409,
          body: { error: { code: "valkey_destroyed", message: "Already destroyed." } },
          times: 5,
        },
      );
      const mark = gone.mock.mark();
      yield* stack.destroy();
      const deletes = gone.mock
        .requests({ operationId: "delete_valkey", since: mark })
        .filter((r) => r.path.endsWith(`/${created.id}`));
      expect(deletes).toHaveLength(0);
    }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 30_000 },
);
