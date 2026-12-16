import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as CredsRedacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, forFile, mock, mode, name, providers, sdk } from "../support/index.ts";
import { isolated as credsAccount } from "../support/index.ts";

/** Offline: poll every few milliseconds, give up after 2 seconds (the timeout cases rely on it). */
const waits =
  mode === "offline"
    ? Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } })
    : Layer.empty;

const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });
const rejected = (() => {
  // `failNext` is per mock account, and tests in one file run concurrently: its own account.
  const bound = forFile(`${import.meta.path}.rejected`);
  return {
    ...bound,
    test: Test.make({ providers: bound.providers().pipe(Layer.provide(waits)) }).test,
  };
})();

// A user needs a Kafka cluster, which bills: live runs need BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(!enabled.cloudBillable);
const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 3_600_000 : 60_000,
};

const team = mode === "offline" ? { teamId: "t1" } : {};

/** The user, or `undefined` once it is gone. */
const getUser = (kafkaId: string, id: string) =>
  sdk(Cloud.getKafkaUser({ kafkaId, id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Writes addressed to one user, or creates carrying its username (offline). */
const writes = (id: string, username: string) =>
  mode === "offline"
    ? mock
        .requests()
        .filter(
          (r) =>
            r.method !== "GET" &&
            (r.path.endsWith(`/users/${id}`) ||
              (r.body as { username?: unknown } | null)?.username === username),
        ).length
    : 0;

/** A cluster and one user on it. */
const userStack = (suffix: string, props: Omit<BetterStack.Cloud.KafkaUserProps, "kafkaId">) =>
  Effect.gen(function* () {
    const kafka = yield* BetterStack.Cloud.Kafka("Kafka", {
      ...team,
      name: name(`kafka-user-${suffix}`),
      type: "KA1",
      brokerCount: 1,
    });
    const user = yield* BetterStack.Cloud.KafkaUser("User", { kafkaId: kafka.id, ...props });
    return { kafka, user };
  });

run(
  "create, no-op, update, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const username = "orders-producer";

      // Create
      const { kafka, user } = yield* stack.deploy(
        userStack("main", {
          username,
          privileges: [{ topicPattern: "orders", permission: "produce" }],
        }),
      );
      expect(user.id).toEqual(expect.any(String));
      expect(user.kafkaId).toEqual(kafka.id);
      expect(user.username).toEqual(username);
      expect(CredsRedacted.isRedacted(user.password)).toEqual(true);
      expect((yield* getUser(kafka.id, user.id))?.privileges).toEqual([
        { topicPattern: "orders", permission: "produce" },
      ]);

      // No-op redeploy: no write reaches the API
      const before = writes(user.id, username);
      yield* stack.deploy(
        userStack("main", {
          username,
          privileges: [{ topicPattern: "orders", permission: "produce" }],
        }),
      );
      expect(writes(user.id, username)).toEqual(before);

      // Update in place: privileges
      const updated = yield* stack.deploy(
        userStack("main", {
          username,
          privileges: [{ topicPattern: "orders.*", permission: "produce_consume" }],
        }),
      );
      expect(updated.user.id).toEqual(user.id);
      expect((yield* getUser(kafka.id, user.id))?.privileges).toEqual([
        { topicPattern: "orders.*", permission: "produce_consume" },
      ]);

      // Privileges taken out of the config are taken from the user.
      const cleared = yield* stack.deploy(userStack("main", { username }));
      expect(cleared.user.id).toEqual(user.id);
      expect((yield* getUser(kafka.id, user.id))?.privileges ?? []).toEqual([]);
      if (mode === "offline") {
        const sent = mock.requests({ operationId: "update_kafka_user" }).at(-1);
        expect(sent?.body).toEqual({ privileges: null });
      }

      // list (never the `default` user every cluster has, which can't be deleted) and lookup
      if (mode === "offline") {
        mock.seed(
          "cloud",
          "kafka_user",
          { username: "default", default_user: true, privileges: [] },
          { scope: { kafka_id: kafka.id } },
        );
        expect(
          (yield* sdk(Cloud.listKafkaUser({ kafkaId: kafka.id }))).data?.map((u) => u.username),
        ).toContain("default");
      }
      const provider = yield* Provider.findProvider(BetterStack.Cloud.KafkaUser);
      const listed = yield* provider.list();
      expect(listed.map((u) => u.id)).toContain(user.id);
      expect(listed.filter((u) => u.defaultUser === true)).toEqual([]);
      // The API's users don't carry the cluster id: it comes from the request.
      expect(listed.find((u) => u.id === user.id)?.kafkaId).toEqual(kafka.id);
      const found = yield* provider.lookup!({ kafkaId: kafka.id, id: user.id });
      expect(found?.username).toEqual(username);
      // A lookup has no props: the credentials are addressed by the stamped cluster id.
      expect(found?.kafkaId).toEqual(kafka.id);
      expect(found?.password).toBeDefined();

      // Replace via the username (create-only): new id, the old user is gone
      const replaced = yield* stack.deploy(
        userStack("main", {
          username: "orders-producer-2",
          privileges: [{ topicPattern: "orders.*", permission: "produce_consume" }],
        }),
      );
      expect(replaced.user.id).not.toEqual(user.id);
      expect(yield* getUser(kafka.id, user.id)).toBeUndefined();

      // Delete
      yield* stack.destroy();
      expect(yield* getUser(kafka.id, replaced.user.id)).toBeUndefined();
    }),
  options,
);

run(
  "a generated username; a user deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(userStack("oob", { privileges: [] }));
      expect(first.user.username).toEqual(expect.stringMatching(/^[a-z0-9][a-z0-9-]*$/));
      yield* sdk(Cloud.deleteKafkaUser({ kafkaId: first.kafka.id, id: first.user.id }));
      const again = yield* stack.deploy(
        userStack("oob", { privileges: [{ topicPattern: "*", permission: "consume" }] }),
      );
      expect(again.user.id).not.toEqual(first.user.id);
      expect(again.user.username).toEqual(first.user.username);
      yield* stack.destroy();
      expect(yield* getUser(again.kafka.id, again.user.id)).toBeUndefined();
    }),
  options,
);

run(
  "a user is gone with its cluster",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { kafka, user } = yield* stack.deploy(userStack("parent", {}));
      expect((yield* getUser(kafka.id, user.id))?.id).toBeDefined();
      yield* sdk(Cloud.deleteKafka({ id: kafka.id }));
      expect(yield* getUser(kafka.id, user.id)).toBeUndefined();
      yield* stack.destroy();
    }),
  options,
);

rejected.test.provider.skipIf(!enabled.cloudBillable)(
  "a reserved username is refused with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Usernames can't start with `betterstack`; the manual spec can't say so, so offline the
      // mock is told to refuse it (after the cluster's own create).
      const error = yield* Effect.flip(
        stack.deploy(
          Effect.gen(function* () {
            const kafka = yield* BetterStack.Cloud.Kafka("Kafka", {
              ...team,
              name: name("kafka-user-rejected"),
              type: "KA1",
              brokerCount: 1,
            });
            if (mode === "offline") {
              rejected.mock.failNext({ operationId: "create_kafka_user" }, { status: 422 });
            }
            return yield* BetterStack.Cloud.KafkaUser("User", {
              kafkaId: kafka.id,
              username: "betterstack-admin",
            });
          }),
        ),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "the documentation examples plan",
  (stack) =>
    Effect.gen(function* () {
      const plan = yield* stack.plan(
        Effect.gen(function* () {
          const kafka = yield* BetterStack.Cloud.Kafka("events", { type: "KA1", brokerCount: 3 });
          const consumer = yield* BetterStack.Cloud.KafkaUser("consumer", {
            kafkaId: kafka.id,
            username: "orders-consumer",
            privileges: [{ topicPattern: "orders.*", permission: "consume" }],
          });
          return consumer;
        }),
      );
      expect(Object.keys(plan.resources).sort()).toEqual(["consumer", "events"]);
      // The JSDoc lookup example, type-checked only: a lookup resolves during a deploy
      // (see the list and lookup cases above), and this id doesn't exist.
      void BetterStack.Cloud.KafkaUser.lookup({ kafkaId: "42", id: "7" });
    }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 },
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
    const kafka = yield* BetterStack.Cloud.Kafka("CredsKafka", {
      ...team,
      name: name(`kafka-user-creds-${suffix}`),
      type: "KA1",
      brokerCount: 1,
    });
    return yield* BetterStack.Cloud.KafkaUser("Creds", {
      kafkaId: kafka.id,
      username: "creds-user",
      ...extra,
    });
  });

/** The live credentials of `target`, through the SDK. */
const credsOf = (target: any) =>
  sdk(Cloud.credentialsKafkaUser({ kafkaId: target.kafkaId, id: target.id }));

/** The secret attributes and the credentials member each one carries. */
const credsSecrets = (attrs: any, live: any): ReadonlyArray<[string, unknown, unknown]> => [
  ["password", attrs.password, live.password],
  ["properties.sasl.password", attrs.properties?.["sasl.password"], live.properties?.saslPassword],
];

/** The plain attributes and the credentials member each one carries. */
const credsPlain = (attrs: any, live: any): ReadonlyArray<[string, unknown, unknown]> => [
  ["username", attrs.username, live.username],
  ["bootstrapServers", attrs.bootstrapServers, live.bootstrapServers],
  ["securityProtocol", attrs.securityProtocol, live.securityProtocol],
  ["caCertificate", attrs.caCertificate, live.caCertificate],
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
      yield* sdk(Cloud.resetKafkaUserPassword({ kafkaId: created.kafkaId, id: created.id }));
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
      const path = `/v1/kafka/${created.kafkaId}/users/${created.id}`;
      const rotations = () =>
        mode === "offline"
          ? credsCalls({ mock }, path, mark).filter((op) => op === "reset_kafka_user_password")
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
        { operationId: "credentials_kafka_user" },
        { status: 409, body: { error: { code: "kafka_busy", message: "Not ready." } }, times: 2 },
      );
      const created = yield* stack.deploy(credsStack("busy"));
      const path = `/v1/kafka/${created.kafkaId}/users/${created.id}`;
      const fetches = () =>
        credsBusy.mock
          .requests({ operationId: "credentials_kafka_user" })
          .filter((r) => r.path.startsWith(path)).length;
      expect(fetches()).toEqual(3);
      expect(CredsRedacted.isRedacted(credsSecrets(created, {})[0]![1])).toEqual(true);

      // A read while the credentials are refused (an object being destroyed) keeps the previous ones.
      credsBusy.mock.failNext(
        { operationId: "credentials_kafka_user" },
        { status: 409, body: { error: { code: "kafka_destroyed", message: "Destroyed." } } },
      );
      const provider = yield* Provider.findProvider(BetterStack.Cloud.KafkaUser);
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
        { operationId: "credentials_kafka_user" },
        { status: 409, body: { error: { code: "kafka_destroyed", message: "Destroyed." } } },
      );
      const error = yield* Effect.flip(stack.deploy(credsStack("busy", { privileges: [] })));
      expect(error._tag).toEqual("KafkaDestroyed");
      expect(fetches()).toEqual(before + 1);
      // Its message carries no secret.
      expect(String((error as { message?: string }).message)).not.toContain(
        String(credsReveal(credsSecrets(created, {})[0]![1])),
      );

      // Destroy needs no credentials: it succeeds while they are refused.
      credsBusy.mock.failNext(
        { operationId: "credentials_kafka_user" },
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
