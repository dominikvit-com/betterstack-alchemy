import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { crud } from "../internal/crud.ts";
import { listWithParent, withParent } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";

/** Props of {@link CollectorTarget}. */
export interface CollectorTargetProps
  extends Omit<Telemetry.CreateCollectorTargetRequest, "teamId">, TeamProp {}

/** Attributes of {@link CollectorTarget}: the target as the API returns it, with its collector. */
export interface CollectorTargetAttributes extends Telemetry.CollectorTarget {
  /** The collector that scrapes the target. */
  collectorId: string;
}

/** Props for {@link CollectorTarget.lookup}: find a target this stack doesn't manage. */
export interface CollectorTargetLookup {
  /** The collector it belongs to. */
  collectorId: string;
  /** The target's id. */
  id: string;
  /** Team that owns the collector, such as `t123`. Defaults to the credentials' team. */
  teamId?: string;
}

export type CollectorTarget = Resource<
  "BetterStack.Telemetry.CollectorTarget",
  CollectorTargetProps,
  CollectorTargetAttributes,
  never,
  Providers,
  CollectorTargetLookup
>;

/**
 * A database or process a {@link Collector} scrapes for metrics: Postgres,
 * PgBouncer, MySQL, Redis, MongoDB, Memcached, Elasticsearch, nginx,
 * Apache, Kafka, Traefik or a Prometheus endpoint (`kind`).
 *
 * `password` and `apiKey` are `Redacted` and never returned: changes are
 * detected against the previous deploy's props. Removing `password`,
 * `apiKey`, `username`, `port` or `listenIp` from the config clears it.
 * `collectorId` and `kind` replace the target when changed. An update to a
 * connection setting sets `status` back to `pending` until the collector
 * checks the target again.
 *
 * @see https://betterstack.com/docs/logs/api/list-collector-metrics-targets/
 *
 * ### Scraping a database
 * **Example:** A Postgres target with credentials
 * ```typescript
 * const collector = yield* BetterStack.Telemetry.Collector("db-hosts", { platform: "docker" });
 * yield* BetterStack.Telemetry.CollectorTarget("orders-db", {
 *   collectorId: collector.id,
 *   kind: "postgres",
 *   host: "orders-db.internal",
 *   port: 5432,
 *   username: "metrics",
 *   password: Redacted.make(process.env.ORDERS_DB_METRICS_PASSWORD ?? ""),
 *   sslMode: "require",
 * });
 * ```
 *
 * ### Scraping a Prometheus endpoint
 * **Example:** A service's `/metrics`
 * ```typescript
 * yield* BetterStack.Telemetry.CollectorTarget("api-metrics", {
 *   collectorId: collector.id,
 *   kind: "prometheus",
 *   host: "api.internal",
 *   service: "api",
 *   endpoint: "http://api.internal:9090/metrics",
 * });
 * ```
 *
 * @resource
 * @product Telemetry
 */
export const CollectorTarget = Resource<CollectorTarget>("BetterStack.Telemetry.CollectorTarget");

const parent = ["collectorId"] as const;

export const CollectorTargetProvider = () =>
  crud(CollectorTarget, {
    ops: {
      create: withParent(Telemetry.createCollectorTarget, parent),
      read: withParent(Telemetry.getCollectorTarget, parent),
      update: Telemetry.updateCollectorTarget,
      delete: Telemetry.deleteCollectorTarget,
      list: listWithParent(Telemetry.listCollectorTarget, parent),
    },
    key: (target) => ({ collectorId: target.collectorId, id: target.id }),
    nullOnRemove: ["apiKey", "listenIp", "password", "port", "username"],
    lookup: { key: ({ collectorId, id }) => ({ collectorId, id }) },
    list: {
      parents: Telemetry.listCollector.items({}).pipe(
        Stream.runCollect,
        Effect.map((collectors) =>
          Array.from(collectors, (collector) => ({ collectorId: collector.id })),
        ),
      ),
    },
    stables: ["id", "collectorId", "teamId", "kind", "createdAt"],
  });
