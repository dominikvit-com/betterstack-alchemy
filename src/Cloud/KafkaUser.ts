import { Resource } from "alchemy/Resource";
import type * as Redacted from "effect/Redacted";
import { type RotateCredentialsProp, withCredentials } from "../internal/connection.ts";
import { crud } from "../internal/crud.ts";
import { filtered, parentsOf } from "../internal/managedService.ts";
import { listWithParent, parentIdOf, withParent } from "../internal/ops.ts";
import type { ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";
import { KAFKA_CREDENTIAL_KEYS, type KafkaClientProperties, kafkaCredentials } from "./Kafka.ts";

/** Props of {@link KafkaUser}. */
export interface KafkaUserProps
  extends
    Omit<Cloud.CreateKafkaUserRequest, "availabilityZone" | "username">,
    ZoneProp,
    RotateCredentialsProp {
  /**
   * The name clients sign in with, unique in the cluster: up to 64 lowercase
   * letters, digits, hyphens and underscores, starting with a letter or
   * digit, not starting with `betterstack`. Defaults to a unique name
   * generated from the stack, stage and logical id. Changing it replaces the
   * user.
   */
  username?: string;
}

/**
 * Attributes of {@link KafkaUser}: the user as the API returns it, plus its
 * connection settings from `GET /v1/kafka/{kafka_id}/users/{id}/credentials`.
 */
export interface KafkaUserAttributes
  extends Omit<Cloud.KafkaUser, "id" | "kafkaId" | "username" | "password">, ZoneAttribute {
  /** The user's ID. */
  id: string;
  /** The ID of the Kafka cluster the user belongs to. */
  kafkaId: string;
  /** The name clients sign in with (`sasl.username`). */
  username: string;
  /**
   * The user's SCRAM password (credentials `password`). A new or reset
   * password reaches the brokers a few seconds after the deploy: retry a
   * client's first authentication.
   */
  password: Redacted.Redacted<string> | undefined;
  /** The cluster's private bootstrap address, `host:port`. */
  bootstrapServers: string | undefined;
  /** The public bootstrap address, `undefined` unless the cluster's `publicAccess` is on. */
  publicBootstrapServers: string | undefined;
  /** Always `SASL_SSL`. */
  securityProtocol: string | undefined;
  /** The SASL mechanism, `SCRAM-SHA-512`. */
  saslMechanism: string | undefined;
  /** The CA certificate bundle (PEM) that signs the brokers' TLS certificates. */
  caCertificate: string | undefined;
  /** The client settings under their librdkafka names, `sasl.password` `Redacted`. */
  properties: KafkaClientProperties | undefined;
}

/** Props for {@link KafkaUser.lookup}. */
export interface KafkaUserLookup {
  /** The ID of the Kafka cluster. */
  kafkaId: string;
  /** The user's ID (not its username). */
  id: string;
  /** Zone the cluster lives in. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type KafkaUser = Resource<
  "BetterStack.Cloud.KafkaUser",
  KafkaUserProps,
  KafkaUserAttributes,
  never,
  Providers,
  KafkaUserLookup
>;

/**
 * A user of a managed {@link Kafka} cluster that clients sign in as with
 * SCRAM (`SASL_SSL`, `SCRAM-SHA-512`), with the topics it can use. Every
 * cluster also comes with a `default` user that can use every topic; it
 * can't be deleted, and this resource doesn't manage it (nor lists it).
 *
 * `privileges` change in place: up to 25 entries, each a topic name or a
 * prefix ending in `*` (`*` alone is every topic) and a `permission` of
 * `consume`, `produce` or `produce_consume`; an empty list allows nothing,
 * and so does removing `privileges` from the config.
 * `username`, `kafkaId` and `availabilityZone` replace the user. A user is
 * gone with its cluster.
 *
 * **Connecting.** The attributes carry everything a client needs:
 * `bootstrapServers`, `securityProtocol`, `saslMechanism`, this `username`,
 * its `password` (`Redacted`), `caCertificate` and the ready-made
 * `properties`, read from the user's credentials endpoint.
 *
 * Credentials: the deploy never resets the password on its own. Set
 * `rotateCredentials` to a new value to reset it once; a reset done in the
 * console or CLI is read on the next deploy, without a replace.
 *
 * **Zone.** A child doesn't take its zone from its parent: it uses its own
 * `availabilityZone`, else the credentials' zone. When the parent lives in
 * another zone, pass the parent's along (`availabilityZone:
 * parent.availabilityZone`), or every call for it answers `NotFound`.
 *
 * @see https://betterstack.com/docs/cloud/databases/kafka/
 * **Ownership.** The API keeps no `metadata` for it, so the generated `name` (it ends
 * in the resource instance's random suffix) is what identifies an object this stack
 * created: a create interrupted before its state was saved is found by that name on
 * the next deploy. An explicitly named object can't be told apart from someone
 * else's (it is taken over only with `--adopt`), and `list` returns every object.
 *
 * @see https://betterstack.com/docs/cloud/api/kafka-users/credentials-kafka-user/
 *
 * ### Creating a user
 * **Example:** A consumer of every `orders.*` topic
 * ```typescript
 * const kafka = yield* BetterStack.Cloud.Kafka("events", { type: "KA1", brokerCount: 3 });
 * const consumer = yield* BetterStack.Cloud.KafkaUser("consumer", {
 *   kafkaId: kafka.id,
 *   username: "orders-consumer",
 *   privileges: [{ topicPattern: "orders.*", permission: "consume" }],
 * });
 * ```
 *
 * **Example:** Its settings in a `Cloud.Service`'s environment
 * ```typescript
 * // env: {
 * //   KAFKA_BROKERS: consumer.bootstrapServers,
 * //   KAFKA_USERNAME: consumer.username,
 * //   KAFKA_PASSWORD: consumer.password,
 * // }
 * ```
 *
 * ### Looking up an existing user
 * **Example:** Reference a user by cluster and id
 * ```typescript
 * const existing = BetterStack.Cloud.KafkaUser.lookup({ kafkaId: "42", id: "7" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const KafkaUser = Resource<KafkaUser>("BetterStack.Cloud.KafkaUser");

export const KafkaUserProvider = () =>
  withCredentials(KafkaUser, kafkaUserProvider(), {
    fetch: ({ kafkaId, id, availabilityZone }) =>
      Cloud.credentialsKafkaUser({ kafkaId, id, availabilityZone }),
    rotate: ({ kafkaId, id, availabilityZone }) =>
      Cloud.resetKafkaUserPassword({ kafkaId, id, availabilityZone }),
    keys: KAFKA_CREDENTIAL_KEYS,
    toAttributes: kafkaCredentials,
  });

/** The user itself, without its credentials. */
const kafkaUserProvider = () =>
  crud(KafkaUser, {
    ops: {
      create: Cloud.createKafkaUser,
      // The API's users don't carry the cluster id (observed live 2026-12-01): stamp it from
      // the request, so a lookup (which has no props) keeps it.
      read: withParent(Cloud.getKafkaUser, ["kafkaId"]),
      update: Cloud.updateKafkaUser,
      delete: Cloud.deleteKafkaUser,
      // The `default` user can't be deleted: never list it (nuke would try).
      list: filtered(
        listWithParent(Cloud.listKafkaUser, ["kafkaId"]),
        (user) => user.defaultUser !== true,
      ),
    },
    key: (user) => ({ kafkaId: user.kafkaId, id: user.id }),
    // Ownership: no `metadata`; the generated name identifies it (see the Ownership note in the JSDoc).
    owner: "name",
    // The spec leaves the wire type of `id` open (`unknown`); the API never returns the
    // parent: it comes from the request (reads and lists) or the props (create, update).
    toAttributes: (user, props) => ({
      ...user,
      id: String(user.id),
      kafkaId: parentIdOf("kafkaId", user, props),
    }),
    physicalName: { prop: "username", lowercase: true },
    nullOnRemove: ["privileges"],
    list: { parents: parentsOf(Cloud.listKafka, "kafkaId") },
    lookup: { key: ({ kafkaId, id }) => ({ kafkaId, id }) },
    stables: ["id", "kafkaId", "username", "availabilityZone", "createdAt"],
  });
