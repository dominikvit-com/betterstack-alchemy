import { Resource } from "alchemy/Resource";
import { crud } from "../internal/crud.ts";
import { parentsOf } from "../internal/managedService.ts";
import { listWithParent, withParent } from "../internal/ops.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link KafkaTopic}. */
export interface KafkaTopicProps
  extends Omit<Cloud.CreateKafkaTopicRequest, "availabilityZone" | "name">, ZoneProp {
  /**
   * The topic's name, unique in the cluster: 1-249 letters, digits, dots,
   * hyphens and underscores, not `.` or `..` and not starting with `__`.
   * Defaults to a unique name generated from the stack, stage and logical id.
   * Changing it replaces the topic (and drops its messages).
   */
  name?: string;
}

/** Attributes of {@link KafkaTopic}: the topic as the API returns it. */
export interface KafkaTopicAttributes
  extends Omit<Cloud.KafkaTopic, "id" | "kafkaId" | "name">, ZoneAttribute {
  /** The topic's ID. */
  id: string;
  /** The ID of the Kafka cluster the topic belongs to. */
  kafkaId: string;
  /** The topic's name, which clients produce to and consume from. */
  name: string;
}

/** Props for {@link KafkaTopic.lookup}. */
export interface KafkaTopicLookup {
  /** The ID of the Kafka cluster. */
  kafkaId: string;
  /** The topic's ID. */
  id: string;
  /** Zone the cluster lives in. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type KafkaTopic = Resource<
  "BetterStack.Cloud.KafkaTopic",
  KafkaTopicProps,
  KafkaTopicAttributes,
  never,
  Providers,
  KafkaTopicLookup
>;

/**
 * A topic on a managed {@link Kafka} cluster. Create topics here: the
 * brokers don't create them automatically and clients can't create them, so
 * topics a library would create on its own (Kafka Streams' `-changelog` and
 * `-repartition` topics) must exist before the application starts.
 *
 * `cleanupPolicy`, `maxMessageBytes`, `partitions`, `retentionBytes` and
 * `retentionMs` change in place; `partitions` can only grow (the API refuses
 * a decrease with a `422`). All topics together must fit the cluster plan's
 * partitions and storage budget. `name`, `kafkaId` and `availabilityZone`
 * replace the topic. A topic is gone with its cluster.
 *
 * **Ownership.** The API keeps no `metadata` for it, so the generated `name` (it ends
 * in the resource instance's random suffix) is what identifies an object this stack
 * created: a create interrupted before its state was saved is found by that name on
 * the next deploy. An explicitly named object can't be told apart from someone
 * else's (it is taken over only with `--adopt`), and `list` returns every object.
 *
 * **Zone.** A child doesn't take its zone from its parent: it uses its own
 * `availabilityZone`, else the credentials' zone. When the parent lives in
 * another zone, pass the parent's along (`availabilityZone:
 * parent.availabilityZone`), or every call for it answers `NotFound`.
 *
 * @see https://betterstack.com/docs/cloud/databases/kafka/
 *
 * ### Creating a topic
 * **Example:** A topic keeping a week of messages
 * ```typescript
 * const kafka = yield* BetterStack.Cloud.Kafka("events", { type: "KA1", brokerCount: 3 });
 * const orders = yield* BetterStack.Cloud.KafkaTopic("orders", {
 *   kafkaId: kafka.id,
 *   name: "orders",
 *   partitions: 6,
 *   retentionMs: 7 * 24 * 60 * 60 * 1000,
 * });
 * ```
 *
 * **Example:** A compacted topic
 * ```typescript
 * yield* BetterStack.Cloud.KafkaTopic("customers", {
 *   kafkaId: kafka.id,
 *   cleanupPolicy: "compact",
 * });
 * ```
 *
 * ### Looking up an existing topic
 * **Example:** Reference a topic by cluster and id
 * ```typescript
 * const existing = BetterStack.Cloud.KafkaTopic.lookup({ kafkaId: "42", id: "7" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const KafkaTopic = Resource<KafkaTopic>("BetterStack.Cloud.KafkaTopic");

export const KafkaTopicProvider = () =>
  crud(KafkaTopic, {
    ops: {
      create: Cloud.createKafkaTopic,
      // The API's topics don't carry the cluster id (observed live 2026-12-01): stamp it from
      // the request, so a lookup (which has no props) keeps it.
      read: withParent(Cloud.getKafkaTopic, ["kafkaId"]),
      update: Cloud.updateKafkaTopic,
      delete: Cloud.deleteKafkaTopic,
      list: listWithParent(Cloud.listKafkaTopic, ["kafkaId"]),
    },
    key: (topic) => ({ kafkaId: topic.kafkaId, id: topic.id }),
    // Ownership: no `metadata`; the generated name identifies it (see the Ownership note in the JSDoc).
    owner: "name",
    // The spec leaves the wire type of `id` open (`unknown`); the API never returns the
    // parent: it comes from the request (reads and lists) or the props (create, update).
    toAttributes: (topic, props) => ({
      ...topic,
      id: String(topic.id),
      kafkaId: ("kafkaId" in topic ? String(topic.kafkaId) : undefined) ?? props?.kafkaId,
    }),
    physicalName: { prop: "name" },
    list: { parents: parentsOf(Cloud.listKafka, "kafkaId") },
    lookup: { key: ({ kafkaId, id }) => ({ kafkaId, id }) },
    stables: ["id", "kafkaId", "name", "availabilityZone", "createdAt"],
  });
