import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as CredsRedacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import { withoutOwner } from "../../src/internal/ownership.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, forFile, mock, mode, name, providers, sdk } from "../support/index.ts";
import { isolated as credsAccount } from "../support/index.ts";

/** Offline: poll every few milliseconds, give up after 2 seconds (the timeout cases rely on it). */
const waits =
  mode === "offline"
    ? Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } })
    : Layer.empty;

const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });
const adopting = Test.make({ providers: providers().pipe(Layer.provide(waits)), adopt: true });

/**
 * A mock account of its own, for a test that turns a knob (`setPolls`,
 * `failNext`): tests in one file run concurrently, and knobs are per account.
 */
const isolated = (tag: string) => {
  const bound = forFile(`${import.meta.path}.${tag}`);
  return {
    ...bound,
    test: Test.make({ providers: bound.providers().pipe(Layer.provide(waits)) }).test,
  };
};
const waitFailed = isolated("wait-failed");
const waitTimeout = isolated("wait-timeout");
const upgradeFails = isolated("upgrade-fails");
const rejected = isolated("rejected");

// Managed Kafka bills: live runs need BETTERSTACK_TEST_CLOUD_BILLABLE=1 (owner's go-ahead only).
const run = test.provider.skipIf(!enabled.cloudBillable);
const offline = test.provider.skipIf(mode !== "offline");
const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 3_600_000 : 60_000,
};
const unit = { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 };

// Cloud creates need a team. Live runs take it from the credentials; the mock's account is `t1`.
const team = mode === "offline" ? { teamId: "t1" } : {};

/** The cluster as the API answers it, `undefined` once it is gone (404 or `destroyed`). */
const getKafka = (id: string) =>
  sdk(Cloud.getKafka({ id })).pipe(
    Effect.map((kafka) => (kafka.status === "destroyed" ? undefined : kafka)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Write requests for one object: addressed by its id, or a create carrying its name (offline). */
const writes = (id: string, objectName: string) =>
  mode === "offline"
    ? mock
        .requests()
        .filter(
          (r) =>
            r.method !== "GET" &&
            (r.path.includes(`/${id}`) ||
              (r.body as { name?: unknown } | null)?.name === objectName),
        ).length
    : 0;

/** Requests to one operation on one cluster (offline only). */
const calls = (operationId: string, id: string, requests = mock.requests()) =>
  requests.filter((r) => r.operationId === operationId && r.path.includes(`/${id}`)).length;

run(
  "create, no-op, update, rescale, upgrade, networks and firewalls, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const kafkaName = name("kafka");
      const stackOf = (props: {
        type: string;
        engineVersion?: string;
        metadata?: Record<string, string>;
        publicAccess?: boolean;
        network: boolean;
        firewall: boolean;
      }) =>
        Effect.gen(function* () {
          const network = yield* BetterStack.Cloud.Network("Net", {
            ...team,
            ipPrefix: "10.83.0.0",
            ipPrefixLength: 24,
          });
          const firewall = yield* BetterStack.Cloud.Firewall("Fw", { ...team });
          return yield* BetterStack.Cloud.Kafka("Events", {
            ...team,
            name: kafkaName,
            type: props.type,
            brokerCount: 3,
            engineVersion: props.engineVersion,
            metadata: props.metadata,
            publicAccess: props.publicAccess,
            networkIds: props.network ? [network.id] : [],
            firewallIds: props.firewall ? [firewall.id] : [],
          });
        });

      // Create: blocks until running, with the connection details.
      const created = yield* stack.deploy(
        stackOf({ type: "KA1", engineVersion: "4.3", network: true, firewall: false }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.status).toEqual("running");
      expect(created.brokerCount).toEqual(3);
      expect(created.networkIds?.length).toEqual(1);
      expect(created.bootstrapServers).toEqual(created.endpoint?.bootstrapServers);
      expect(created.securityProtocol).toEqual(created.endpoint?.securityProtocol);
      expect(created.saslMechanism).toEqual(created.endpoint?.saslMechanism);
      expect(CredsRedacted.isRedacted(created.password)).toEqual(true);
      expect((yield* getKafka(created.id))?.status).toEqual("running");
      if (mode === "offline") {
        expect(calls("get_kafka", created.id)).toBeGreaterThanOrEqual(2);
      }

      // No-op redeploy: no write reaches the API
      const before = writes(created.id, kafkaName);
      yield* stack.deploy(
        stackOf({ type: "KA1", engineVersion: "4.3", network: true, firewall: false }),
      );
      expect(writes(created.id, kafkaName)).toEqual(before);

      // Update in place (metadata, public access)
      const updated = yield* stack.deploy(
        stackOf({
          type: "KA1",
          engineVersion: "4.3",
          metadata: { team: "data" },
          publicAccess: true,
          network: true,
          firewall: false,
        }),
      );
      expect(updated.id).toEqual(created.id);
      expect(withoutOwner((yield* getKafka(created.id))?.metadata)).toEqual({ team: "data" });
      expect((yield* getKafka(created.id))?.publicAccess).toEqual(true);

      // Attach the firewall
      const attached = yield* stack.deploy(
        stackOf({
          type: "KA1",
          engineVersion: "4.3",
          metadata: { team: "data" },
          publicAccess: true,
          network: true,
          firewall: true,
        }),
      );
      expect(attached.id).toEqual(created.id);
      expect((yield* getKafka(created.id))?.firewallIds?.length).toEqual(1);

      // Rescale and upgrade in one deploy: each waits until running on its new value.
      const changed = yield* stack.deploy(
        stackOf({
          type: "KA2",
          engineVersion: "4.4",
          metadata: { team: "data" },
          publicAccess: true,
          network: true,
          firewall: true,
        }),
      );
      expect(changed.id).toEqual(created.id);
      expect(changed.type).toEqual("KA2");
      expect(changed.engineVersion).toEqual("4.4");
      expect(changed.status).toEqual("running");
      const live = yield* getKafka(created.id);
      expect([live?.type, live?.engineVersion]).toEqual(["KA2", "4.4"]);
      if (mode === "offline") {
        expect(calls("rescale_kafka", created.id)).toEqual(1);
        expect(calls("upgrade_kafka", created.id)).toEqual(1);
        expect(calls("attach_kafka_network", created.id)).toEqual(0);
        expect(calls("attach_kafka_firewall", created.id)).toEqual(1);
      }

      // Detach the network
      yield* stack.deploy(
        stackOf({
          type: "KA2",
          engineVersion: "4.4",
          metadata: { team: "data" },
          publicAccess: true,
          network: false,
          firewall: true,
        }),
      );
      if (mode === "live") {
        expect((yield* getKafka(created.id))?.networkIds).toEqual([]);
      } else {
        // Addressed by the network's id in the path. (The mock answers it without applying
        // it: its `applyChange` reads the item from the body even for the DELETE endpoint.)
        expect(
          mock
            .requests()
            .filter(
              (r) =>
                r.operationId === "detach_kafka_network" &&
                r.path === `/v1/kafka/${created.id}/networks/${created.networkIds![0]}`,
            ).length,
        ).toEqual(1);
      }

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.Kafka);
      expect((yield* provider.list()).map((kafka) => kafka.id)).toContain(created.id);
      const found = yield* provider.lookup!({ id: created.id });
      expect(found?.name).toEqual(kafkaName);
      expect(found?.bootstrapServers).toEqual(created.bootstrapServers);

      // Delete: the cluster keeps answering `destroyed` for a while; that is gone.
      yield* stack.destroy();
      expect(yield* getKafka(created.id)).toBeUndefined();
    }),
  options,
);

offline(
  "brokerCount replaces the cluster; an explicit name is freed first",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const kafkaName = name("kafka-replace");
      const first = yield* stack.deploy(
        BetterStack.Cloud.Kafka("Kafka", { ...team, name: kafkaName, type: "KA1", brokerCount: 1 }),
      );
      const second = yield* stack.deploy(
        BetterStack.Cloud.Kafka("Kafka", { ...team, name: kafkaName, type: "KA1", brokerCount: 3 }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.brokerCount).toEqual(3);
      expect(yield* getKafka(first.id)).toBeUndefined();
      const order = mock
        .requests()
        .filter(
          (r) =>
            (r.operationId === "create_kafka" &&
              (r.body as { name?: string }).name === kafkaName) ||
            (r.operationId === "delete_kafka" && r.path.endsWith(`/${first.id}`)),
        )
        .map((r) => r.operationId);
      expect(order).toEqual(["create_kafka", "delete_kafka", "create_kafka"]);
      yield* stack.destroy();
      expect(yield* getKafka(second.id)).toBeUndefined();
    }),
  unit,
);

run(
  "a cluster deleted out of band (still answering destroyed) is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const kafkaName = name("kafka-oob");
      const first = yield* stack.deploy(
        BetterStack.Cloud.Kafka("Kafka", {
          ...team,
          name: kafkaName,
          type: "KA1",
          metadata: { a: "1" },
        }),
      );
      yield* sdk(Cloud.deleteKafka({ id: first.id }));
      // The delete is asynchronous (202): reads until it answers `destroyed` (or 404).
      yield* sdk(Cloud.getKafka({ id: first.id })).pipe(
        Effect.repeat({ until: (o) => o.status === "destroyed", times: 5 }),
        Effect.catchTag("NotFound", () => Effect.void),
      );
      expect((yield* sdk(Cloud.getKafka({ id: first.id }))).status).toEqual("destroyed");
      const again = yield* stack.deploy(
        BetterStack.Cloud.Kafka("Kafka", {
          ...team,
          name: kafkaName,
          type: "KA1",
          metadata: { a: "2" },
        }),
      );
      expect(again.id).not.toEqual(first.id);
      expect(withoutOwner((yield* getKafka(again.id))?.metadata)).toEqual({ a: "2" });
      yield* stack.destroy();
      expect(yield* getKafka(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloudBillable)(
  "an existing cluster with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const kafkaName = name("kafka-adopt");
      const outside = yield* sdk(
        Cloud.createKafka({ ...team, name: kafkaName, type: "KA1" } as Cloud.CreateKafkaRequest),
      );
      const id = String(outside.id);
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.Kafka("Kafka", {
          ...team,
          name: kafkaName,
          type: "KA1",
          metadata: { owner: "stack" },
        }),
      );
      expect(adopted.id).toEqual(id);
      expect(adopted.status).toEqual("running");
      expect(withoutOwner((yield* getKafka(id))?.metadata)).toEqual({ owner: "stack" });
      yield* stack.destroy();
      expect(yield* getKafka(id)).toBeUndefined();
    }),
  options,
);

rejected.test.provider.skipIf(!enabled.cloudBillable)(
  "a rejected create fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The manual spec has no range for brokerCount, so offline the mock is told to refuse it.
      if (mode === "offline") {
        rejected.mock.failNext({ operationId: "create_kafka" }, { status: 422 });
      }
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Cloud.Kafka("Bad", { ...team, type: "KA1", brokerCount: 2 })),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

waitFailed.test.provider.skipIf(mode !== "offline")(
  "a create that ends failed is a typed WaitFailed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const kafkaName = name("kafka-failed");
      waitFailed.mock.setPolls({ create_kafka: 100_000 });
      const fiber = yield* Effect.forkChild(
        Effect.flip(
          stack.deploy(
            BetterStack.Cloud.Kafka("Failing", { ...team, name: kafkaName, type: "KA1" }),
          ),
        ),
      );
      const record = yield* Effect.gen(function* () {
        for (let i = 0; i < 200; i++) {
          const found = waitFailed.mock
            .all("cloud", "kafka")
            .find((r) => r.attributes.name === kafkaName);
          if (found !== undefined) return found;
          yield* Effect.sleep("5 millis");
        }
        return yield* Effect.die(new Error("the create never reached the mock"));
      });
      waitFailed.mock.update("cloud", "kafka", record.id, {
        status: "failed",
        status_message: "no capacity",
      });
      const error = yield* Fiber.join(fiber);
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { phase?: string }).phase).toEqual("create");
      yield* stack.destroy();
    }),
  unit,
);

waitTimeout.test.provider.skipIf(mode !== "offline")(
  "a create that never settles is a typed WaitTimeout",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      waitTimeout.mock.setPolls({ create_kafka: 100_000 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.Kafka("Slow", { ...team, name: name("kafka-slow"), type: "KA1" }),
        ),
      );
      expect(error._tag).toEqual("WaitTimeout");
      expect((error as { phase?: string }).phase).toEqual("create");
      yield* stack.destroy();
    }),
  unit,
);

upgradeFails.test.provider.skipIf(mode !== "offline")(
  "an upgrade that comes back on the old version is a typed WaitFailed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const kafkaName = name("kafka-upgrade-fails");
      const created = yield* stack.deploy(
        BetterStack.Cloud.Kafka("Kafka", {
          ...team,
          name: kafkaName,
          type: "KA1",
          engineVersion: "4.3",
        }),
      );
      upgradeFails.mock.setPolls({ upgrade_kafka: 100_000 });
      const fiber = yield* Effect.forkChild(
        Effect.flip(
          stack.deploy(
            BetterStack.Cloud.Kafka("Kafka", {
              ...team,
              name: kafkaName,
              type: "KA1",
              engineVersion: "4.4",
            }),
          ),
        ),
      );
      const upgrades = () => calls("upgrade_kafka", created.id, upgradeFails.mock.requests());
      yield* Effect.gen(function* () {
        for (let i = 0; i < 200 && upgrades() === 0; i++) yield* Effect.sleep("5 millis");
      });
      expect(upgrades()).toEqual(1);
      // The upgrade gives up: running on the old version, with a reason.
      upgradeFails.mock.update("cloud", "kafka", created.id, {
        status: "running",
        engine_version: "4.3",
        status_message: "a broker did not come back on 4.4",
      });
      const error = yield* Fiber.join(fiber);
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { phase?: string }).phase).toEqual("engineVersion");
      yield* stack.destroy();
    }),
  unit,
);

offline(
  "the documentation examples plan",
  (stack) =>
    Effect.gen(function* () {
      const examples = [
        Effect.gen(function* () {
          const network = yield* BetterStack.Cloud.Network("private", {
            ipPrefix: "10.0.0.0",
            ipPrefixLength: 24,
          });
          const events = yield* BetterStack.Cloud.Kafka("events", {
            type: "KA1",
            brokerCount: 3,
            networkIds: [network.id],
          });
          return events;
        }),
        Effect.gen(function* () {
          const kafka = yield* BetterStack.Cloud.Kafka("events", { type: "KA1", brokerCount: 3 });
          yield* BetterStack.Cloud.KafkaTopic("orders", {
            kafkaId: kafka.id,
            name: "orders",
            partitions: 6,
          });
          yield* BetterStack.Cloud.KafkaUser("producer", {
            kafkaId: kafka.id,
            username: "orders-producer",
            privileges: [{ topicPattern: "orders", permission: "produce" }],
          });
        }),
      ];
      const plans = [];
      for (const example of examples) plans.push(yield* stack.plan(example));
      expect(plans.map((plan) => Object.keys(plan.resources).sort())).toEqual([
        ["events", "private"],
        ["events", "orders", "producer"],
      ]);
      // The JSDoc lookup example, type-checked only: a lookup resolves during a deploy
      // (see the list and lookup cases above), and this id doesn't exist.
      void BetterStack.Cloud.Kafka.lookup({ id: "42" });
    }),
  unit,
);

// ---------------------------------------------------------------------------
// Credentials: the connection attributes from the credentials endpoint
// ---------------------------------------------------------------------------

/** A secret as the SDK answers it (`Redacted` or a string), in clear, for comparison only. */
const credsReveal = (value: unknown): unknown =>
  CredsRedacted.isRedacted(value) ? CredsRedacted.value(value) : value;

/** A stack holding the resource under test, logical id `Creds` (with its parent, if any). */
const credsStack = (suffix: string, extra: Record<string, unknown> = {}) =>
  BetterStack.Cloud.Kafka("Creds", {
    ...team,
    name: name(`kafka-creds-${suffix}`),
    type: "KA1",
    brokerCount: 1,
    ...extra,
  });

/** The live credentials of `target`, through the SDK. */
const credsOf = (target: any) => sdk(Cloud.credentialsKafka({ id: target.id }));

/** The secret attributes and the credentials member each one carries. */
const credsSecrets = (attrs: any, live: any): ReadonlyArray<[string, unknown, unknown]> => [
  ["password", attrs.password, live.password],
  ["properties.sasl.password", attrs.properties?.["sasl.password"], live.properties?.saslPassword],
];

/** The plain attributes and the credentials member each one carries. */
const credsPlain = (attrs: any, live: any): ReadonlyArray<[string, unknown, unknown]> => [
  ["username", attrs.username, live.username ?? undefined],
  ["caCertificate", attrs.caCertificate, live.caCertificate],
  [
    "properties.sasl.username",
    attrs.properties?.["sasl.username"],
    live.properties?.saslUsername ?? undefined,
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
      yield* sdk(Cloud.rotateKafkaCredentials({ id: created.id }));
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
      const path = `/v1/kafka/${created.id}`;
      const rotations = () =>
        mode === "offline"
          ? credsCalls({ mock }, path, mark).filter((op) => op === "rotate_kafka_credentials")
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
      // Not ready twice (`kafka_busy`), then served: the deploy succeeds.
      credsBusy.mock.failNext(
        { operationId: "credentials_kafka" },
        { status: 409, body: { error: { code: "kafka_busy", message: "Not ready." } }, times: 2 },
      );
      const created = yield* stack.deploy(credsStack("busy"));
      const path = `/v1/kafka/${created.id}`;
      const fetches = () =>
        credsBusy.mock
          .requests({ operationId: "credentials_kafka" })
          .filter((r) => r.path.startsWith(path)).length;
      expect(fetches()).toEqual(3);
      expect(CredsRedacted.isRedacted(credsSecrets(created, {})[0]![1])).toEqual(true);

      // A read while the credentials are refused (an object being destroyed) keeps the previous ones.
      credsBusy.mock.failNext(
        { operationId: "credentials_kafka" },
        { status: 409, body: { error: { code: "kafka_destroyed", message: "Destroyed." } } },
      );
      const provider = yield* Provider.findProvider(BetterStack.Cloud.Kafka);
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

      // A deploy that needs them fails on `kafka_destroyed` at once (not retried).
      const before = fetches();
      credsBusy.mock.failNext(
        { operationId: "credentials_kafka" },
        { status: 409, body: { error: { code: "kafka_destroyed", message: "Destroyed." } } },
      );
      const error = yield* Effect.flip(
        stack.deploy(credsStack("busy", { metadata: { round: "2" } })),
      );
      expect(error._tag).toEqual("KafkaDestroyed");
      expect(fetches()).toEqual(before + 1);
      // Its message carries no secret.
      expect(String((error as { message?: string }).message)).not.toContain(
        String(credsReveal(credsSecrets(created, {})[0]![1])),
      );

      // Destroy needs no credentials: it succeeds while they are refused.
      credsBusy.mock.failNext(
        { operationId: "credentials_kafka" },
        {
          status: 409,
          body: { error: { code: "kafka_destroyed", message: "Destroyed." } },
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
  "a delete answered `kafka_destroyed` (already destroyed) is success",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(
        BetterStack.Cloud.Kafka("Gone", {
          ...team,
          name: name("kafka-gone"),
          type: "KA1",
          brokerCount: 1,
        }),
      );
      // Destroyed meanwhile, but the read before the delete still saw it running: the
      // delete itself answers the typed `KafkaDestroyed` (409 kafka_destroyed).
      yield* gone.sdk(Cloud.deleteKafka({ id: created.id }));
      gone.mock.failNext(
        { operationId: "get_kafka" },
        { status: 200, body: { id: created.id, status: "running" } },
      );
      gone.mock.failNext(
        { operationId: "delete_kafka" },
        {
          status: 409,
          body: { error: { code: "kafka_destroyed", message: "Already destroyed." } },
          times: 5,
        },
      );
      const mark = gone.mock.mark();
      yield* stack.destroy();
      const deletes = gone.mock
        .requests({ operationId: "delete_kafka", since: mark })
        .filter((r) => r.path.endsWith(`/${created.id}`));
      expect(deletes).toHaveLength(1);
    }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 30_000 },
);
