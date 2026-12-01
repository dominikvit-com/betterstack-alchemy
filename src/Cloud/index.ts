/**
 * Better Stack Cloud resources — the Cloud API, `<availability-zone>.betterstackcloud.com`: servers, networks, volumes, load balancers, databases, Kubernetes.
 *
 * Adding a resource `src/Cloud/<Resource>.ts` takes three insertions here:
 * `export * from "./<Resource>.ts";`, its resource class in {@link resources},
 * and its `<Resource>Provider()` layer in {@link providers}.
 */
import * as Layer from "effect/Layer";
import { Certificate, CertificateProvider } from "./Certificate.ts";
import { ClickHouse, ClickHouseProvider } from "./ClickHouse.ts";
import {
  ClickHouseScheduledSnapshot,
  ClickHouseScheduledSnapshotProvider,
} from "./ClickHouseScheduledSnapshot.ts";
import { ClickHouseSnapshot, ClickHouseSnapshotProvider } from "./ClickHouseSnapshot.ts";
import { Firewall, FirewallProvider } from "./Firewall.ts";
import { FirewallRule, FirewallRuleProvider } from "./FirewallRule.ts";
import { Kafka, KafkaProvider } from "./Kafka.ts";
import { KafkaTopic, KafkaTopicProvider } from "./KafkaTopic.ts";
import { KafkaUser, KafkaUserProvider } from "./KafkaUser.ts";
import { KubernetesCluster, KubernetesClusterProvider } from "./KubernetesCluster.ts";
import { KubernetesNodePool, KubernetesNodePoolProvider } from "./KubernetesNodePool.ts";
import {
  KubernetesScheduledSnapshot,
  KubernetesScheduledSnapshotProvider,
} from "./KubernetesScheduledSnapshot.ts";
import { LoadBalancer, LoadBalancerProvider } from "./LoadBalancer.ts";
import { LoadBalancerService, LoadBalancerServiceProvider } from "./LoadBalancerService.ts";
import { LoadBalancerTarget, LoadBalancerTargetProvider } from "./LoadBalancerTarget.ts";
import { MySQL, MySQLProvider } from "./MySQL.ts";
import {
  MySQLScheduledSnapshot,
  MySQLScheduledSnapshotProvider,
} from "./MySQLScheduledSnapshot.ts";
import { MySQLSnapshot, MySQLSnapshotProvider } from "./MySQLSnapshot.ts";
import { Network, NetworkProvider } from "./Network.ts";
import { ObjectCache, ObjectCacheProvider } from "./ObjectCache.ts";
import { ObjectCacheBucket, ObjectCacheBucketProvider } from "./ObjectCacheBucket.ts";
import { Otlp, OtlpProvider } from "./Otlp.ts";
import { PlacementGroup, PlacementGroupProvider } from "./PlacementGroup.ts";
import { Postgres, PostgresProvider } from "./Postgres.ts";
import { PostgresDatabase, PostgresDatabaseProvider } from "./PostgresDatabase.ts";
import {
  PostgresScheduledSnapshot,
  PostgresScheduledSnapshotProvider,
} from "./PostgresScheduledSnapshot.ts";
import { PostgresSnapshot, PostgresSnapshotProvider } from "./PostgresSnapshot.ts";
import { PostgresUser, PostgresUserProvider } from "./PostgresUser.ts";
import { ReservedIp, ReservedIpProvider } from "./ReservedIp.ts";
import { ScheduledSnapshot, ScheduledSnapshotProvider } from "./ScheduledSnapshot.ts";
import {
  ScheduledVolumeSnapshot,
  ScheduledVolumeSnapshotProvider,
} from "./ScheduledVolumeSnapshot.ts";
import { Server, ServerProvider } from "./Server.ts";
import { ServerPool, ServerPoolProvider } from "./ServerPool.ts";
import { ServerPrivateIp, ServerPrivateIpProvider } from "./ServerPrivateIp.ts";
import { Service, ServiceProvider } from "./Service.ts";
import { Snapshot, SnapshotProvider } from "./Snapshot.ts";
import { SshKey, SshKeyProvider } from "./SshKey.ts";
import { Valkey, ValkeyProvider } from "./Valkey.ts";
import {
  ValkeyScheduledSnapshot,
  ValkeyScheduledSnapshotProvider,
} from "./ValkeyScheduledSnapshot.ts";
import { ValkeySnapshot, ValkeySnapshotProvider } from "./ValkeySnapshot.ts";
import { Volume, VolumeProvider } from "./Volume.ts";
import { VolumeSnapshot, VolumeSnapshotProvider } from "./VolumeSnapshot.ts";
import { Webhook, WebhookProvider } from "./Webhook.ts";
import { websiteProviders, websiteResources } from "./Website/Providers.ts";

export * from "./Certificate.ts";
export * from "./ClickHouse.ts";
export * from "./ClickHouseScheduledSnapshot.ts";
export * from "./ClickHouseSnapshot.ts";
export * from "./Firewall.ts";
export * from "./FirewallRule.ts";
export type * from "./InferEnv.ts";
export * from "./Kafka.ts";
export * from "./KafkaTopic.ts";
export * from "./KafkaUser.ts";
export * from "./KubernetesCluster.ts";
export * from "./KubernetesNodePool.ts";
export * from "./KubernetesScheduledSnapshot.ts";
export * from "./LoadBalancer.ts";
export * from "./LoadBalancerService.ts";
export * from "./LoadBalancerTarget.ts";
export * from "./MySQL.ts";
export * from "./MySQLScheduledSnapshot.ts";
export * from "./MySQLSnapshot.ts";
export * from "./Network.ts";
export * from "./ObjectCache.ts";
export * from "./ObjectCacheBucket.ts";
export * from "./MountVolume.ts";
export * from "./Otlp.ts";
export * from "./PlacementGroup.ts";
export * from "./Postgres.ts";
export * from "./PostgresDatabase.ts";
export * from "./PostgresScheduledSnapshot.ts";
export * from "./PostgresSnapshot.ts";
export * from "./PostgresUser.ts";
export * from "./ReservedIp.ts";
export * from "./Reference.ts";
export * from "./ScheduledSnapshot.ts";
export * from "./ScheduledVolumeSnapshot.ts";
export * from "./Server.ts";
export * from "./ServerPool.ts";
export * from "./ServerPrivateIp.ts";
export * from "./Service.ts";
export * from "./Snapshot.ts";
export * from "./Ssh.ts";
export * from "./SshKey.ts";
export * from "./Valkey.ts";
export * from "./ValkeyScheduledSnapshot.ts";
export * from "./ValkeySnapshot.ts";
export * from "./Volume.ts";
export * from "./VolumeSnapshot.ts";
export * from "./Webhook.ts";
export * as Website from "./Website/index.ts";

/**
 * The Cloud resource classes, registered in the BetterStack provider
 * collection by `providers()` in `src/Providers.ts`.
 */
export const resources = [
  Certificate,
  ClickHouse,
  ClickHouseScheduledSnapshot,
  ClickHouseSnapshot,
  Firewall,
  FirewallRule,
  Kafka,
  KafkaTopic,
  KafkaUser,
  KubernetesCluster,
  KubernetesNodePool,
  KubernetesScheduledSnapshot,
  LoadBalancer,
  LoadBalancerService,
  LoadBalancerTarget,
  MySQL,
  MySQLScheduledSnapshot,
  MySQLSnapshot,
  Network,
  ObjectCache,
  ObjectCacheBucket,
  Otlp,
  PlacementGroup,
  Postgres,
  PostgresDatabase,
  PostgresScheduledSnapshot,
  PostgresSnapshot,
  PostgresUser,
  ReservedIp,
  ScheduledSnapshot,
  ScheduledVolumeSnapshot,
  Server,
  ServerPool,
  ServerPrivateIp,
  Service,
  Snapshot,
  SshKey,
  Valkey,
  ValkeyScheduledSnapshot,
  ValkeySnapshot,
  Volume,
  VolumeSnapshot,
  Webhook,
  ...websiteResources,
] as const;

/**
 * The Cloud resource provider layers, merged into the package-wide
 * `BetterStack.providers()`. Not a complete provider layer on its own: the
 * SDK credentials, HTTP client and retry policy come from `providers()`.
 */
export const providers = () =>
  Layer.mergeAll(
    CertificateProvider(),
    ClickHouseProvider(),
    ClickHouseScheduledSnapshotProvider(),
    ClickHouseSnapshotProvider(),
    FirewallProvider(),
    FirewallRuleProvider(),
    KafkaProvider(),
    KafkaTopicProvider(),
    KafkaUserProvider(),
    KubernetesClusterProvider(),
    KubernetesNodePoolProvider(),
    KubernetesScheduledSnapshotProvider(),
    LoadBalancerProvider(),
    LoadBalancerServiceProvider(),
    LoadBalancerTargetProvider(),
    MySQLProvider(),
    MySQLScheduledSnapshotProvider(),
    MySQLSnapshotProvider(),
    NetworkProvider(),
    ObjectCacheProvider(),
    ObjectCacheBucketProvider(),
    OtlpProvider(),
    PlacementGroupProvider(),
    PostgresProvider(),
    PostgresDatabaseProvider(),
    PostgresScheduledSnapshotProvider(),
    PostgresSnapshotProvider(),
    PostgresUserProvider(),
    ReservedIpProvider(),
    ScheduledSnapshotProvider(),
    ScheduledVolumeSnapshotProvider(),
    ServerProvider(),
    ServerPoolProvider(),
    ServerPrivateIpProvider(),
    ServiceProvider(),
    SnapshotProvider(),
    SshKeyProvider(),
    ValkeyProvider(),
    ValkeyScheduledSnapshotProvider(),
    ValkeySnapshotProvider(),
    VolumeProvider(),
    VolumeSnapshotProvider(),
    WebhookProvider(),
    websiteProviders(),
  );
