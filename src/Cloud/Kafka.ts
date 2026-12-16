import { Resource } from "alchemy/Resource";
import type * as Redacted from "effect/Redacted";
import { present, redacted, type RotateCredentialsProp } from "../internal/connection.ts";
import { budget, engineProvider } from "../internal/managedService.ts";
import type { TeamProp, ZoneAttribute, ZoneProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";

/** Props of {@link Kafka}. */
export interface KafkaProps
  // `topics`: `Cloud.KafkaTopic`.
  extends
    Omit<Cloud.CreateKafkaRequest, "teamId" | "availabilityZone" | "name" | "topics">,
    TeamProp,
    ZoneProp,
    RotateCredentialsProp {
  /**
   * The cluster's name, up to 255 characters, unique among the
   * organization's clusters that aren't `failed` or `destroyed`. Defaults to
   * a unique name generated from the stack, stage and logical id. Changes in
   * place.
   */
  name?: string;
}

/** Attributes of {@link Kafka}: the cluster as the API returns it, plus where to connect. */
export interface KafkaAttributes extends Omit<Cloud.Kafka, "id">, ZoneAttribute {
  /** The cluster's ID. */
  id: string;
  /**
   * The private bootstrap address, `host:port` on `9092`
   * (`endpoint.bootstrapServers`). Clients must reach every broker too
   * (`endpoint.brokers`), not only this address. `undefined` until provisioned.
   */
  bootstrapServers: string | undefined;
  /**
   * The public bootstrap address on `9095` (`endpoint.publicBootstrapServers`),
   * `undefined` unless `publicAccess` is on.
   */
  publicBootstrapServers: string | undefined;
  /** The client `security.protocol`, `SASL_SSL` (`endpoint.securityProtocol`). */
  securityProtocol: string | undefined;
  /** The client `sasl.mechanism`, `SCRAM-SHA-512` (`endpoint.saslMechanism`). */
  saslMechanism: string | undefined;
  /** The `default` user's username, `undefined` when the cluster has none (credentials `username`). */
  username: string | undefined;
  /** The `default` user's SCRAM password (credentials `password`). */
  password: Redacted.Redacted<string> | undefined;
  /** The CA certificate bundle (PEM) that signs the brokers' TLS certificates. */
  caCertificate: string | undefined;
  /**
   * The client settings under the names librdkafka, kcat and most Kafka
   * clients use (`bootstrap.servers`, `security.protocol`, `sasl.mechanism`,
   * `sasl.username`, `sasl.password`, `ssl.ca.location`); `sasl.password` is
   * `Redacted`. Point `ssl.ca.location` at a file holding `caCertificate`.
   */
  properties: KafkaClientProperties | undefined;
}

/** Kafka client settings, keyed by their librdkafka names; the password `Redacted`. */
export interface KafkaClientProperties {
  readonly "bootstrap.servers"?: string;
  readonly "security.protocol"?: string;
  readonly "sasl.mechanism"?: string;
  readonly "sasl.username"?: string;
  readonly "sasl.password"?: Redacted.Redacted<string>;
  readonly "ssl.ca.location"?: string;
}

/** Props for {@link Kafka.lookup}: find a cluster this stack doesn't manage. */
export type KafkaLookup =
  | {
      /** The cluster's ID. */
      id: string;
      /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    }
  | {
      /** The cluster's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
      availabilityZone?: string;
    };

export type Kafka = Resource<
  "BetterStack.Cloud.Kafka",
  KafkaProps,
  KafkaAttributes,
  never,
  Providers,
  KafkaLookup
>;

/**
 * A managed Kafka cluster in KRaft mode, with one or three equal brokers.
 * Every connection uses TLS and SASL (`SCRAM-SHA-512`); topics and users are
 * {@link KafkaTopic} and {@link KafkaUser} (clients can't create topics).
 * Deploying blocks until the cluster is `running` (up to 30 minutes), and
 * fails with a typed `WaitFailed` when it ends `failed` or `degraded`, or
 * `WaitTimeout` past the budget.
 *
 * **Plans and versions.** `type` is the plan per broker, `KA1` (4 vCPU,
 * 4 GB, 64 GB, 250 partitions) to `KA8`; `Cloud.listKafkaType` lists them.
 * `engineVersion` is the Kafka major.minor version, such as `4.4`;
 * `Cloud.listKafkaVersion` lists them. `brokerCount` is `1` (development) or
 * `3` (survives the loss of a broker); every broker bills at the plan's price.
 *
 * **Billing.** `term` is `monthly` (the default) or `annual`: `annual`
 * commits you to a year of the plan (the API: "Paid for a year"). A
 * change of term applies at once and starts a new term.
 *
 * **What changes in place.** `name`, `metadata`, `publicAccess` and `term`
 * update in place; `type` rescales and `engineVersion` upgrades, each through
 * its own action, and the deploy waits until the cluster is `running` on the
 * new value; `networkIds` and `firewallIds` (at most one firewall: a swap
 * detaches the old one first) attach and detach one at a time.
 * `brokerCount`, `teamId` and `availabilityZone` replace the cluster, which
 * deletes its data (Kafka clusters have no snapshots): a replace that keeps
 * an explicit `name` deletes the old cluster first.
 *
 * **Connecting.** `bootstrapServers` / `publicBootstrapServers`,
 * `securityProtocol`, `saslMechanism`, the `default` user's `username` and
 * `password`, `caCertificate` and the ready-made client `properties` come
 * from the credentials endpoint, read once the cluster is `running`.
 * Applications should rather sign in as their own {@link KafkaUser}, whose
 * attributes carry the same settings with its own password. Secrets are
 * `Redacted`. A new or rotated password reaches the brokers a few seconds
 * after the deploy: retry a client's first authentication.
 *
 * **Drift.** The attributes are the cluster as the API returns it, brokers'
 * heartbeat included: on an idle cluster `updatedAt`,
 * `brokers[].lastSeenAt` and `brokers[].diskUsedBytes` change every ~30
 * seconds, so `alchemy drift` reports the cluster as drifted on every check.
 *
 * Credentials: the deploy never rotates them on its own. Set
 * `rotateCredentials` to a new value to rotate the `default` user's
 * password once; a rotation done in the console or CLI is read on the next
 * deploy, without a replace.
 *
 * @see https://betterstack.com/docs/cloud/databases/kafka/
 * **Ownership.** Every object the stack creates carries an `alchemy` entry in its
 * `metadata` (`<stack>/<stage>/<resource id>#<instance>`), added on every write and left out of
 * the attributes and of diffs; your own keys are untouched (it takes one of the 10
 * slots). A deploy that lost track of an object it created (a create that failed or
 * timed out after the API accepted it) finds it by that marker and converges it
 * instead of creating another; `list` (and so `alchemy nuke`) returns only
 * Alchemy-created objects; an object with the same name but no marker of this
 * resource is taken over only with `--adopt`.
 *
 * @see https://betterstack.com/docs/cloud/api/kafkas/credentials-kafka/
 *
 * ### Creating a cluster
 * **Example:** Three brokers on a private network
 * ```typescript
 * const network = yield* BetterStack.Cloud.Network("private", {
 *   ipPrefix: "10.0.0.0",
 *   ipPrefixLength: 24,
 * });
 * const events = yield* BetterStack.Cloud.Kafka("events", {
 *   type: "KA1",
 *   brokerCount: 3,
 *   networkIds: [network.id],
 * });
 * ```
 *
 * ### Topics and users
 * **Example:** A topic and a user that produces to it
 * ```typescript
 * const kafka = yield* BetterStack.Cloud.Kafka("events", { type: "KA1", brokerCount: 3 });
 * yield* BetterStack.Cloud.KafkaTopic("orders", {
 *   kafkaId: kafka.id,
 *   name: "orders",
 *   partitions: 6,
 * });
 * yield* BetterStack.Cloud.KafkaUser("producer", {
 *   kafkaId: kafka.id,
 *   username: "orders-producer",
 *   privileges: [{ topicPattern: "orders", permission: "produce" }],
 * });
 * ```
 *
 * ### Connecting
 * **Example:** A `Cloud.Service` producing with its own user
 * ```typescript
 * const producer = yield* BetterStack.Cloud.KafkaUser("producer", {
 *   kafkaId: kafka.id,
 *   privileges: [{ topicPattern: "orders", permission: "produce" }],
 * });
 * // In the Service's props:
 * // env: {
 * //   KAFKA_BROKERS: producer.bootstrapServers,
 * //   KAFKA_USERNAME: producer.username,
 * //   KAFKA_PASSWORD: producer.password,
 * //   KAFKA_CA: producer.caCertificate,
 * // }
 * ```
 *
 * ### Looking up an existing cluster
 * **Example:** Reference a cluster by id
 * ```typescript
 * const existing = BetterStack.Cloud.Kafka.lookup({ id: "42" });
 * ```
 *
 * **Example:** Reference a cluster by name (fails with `AmbiguousLookup` when several share it)
 * ```typescript
 * const byName = BetterStack.Cloud.Kafka.lookup({ name: "events" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const Kafka = Resource<Kafka>("BetterStack.Cloud.Kafka");

export const KafkaProvider = () =>
  engineProvider(Kafka, {
    ops: {
      create: Cloud.createKafka,
      read: Cloud.getKafka,
      update: Cloud.updateKafka,
      delete: Cloud.deleteKafka,
      list: Cloud.listKafka,
    },
    derive: ({ endpoint }) => ({
      bootstrapServers: endpoint?.bootstrapServers || undefined,
      publicBootstrapServers: endpoint?.publicBootstrapServers || undefined,
      securityProtocol: endpoint?.securityProtocol || undefined,
      saslMechanism: endpoint?.saslMechanism || undefined,
    }),
    actions: {
      type: ({ id, availabilityZone }, type) => Cloud.rescaleKafka({ id, availabilityZone, type }),
      engineVersion: ({ id, availabilityZone }, engineVersion) =>
        Cloud.upgradeKafka({ id, availabilityZone, engineVersion }),
    },
    networks: {
      add: ({ id, availabilityZone }, networkId) =>
        Cloud.attachKafkaNetwork({ id, availabilityZone, networkId }),
      remove: ({ id, availabilityZone }, networkId) =>
        Cloud.detachKafkaNetwork({ id, availabilityZone, networkId }),
    },
    firewalls: {
      add: ({ id, availabilityZone }, firewallId) =>
        Cloud.attachKafkaFirewall({ id, availabilityZone, firewallId }),
      remove: ({ id, availabilityZone }, firewallId) =>
        Cloud.detachKafkaFirewall({ id, availabilityZone, firewallId }),
    },
    limits: {
      create: budget("30 minutes", "10 seconds"),
      // A rescale of three brokers resizes them one at a time.
      action: budget("90 minutes", "15 seconds"),
      delete: budget("15 minutes", "10 seconds"),
    },
    lookup: { match: (lookup, cluster) => "name" in lookup && cluster.name === lookup.name },
    stables: ["id", "teamId", "availabilityZone", "brokerCount", "createdAt"],
    credentials: {
      fetch: ({ id, availabilityZone }) => Cloud.credentialsKafka({ id, availabilityZone }),
      rotate: ({ id, availabilityZone }) => Cloud.rotateKafkaCredentials({ id, availabilityZone }),
      keys: KAFKA_CREDENTIAL_KEYS,
      toAttributes: kafkaCredentials,
    },
  });

/** The attributes {@link kafkaCredentials} sets (shared with {@link KafkaUser}). */
export const KAFKA_CREDENTIAL_KEYS = [
  "username",
  "password",
  "bootstrapServers",
  "publicBootstrapServers",
  "securityProtocol",
  "saslMechanism",
  "caCertificate",
  "properties",
] as const;

/** A Kafka credentials document (the cluster's `default` user's, or a user's) as attributes. */
export const kafkaCredentials = (
  credentials: Cloud.CredentialsKafkaResponse | Cloud.CredentialsKafkaUserResponse,
  attrs: {
    bootstrapServers?: string | undefined;
    publicBootstrapServers?: string | undefined;
    securityProtocol?: string | undefined;
    saslMechanism?: string | undefined;
  },
) => {
  const properties = credentials.properties;
  return {
    username: present(credentials.username),
    password: redacted(credentials.password),
    // The cluster's own endpoint wins (a user's attributes have none: the credentials' then).
    bootstrapServers: attrs.bootstrapServers ?? credentials.bootstrapServers,
    publicBootstrapServers: attrs.publicBootstrapServers ?? credentials.publicBootstrapServers,
    securityProtocol: attrs.securityProtocol ?? credentials.securityProtocol,
    saslMechanism: attrs.saslMechanism ?? credentials.saslMechanism,
    caCertificate: credentials.caCertificate,
    properties:
      properties === undefined
        ? undefined
        : (Object.fromEntries(
            Object.entries({
              "bootstrap.servers": properties.bootstrapServers,
              "security.protocol": properties.securityProtocol,
              "sasl.mechanism": properties.saslMechanism,
              "sasl.username": present(properties.saslUsername),
              "sasl.password": redacted(properties.saslPassword),
              "ssl.ca.location": properties.sslCaLocation,
            }).filter(([, value]) => value !== undefined),
          ) as KafkaClientProperties),
  };
};
