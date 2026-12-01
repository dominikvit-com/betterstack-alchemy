import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, forFile, mock, mode, name, providers, sdk } from "../support/index.ts";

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

// A topic needs a Kafka cluster, which bills: live runs need BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(!enabled.cloudBillable);
const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 3_600_000 : 60_000,
};

const team = mode === "offline" ? { teamId: "t1" } : {};

/** The topic, or `undefined` once it is gone. */
const getTopic = (kafkaId: string, id: string) =>
  sdk(Cloud.getKafkaTopic({ kafkaId, id })).pipe(
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

/** Writes addressed to one topic, or creates carrying its name (offline). */
const writes = (id: string, topicName: string) =>
  mode === "offline"
    ? mock
        .requests()
        .filter(
          (r) =>
            r.method !== "GET" &&
            (r.path.endsWith(`/topics/${id}`) ||
              (r.body as { name?: unknown } | null)?.name === topicName),
        ).length
    : 0;

/** A cluster and one topic on it. */
const topicStack = (suffix: string, props: Omit<BetterStack.Cloud.KafkaTopicProps, "kafkaId">) =>
  Effect.gen(function* () {
    const kafka = yield* BetterStack.Cloud.Kafka("Kafka", {
      ...team,
      name: name(`kafka-topic-${suffix}`),
      type: "KA1",
      brokerCount: 1,
    });
    const topic = yield* BetterStack.Cloud.KafkaTopic("Topic", { kafkaId: kafka.id, ...props });
    return { kafka, topic };
  });

run(
  "create, no-op, update, replace, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const topicName = "orders";

      // Create
      const { kafka, topic } = yield* stack.deploy(
        topicStack("main", { name: topicName, partitions: 3, retentionMs: 86_400_000 }),
      );
      expect(topic.id).toEqual(expect.any(String));
      expect(topic.kafkaId).toEqual(kafka.id);
      expect(topic.name).toEqual(topicName);
      expect(topic.partitions).toEqual(3);
      expect((yield* getTopic(kafka.id, topic.id))?.retentionMs).toEqual(86_400_000);

      // No-op redeploy: no write reaches the API
      const before = writes(topic.id, topicName);
      yield* stack.deploy(
        topicStack("main", { name: topicName, partitions: 3, retentionMs: 86_400_000 }),
      );
      expect(writes(topic.id, topicName)).toEqual(before);

      // Update in place: more partitions, a longer retention
      const updated = yield* stack.deploy(
        topicStack("main", { name: topicName, partitions: 6, retentionMs: 604_800_000 }),
      );
      expect(updated.topic.id).toEqual(topic.id);
      const live = yield* getTopic(kafka.id, topic.id);
      expect([live?.partitions, live?.retentionMs]).toEqual([6, 604_800_000]);

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.KafkaTopic);
      const listedTopics = yield* provider.list();
      expect(listedTopics.map((t) => t.id)).toContain(topic.id);
      // The API's topics don't carry the cluster id: it comes from the request.
      expect(listedTopics.find((t) => t.id === topic.id)?.kafkaId).toEqual(kafka.id);
      const found = yield* provider.lookup!({ kafkaId: kafka.id, id: topic.id });
      expect(found?.name).toEqual(topicName);
      expect(found?.kafkaId).toEqual(kafka.id);

      // Replace via the name (create-only): new id, the old topic is gone
      const replaced = yield* stack.deploy(
        topicStack("main", { name: "orders-v2", partitions: 6, retentionMs: 604_800_000 }),
      );
      expect(replaced.topic.id).not.toEqual(topic.id);
      expect(replaced.topic.name).toEqual("orders-v2");
      expect(yield* getTopic(kafka.id, topic.id)).toBeUndefined();

      // Delete
      yield* stack.destroy();
      expect(yield* getTopic(kafka.id, replaced.topic.id)).toBeUndefined();
    }),
  options,
);

run(
  "a generated name; a topic deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(topicStack("oob", { cleanupPolicy: "compact" }));
      expect(first.topic.name).toEqual(expect.stringMatching(/^[A-Za-z0-9]/));
      yield* sdk(Cloud.deleteKafkaTopic({ kafkaId: first.kafka.id, id: first.topic.id }));
      const again = yield* stack.deploy(
        topicStack("oob", { cleanupPolicy: "compact", maxMessageBytes: 2048 }),
      );
      expect(again.topic.id).not.toEqual(first.topic.id);
      expect(again.topic.name).toEqual(first.topic.name);
      expect((yield* getTopic(again.kafka.id, again.topic.id))?.maxMessageBytes).toEqual(2048);
      yield* stack.destroy();
      expect(yield* getTopic(again.kafka.id, again.topic.id)).toBeUndefined();
    }),
  options,
);

run(
  "a topic is gone with its cluster",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { kafka, topic } = yield* stack.deploy(topicStack("parent", { partitions: 1 }));
      expect((yield* getTopic(kafka.id, topic.id))?.id).toBeDefined();
      yield* sdk(Cloud.deleteKafka({ id: kafka.id }));
      expect(yield* getTopic(kafka.id, topic.id)).toBeUndefined();
      // Destroy finds both gone and succeeds.
      yield* stack.destroy();
      expect(yield* getTopic(kafka.id, topic.id)).toBeUndefined();
    }),
  options,
);

rejected.test.provider.skipIf(!enabled.cloudBillable)(
  "fewer partitions are refused with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      yield* stack.deploy(topicStack("rejected", { name: "events", partitions: 4 }));
      // The manual spec can't say "only increase", so offline the mock is told to refuse it.
      if (mode === "offline") {
        rejected.mock.failNext({ operationId: "update_kafka_topic" }, { status: 422 });
      }
      const error = yield* Effect.flip(
        stack.deploy(topicStack("rejected", { name: "events", partitions: 2 })),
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
          const orders = yield* BetterStack.Cloud.KafkaTopic("orders", {
            kafkaId: kafka.id,
            name: "orders",
            partitions: 6,
            retentionMs: 7 * 24 * 60 * 60 * 1000,
          });
          yield* BetterStack.Cloud.KafkaTopic("customers", {
            kafkaId: kafka.id,
            cleanupPolicy: "compact",
          });
          return orders;
        }),
      );
      expect(Object.keys(plan.resources).sort()).toEqual(["customers", "events", "orders"]);
      // The JSDoc lookup example, type-checked only: a lookup resolves during a deploy
      // (see the list and lookup cases above), and this id doesn't exist.
      void BetterStack.Cloud.KafkaTopic.lookup({ kafkaId: "42", id: "7" });
    }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 },
);
