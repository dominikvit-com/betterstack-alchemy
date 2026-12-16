/**
 * Better Stack Cloud reference data: what you can order in a zone (server
 * types and their availability, images, managed-database plans and engine
 * versions, Kubernetes versions, load balancer and object cache types), your
 * organization's quota, and the addresses it holds.
 *
 * Every function is a plain Effect over the SDK, so it works in a stack
 * program at plan time (the providers bring the credentials) and in any
 * Effect program given `BetterStack.fromApiToken(...)` and an `HttpClient`.
 * Lists are read in full (every page). The zone defaults to the credentials'
 * (`BETTERSTACK_AVAILABILITY_ZONE`, or the profile's); pass
 * `availabilityZone` to ask about another one. Finders fail with the typed
 * {@link ReferenceNotFound} when nothing matches.
 *
 * Errors stay typed (`ReferenceNotFound` and the SDK's tags) so plain Effect
 * code can branch on them. A stack program may only fail with
 * `ConfigError`, so inside `Alchemy.Stack(...)` end a plan-time read with
 * `Effect.orDie`: a miss then stops the plan, as a `lookup` that finds
 * nothing does.
 *
 * ```typescript
 * const type = yield* BetterStack.Cloud.findServerType({ minVcpu: 2 });
 * const image = yield* BetterStack.Cloud.findImage({ distribution: "ubuntu", lts: true });
 * const postgres = yield* BetterStack.Cloud.latestPostgresVersion();
 * ```
 *
 * @see https://betterstack.com/docs/cloud/api/server-types/list-server-types/
 */
import * as Effect from "effect/Effect";
import {
  collect,
  compareVersions,
  notFoundAsReference,
  referenceNotFound,
  type ReferenceKind,
  versionParts,
} from "../internal/reference.ts";
import type { BetterStackOpContext } from "../sdk/protocol.ts";
import * as Cloud from "../sdk/services/cloud.ts";

export { ReferenceNotFound, type ReferenceKind } from "../internal/reference.ts";

/** Which zone to ask. */
export interface ZoneOptions {
  /** Availability zone, such as `us-west-2a`. Defaults to the credentials' zone. */
  readonly availabilityZone?: string | undefined;
}

const zone = (options: ZoneOptions | undefined) =>
  options?.availabilityZone === undefined ? {} : { availabilityZone: options.availabilityZone };

// ---------------------------------------------------------------------------
// Server types
// ---------------------------------------------------------------------------

/**
 * Every server type in the zone (deprecated ones included, with
 * `availability: "unavailable"` and their `replacement`). Use it to show or
 * filter what `Cloud.Server`'s `serverType` accepts; for "the smallest type
 * that fits", use {@link findServerType}.
 *
 * @see https://betterstack.com/docs/cloud/api/server-types/list-server-types/
 *
 * **Example:**
 * ```typescript
 * const types = yield* BetterStack.Cloud.serverTypes();
 * const dedicated = types.filter((type) => type.family === "AMD");
 * ```
 */
export const serverTypes = (
  options?: ZoneOptions,
): Effect.Effect<Array<Cloud.ServerType>, Cloud.ListServerTypeError, BetterStackOpContext> =>
  collect(Cloud.listServerType.items({ ...zone(options), perPage: 1000 }));

/**
 * One server type by name (`AM1`, `AM4`, …). Fails with
 * {@link ReferenceNotFound} when the zone has no such type.
 *
 * @see https://betterstack.com/docs/cloud/api/server-types/get-server-type/
 *
 * **Example:**
 * ```typescript
 * const am1 = yield* BetterStack.Cloud.serverType("AM1");
 * // am1.vcpu, am1.ramGb, am1.storageGb, am1.availability
 * ```
 */
export const serverType = (name: string, options?: ZoneOptions) =>
  Cloud.getServerType({ name, ...zone(options) }).pipe(notFoundAsReference("serverType", name));

/** Options of {@link serverTypeAvailability}. */
export interface ServerTypeAvailabilityOptions extends ZoneOptions {
  /** How many servers of one type you want to start, from 1 to 100. Default 1. */
  readonly count?: number | undefined;
}

/**
 * For every server type, whether your organization can start `count` more
 * servers of it in the zone right now: `available`, `over_quota` (a limit of
 * your organization stands in the way) or `no_capacity` (the zone can't
 * start them now). Check it before a deploy that creates servers.
 *
 * @see https://betterstack.com/docs/cloud/api/server-type-availabilities/list-server-type-availabilities/
 *
 * **Example:**
 * ```typescript
 * const availability = yield* BetterStack.Cloud.serverTypeAvailability({ count: 2 });
 * const canStart = availability.find((entry) => entry.name === "AM1")?.status === "available";
 * ```
 */
export const serverTypeAvailability = (
  options?: ServerTypeAvailabilityOptions,
): Effect.Effect<
  Array<Cloud.ServerTypeAvailability2>,
  Cloud.ListServerTypeAvailabilityError,
  BetterStackOpContext
> =>
  collect(
    Cloud.listServerTypeAvailability.items({
      ...zone(options),
      ...(options?.count === undefined ? {} : { count: options.count }),
      perPage: 1000,
    }),
  );

/** What {@link findServerType} looks for. Every criterion is optional. */
export interface ServerTypeCriteria extends ZoneOptions {
  /** At least this many vCPUs. */
  readonly minVcpu?: number | undefined;
  /** At least this much memory, in GiB. */
  readonly minRamGb?: number | undefined;
  /** At least this big a root disk, in GiB. */
  readonly minStorageGb?: number | undefined;
  /** Only this family, such as `AM` (shared AMD CPUs), `AMS` (spot) or `AMD` (dedicated). */
  readonly family?: string | undefined;
  /**
   * Only types your organization can start `count` more servers of right now
   * (their {@link serverTypeAvailability} is `available`). Default `true`.
   */
  readonly available?: boolean | undefined;
  /** How many servers you mean to start, for `available`. Default 1. */
  readonly count?: number | undefined;
}

/**
 * The smallest server type that meets the criteria: fewest vCPUs, then least
 * memory, then smallest disk. Deprecated types are never picked, and by
 * default neither is a type the zone or your quota can't start now. Fails
 * with {@link ReferenceNotFound} when no type qualifies.
 *
 * @see https://betterstack.com/docs/cloud/api/server-types/list-server-types/
 *
 * **Example:** The smallest shared type with 2 vCPUs and 4 GiB
 * ```typescript
 * const type = yield* BetterStack.Cloud.findServerType({ minVcpu: 2, minRamGb: 4, family: "AM" });
 * const server = yield* BetterStack.Cloud.Server("web", {
 *   serverType: type.name!,
 *   image: "ubuntu-26-04",
 *   sshKeys: ["deploy"],
 * });
 * ```
 */
export const findServerType = (criteria: ServerTypeCriteria = {}) =>
  Effect.gen(function* () {
    const types = yield* serverTypes(criteria);
    const wantAvailable = criteria.available ?? true;
    const available = wantAvailable
      ? new Set(
          (yield* serverTypeAvailability({ ...zone(criteria), count: criteria.count }))
            .filter((entry) => entry.status === "available")
            .map((entry) => entry.name),
        )
      : undefined;
    const candidates = types
      .filter(
        (type) =>
          type.name !== undefined &&
          type.availability !== "unavailable" &&
          (criteria.family === undefined || type.family === criteria.family) &&
          (type.vcpu ?? 0) >= (criteria.minVcpu ?? 0) &&
          (type.ramGb ?? 0) >= (criteria.minRamGb ?? 0) &&
          (type.storageGb ?? 0) >= (criteria.minStorageGb ?? 0) &&
          (available === undefined || available.has(type.name)),
      )
      .sort(
        (a, b) =>
          (a.vcpu ?? 0) - (b.vcpu ?? 0) ||
          (a.ramGb ?? 0) - (b.ramGb ?? 0) ||
          (a.storageGb ?? 0) - (b.storageGb ?? 0) ||
          compareVersions(a.name ?? "", b.name ?? ""),
      );
    const [smallest] = candidates;
    if (smallest === undefined) {
      const { availabilityZone: _, ...asked } = criteria;
      return yield* referenceNotFound("serverType", JSON.stringify(asked));
    }
    return smallest;
  });

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

/**
 * Every image you can create a server from in the zone. Its `slug`
 * (`ubuntu-26-04`, …) is what `Cloud.Server`'s `image` takes.
 *
 * @see https://betterstack.com/docs/cloud/api/images/list-images/
 *
 * **Example:**
 * ```typescript
 * const slugs = (yield* BetterStack.Cloud.images()).map((image) => image.slug);
 * ```
 */
export const images = (
  options?: ZoneOptions,
): Effect.Effect<Array<Cloud.Image>, Cloud.ListImageError, BetterStackOpContext> =>
  collect(Cloud.listImage.items({ ...zone(options), perPage: 1000 }));

/**
 * One image by slug. Fails with {@link ReferenceNotFound} when the zone has
 * no such image.
 *
 * @see https://betterstack.com/docs/cloud/api/images/get-image/
 *
 * **Example:**
 * ```typescript
 * const image = yield* BetterStack.Cloud.image("ubuntu-26-04");
 * ```
 */
export const image = (slug: string, options?: ZoneOptions) =>
  Cloud.getImage({ slug, ...zone(options) }).pipe(notFoundAsReference("image", slug));

/** What {@link findImage} looks for. */
export interface ImageCriteria extends ZoneOptions {
  /** The distribution: the slug's prefix before the version, such as `ubuntu` or `debian`. */
  readonly distribution: string;
  /**
   * Only long-term-support releases. For Ubuntu that is an even year and
   * the April release (`ubuntu-24-04`, `ubuntu-26-04`); for other
   * distributions every release counts.
   */
  readonly lts?: boolean | undefined;
}

const isLts = (distribution: string, slug: string) => {
  if (distribution !== "ubuntu") return true;
  const [year, month] = versionParts(slug);
  return year !== undefined && year % 2 === 0 && month === 4;
};

/**
 * The newest image of a distribution: the slug `<distribution>-<version>`
 * with the highest version, optionally LTS releases only. Fails with
 * {@link ReferenceNotFound} when the zone has none.
 *
 * @see https://betterstack.com/docs/cloud/api/images/list-images/
 *
 * **Example:** The newest Ubuntu LTS
 * ```typescript
 * const ubuntu = yield* BetterStack.Cloud.findImage({ distribution: "ubuntu", lts: true });
 * // ubuntu.slug === "ubuntu-26-04"
 * ```
 */
export const findImage = (criteria: ImageCriteria) =>
  Effect.gen(function* () {
    const prefix = `${criteria.distribution}-`;
    const matching = (yield* images(criteria))
      .filter(
        (candidate): candidate is Cloud.Image & { slug: string } =>
          candidate.slug !== undefined &&
          candidate.slug.startsWith(prefix) &&
          /^[\d.-]+$/.test(candidate.slug.slice(prefix.length)) &&
          (!criteria.lts || isLts(criteria.distribution, candidate.slug)),
      )
      .sort((a, b) => compareVersions(b.slug, a.slug));
    const [newest] = matching;
    if (newest === undefined) {
      return yield* referenceNotFound(
        "image",
        `${criteria.distribution}${criteria.lts ? " (LTS)" : ""}`,
      );
    }
    return newest;
  });

// ---------------------------------------------------------------------------
// Managed services: plans ("types") and engine versions
// ---------------------------------------------------------------------------

type TypesOp<T, E> = (
  input: ZoneOptions,
) => Effect.Effect<{ readonly data?: ReadonlyArray<T> | undefined }, E, BetterStackOpContext>;
type TypeOp<T, E> = (
  input: { name: string } & ZoneOptions,
) => Effect.Effect<T, E, BetterStackOpContext>;
type VersionsOp<V, E> = (
  input: ZoneOptions,
) => Effect.Effect<{ readonly versions?: ReadonlyArray<V> | undefined }, E, BetterStackOpContext>;

const listTypes =
  <T, E>(op: TypesOp<T, E>) =>
  (options?: ZoneOptions): Effect.Effect<Array<T>, E, BetterStackOpContext> =>
    Effect.map(op(zone(options)), (response) => [...(response.data ?? [])]);

const getType =
  <T, E extends { readonly _tag: string }>(op: TypeOp<T, E>, kind: ReferenceKind) =>
  (name: string, options?: ZoneOptions) =>
    op({ name, ...zone(options) }).pipe(notFoundAsReference(kind, name));

const listVersions =
  <V, E>(op: VersionsOp<V, E>) =>
  (options?: ZoneOptions): Effect.Effect<Array<V>, E, BetterStackOpContext> =>
    Effect.map(op(zone(options)), (response) => [...(response.versions ?? [])]);

/**
 * The version a new instance gets when you leave its version out (the one
 * the API marks `latest`), else the highest one listed.
 */
const latestVersion =
  <V extends { readonly latest?: boolean | undefined }, E>(
    op: VersionsOp<V, E>,
    versionOf: (version: V) => string | undefined,
    kind: ReferenceKind,
  ) =>
  (options?: ZoneOptions) =>
    Effect.gen(function* () {
      const versions = (yield* listVersions(op)(options)).filter(
        (version) => versionOf(version) !== undefined,
      );
      const marked = versions.find((version) => version.latest === true);
      const highest = [...versions].sort((a, b) =>
        compareVersions(versionOf(b)!, versionOf(a)!),
      )[0];
      const chosen = marked ?? highest;
      if (chosen === undefined) return yield* referenceNotFound(kind, "latest");
      return versionOf(chosen)!;
    });

const engineVersion = (version: { readonly engineVersion?: string | undefined }) =>
  version.engineVersion;

/**
 * Every managed PostgreSQL plan in the zone (`name` is what `Cloud.Postgres`'s
 * `type` takes), with its vCPUs, memory, disk and connection limits.
 *
 * @see https://betterstack.com/docs/cloud/api/postgres-types/list-postgres-types/
 *
 * **Example:**
 * ```typescript
 * const plans = yield* BetterStack.Cloud.postgresTypes();
 * ```
 */
export const postgresTypes = listTypes(Cloud.listPostgresType);

/**
 * One PostgreSQL plan by name. Fails with {@link ReferenceNotFound} when there is none.
 *
 * @see https://betterstack.com/docs/cloud/api/postgres-types/get-postgres-type/
 *
 * **Example:**
 * ```typescript
 * const plan = yield* BetterStack.Cloud.postgresType("PG1");
 * ```
 */
export const postgresType = getType(Cloud.getPostgresType, "postgresType");

/**
 * Every PostgreSQL version you can create an instance with (`engineVersion`
 * is what `Cloud.Postgres`'s `engineVersion` takes).
 *
 * @see https://betterstack.com/docs/cloud/api/postgres-versions/list-postgres-versions/
 *
 * **Example:**
 * ```typescript
 * const versions = (yield* BetterStack.Cloud.postgresVersions()).map((v) => v.engineVersion);
 * ```
 */
export const postgresVersions = listVersions(Cloud.listPostgresVersion);

/**
 * The PostgreSQL version a new instance gets by default (the one the API
 * marks `latest`, else the highest listed), as the string
 * `Cloud.Postgres`'s `engineVersion` takes. Use it to find out which version
 * to write, then write that version as a literal (`engineVersion: "17"`):
 * passing this lookup's result as `engineVersion` would follow every new
 * release, and a higher `engineVersion` upgrades the instance in place,
 * irreversibly, on the next deploy.
 *
 * @see https://betterstack.com/docs/cloud/api/postgres-versions/list-postgres-versions/
 *
 * **Example:**
 * ```typescript
 * const engineVersion = yield* BetterStack.Cloud.latestPostgresVersion();
 * ```
 */
export const latestPostgresVersion = latestVersion(
  Cloud.listPostgresVersion,
  engineVersion,
  "postgresVersion",
);

/**
 * Every managed MySQL plan in the zone (`name` is what `Cloud.MySQL`'s `type` takes).
 *
 * @see https://betterstack.com/docs/cloud/api/mysql-types/list-mysql-types/
 *
 * **Example:**
 * ```typescript
 * const plans = yield* BetterStack.Cloud.mysqlTypes();
 * ```
 */
export const mysqlTypes = listTypes(Cloud.listMysqlType);

/**
 * One MySQL plan by name. Fails with {@link ReferenceNotFound} when there is none.
 *
 * @see https://betterstack.com/docs/cloud/api/mysql-types/get-mysql-type/
 *
 * **Example:**
 * ```typescript
 * const plan = yield* BetterStack.Cloud.mysqlType("MY1");
 * ```
 */
export const mysqlType = getType(Cloud.getMysqlType, "mysqlType");

/**
 * Every MySQL version you can create an instance with.
 *
 * @see https://betterstack.com/docs/cloud/api/mysql-versions/list-mysql-versions/
 *
 * **Example:**
 * ```typescript
 * const versions = yield* BetterStack.Cloud.mysqlVersions();
 * ```
 */
export const mysqlVersions = listVersions(Cloud.listMysqlVersion);

/**
 * The MySQL version a new instance gets by default, as the string
 * `Cloud.MySQL`'s `engineVersion` takes.
 *
 * @see https://betterstack.com/docs/cloud/api/mysql-versions/list-mysql-versions/
 *
 * **Example:**
 * ```typescript
 * const engineVersion = yield* BetterStack.Cloud.latestMysqlVersion();
 * ```
 */
export const latestMysqlVersion = latestVersion(
  Cloud.listMysqlVersion,
  engineVersion,
  "mysqlVersion",
);

/**
 * Every managed ClickHouse plan in the zone (`name` is what `Cloud.ClickHouse`'s `type` takes).
 *
 * @see https://betterstack.com/docs/cloud/api/clickhouse-types/list-clickhouse-types/
 *
 * **Example:**
 * ```typescript
 * const plans = yield* BetterStack.Cloud.clickhouseTypes();
 * ```
 */
export const clickhouseTypes = listTypes(Cloud.listClickhouseType);

/**
 * One ClickHouse plan by name. Fails with {@link ReferenceNotFound} when there is none.
 *
 * @see https://betterstack.com/docs/cloud/api/clickhouse-types/get-clickhouse-type/
 *
 * **Example:**
 * ```typescript
 * const plan = yield* BetterStack.Cloud.clickhouseType("CH1");
 * ```
 */
export const clickhouseType = getType(Cloud.getClickhouseType, "clickhouseType");

/**
 * Every ClickHouse version you can create an instance with.
 *
 * @see https://betterstack.com/docs/cloud/api/clickhouse-versions/list-clickhouse-versions/
 *
 * **Example:**
 * ```typescript
 * const versions = yield* BetterStack.Cloud.clickhouseVersions();
 * ```
 */
export const clickhouseVersions = listVersions(Cloud.listClickhouseVersion);

/**
 * The ClickHouse version a new instance gets by default.
 *
 * @see https://betterstack.com/docs/cloud/api/clickhouse-versions/list-clickhouse-versions/
 *
 * **Example:**
 * ```typescript
 * const engineVersion = yield* BetterStack.Cloud.latestClickhouseVersion();
 * ```
 */
export const latestClickhouseVersion = latestVersion(
  Cloud.listClickhouseVersion,
  engineVersion,
  "clickhouseVersion",
);

/**
 * Every managed Kafka cluster type in the zone (`name` is what `Cloud.Kafka`'s `type` takes).
 *
 * @see https://betterstack.com/docs/cloud/api/kafka-types/list-kafka-types/
 *
 * **Example:**
 * ```typescript
 * const types = yield* BetterStack.Cloud.kafkaTypes();
 * ```
 */
export const kafkaTypes = listTypes(Cloud.listKafkaType);

/**
 * One Kafka type by name. Fails with {@link ReferenceNotFound} when there is none.
 *
 * @see https://betterstack.com/docs/cloud/api/kafka-types/get-kafka-type/
 *
 * **Example:**
 * ```typescript
 * const type = yield* BetterStack.Cloud.kafkaType("KA1");
 * ```
 */
export const kafkaType = getType(Cloud.getKafkaType, "kafkaType");

/**
 * Every Kafka version you can create a cluster with.
 *
 * @see https://betterstack.com/docs/cloud/api/kafka-versions/list-kafka-versions/
 *
 * **Example:**
 * ```typescript
 * const versions = yield* BetterStack.Cloud.kafkaVersions();
 * ```
 */
export const kafkaVersions = listVersions(Cloud.listKafkaVersion);

/**
 * The Kafka version a new cluster gets by default.
 *
 * @see https://betterstack.com/docs/cloud/api/kafka-versions/list-kafka-versions/
 *
 * **Example:**
 * ```typescript
 * const engineVersion = yield* BetterStack.Cloud.latestKafkaVersion();
 * ```
 */
export const latestKafkaVersion = latestVersion(
  Cloud.listKafkaVersion,
  engineVersion,
  "kafkaVersion",
);

/**
 * Every managed Valkey type in the zone (`name` is what `Cloud.Valkey`'s `type` takes).
 *
 * @see https://betterstack.com/docs/cloud/api/valkey-types/list-valkey-types/
 *
 * **Example:**
 * ```typescript
 * const types = yield* BetterStack.Cloud.valkeyTypes();
 * ```
 */
export const valkeyTypes = listTypes(Cloud.listValkeyType);

/**
 * One Valkey type by name. Fails with {@link ReferenceNotFound} when there is none.
 *
 * @see https://betterstack.com/docs/cloud/api/valkey-types/get-valkey-type/
 *
 * **Example:**
 * ```typescript
 * const type = yield* BetterStack.Cloud.valkeyType("VK1");
 * ```
 */
export const valkeyType = getType(Cloud.getValkeyType, "valkeyType");

/**
 * Every Valkey version you can create an instance with.
 *
 * @see https://betterstack.com/docs/cloud/api/valkey-versions/list-valkey-versions/
 *
 * **Example:**
 * ```typescript
 * const versions = yield* BetterStack.Cloud.valkeyVersions();
 * ```
 */
export const valkeyVersions = listVersions(Cloud.listValkeyVersion);

/**
 * The Valkey version a new instance gets by default.
 *
 * @see https://betterstack.com/docs/cloud/api/valkey-versions/list-valkey-versions/
 *
 * **Example:**
 * ```typescript
 * const engineVersion = yield* BetterStack.Cloud.latestValkeyVersion();
 * ```
 */
export const latestValkeyVersion = latestVersion(
  Cloud.listValkeyVersion,
  engineVersion,
  "valkeyVersion",
);

/**
 * Every object cache type in the zone (`name` is what `Cloud.ObjectCache`'s `type` takes).
 *
 * @see https://betterstack.com/docs/cloud/api/object-cache-types/list-object-cache-types/
 *
 * **Example:**
 * ```typescript
 * const types = yield* BetterStack.Cloud.objectCacheTypes();
 * ```
 */
export const objectCacheTypes = listTypes(Cloud.listObjectCacheType);

/**
 * One object cache type by name. Fails with {@link ReferenceNotFound} when there is none.
 *
 * @see https://betterstack.com/docs/cloud/api/object-cache-types/get-object-cache-type/
 *
 * **Example:**
 * ```typescript
 * const type = yield* BetterStack.Cloud.objectCacheType("OP100");
 * ```
 */
export const objectCacheType = getType(Cloud.getObjectCacheType, "objectCacheType");

/**
 * Every load balancer type in the zone (`name` is what `Cloud.LoadBalancer`'s
 * `type` takes), with its service, target, certificate and connection limits.
 *
 * @see https://betterstack.com/docs/cloud/api/load-balancer-types/list-load-balancer-types/
 *
 * **Example:**
 * ```typescript
 * const types = yield* BetterStack.Cloud.loadBalancerTypes();
 * ```
 */
export const loadBalancerTypes = listTypes(Cloud.listLoadBalancerType);

/**
 * One load balancer type by name. Fails with {@link ReferenceNotFound} when there is none.
 *
 * @see https://betterstack.com/docs/cloud/api/load-balancer-types/get-load-balancer-type/
 *
 * **Example:**
 * ```typescript
 * const type = yield* BetterStack.Cloud.loadBalancerType("LB1");
 * ```
 */
export const loadBalancerType = getType(Cloud.getLoadBalancerType, "loadBalancerType");

/**
 * Every Kubernetes version you can create a cluster with (`version` is what
 * `Cloud.KubernetesCluster`'s `version` takes; `build` is the exact build).
 *
 * @see https://betterstack.com/docs/cloud/api/kubernetes-versions/list-kubernetes-versions/
 *
 * **Example:**
 * ```typescript
 * const versions = yield* BetterStack.Cloud.kubernetesVersions();
 * ```
 */
export const kubernetesVersions = listVersions(Cloud.listKubernetesVersion);

/**
 * The Kubernetes version a new cluster gets by default, as the string
 * `Cloud.KubernetesCluster`'s `version` takes.
 *
 * @see https://betterstack.com/docs/cloud/api/kubernetes-versions/list-kubernetes-versions/
 *
 * **Example:**
 * ```typescript
 * const version = yield* BetterStack.Cloud.latestKubernetesVersion();
 * ```
 */
export const latestKubernetesVersion = latestVersion(
  Cloud.listKubernetesVersion,
  (version) => version.version,
  "kubernetesVersion",
);

// ---------------------------------------------------------------------------
// Quota and addresses
// ---------------------------------------------------------------------------

/**
 * Your organization's limits in the zone and how much of each it uses:
 * servers and vCPUs per tier, memory, volumes, networks, IPs, snapshots,
 * request rates, … Each entry is `{ default, limit, used }` (`used` is
 * `null` for a rate or a per-object limit). Check headroom before a deploy
 * that creates billable resources.
 *
 * @see https://betterstack.com/docs/cloud/api/quotas/get-quota/
 *
 * **Example:**
 * ```typescript
 * const { networks } = yield* BetterStack.Cloud.quota();
 * const left = (networks?.limit ?? 0) - (networks?.used ?? 0);
 * ```
 */
export const quota = (
  options?: ZoneOptions,
): Effect.Effect<Cloud.Quota, Cloud.GetQuotaError, BetterStackOpContext> =>
  Cloud.getQuota(zone(options));

/** Options of {@link ips}. */
export interface IpOptions extends ZoneOptions {
  /** Only addresses whose IP, reverse DNS name, server, network or reserved IP name contains this text (ignoring case). */
  readonly query?: string | undefined;
}

/**
 * Every address your organization holds in the zone: the public and private
 * addresses of its servers and the reserved IPs, with the server, network or
 * reservation each belongs to.
 *
 * @see https://betterstack.com/docs/cloud/api/ips/list-ips/
 *
 * **Example:**
 * ```typescript
 * const publicV4 = (yield* BetterStack.Cloud.ips())
 *   .filter((ip) => ip.visibility === "public" && ip.type === "ipv4")
 *   .map((ip) => ip.ip);
 * ```
 */
export const ips = (
  options?: IpOptions,
): Effect.Effect<Array<Cloud.Ip>, Cloud.ListIpError, BetterStackOpContext> =>
  collect(
    Cloud.listIp.items({
      ...zone(options),
      ...(options?.query === undefined ? {} : { query: options.query }),
      perPage: 1000,
    }),
  );
