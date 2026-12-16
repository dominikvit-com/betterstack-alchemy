import { Resource } from "alchemy/Resource";
import { syncConnectedSources } from "../internal/connectedSources.ts";
import { crud } from "../internal/crud.ts";
import { matchesPrevious } from "../internal/fields.ts";
import type { TeamProp } from "../internal/scope.ts";
import type { Providers } from "../Providers.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";
import { customBucketInPlace } from "./customBucket.ts";

/** Props of {@link Collector}. */
export interface CollectorProps
  extends
    Omit<Telemetry.CreateCollectorRequest, "teamId" | "name">,
    Pick<Telemetry.UpdateCollectorRequest, "connectedSourceIds" | "serviceFields">,
    TeamProp {
  /** Collector name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link Collector}: the collector as the API returns it. */
export interface CollectorAttributes extends Telemetry.Collector {}

/** Props for {@link Collector.lookup}: find a collector this stack doesn't manage. */
export type CollectorLookup =
  | {
      /** The collector's id. */
      id: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The collector's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type Collector = Resource<
  "BetterStack.Telemetry.Collector",
  CollectorProps,
  CollectorAttributes,
  never,
  Providers,
  CollectorLookup
>;

/**
 * A Better Stack Collector: the agent you run on a host (`docker`), a Docker
 * Swarm (`swarm`) or a Kubernetes cluster (`kubernetes`) that collects logs,
 * metrics and traces — with eBPF when enabled — and sends them to its own
 * source (`sourceId`). Deploy it with its `secret` (a `Redacted` value),
 * following `installationGuideUrl`; add scrape targets with
 * {@link CollectorTarget}.
 *
 * `name` defaults to a generated unique name. `platform`, `dataRegion` and
 * `teamId` replace the collector when changed. `connectedSourceIds` and
 * `serviceFields` can only be set by an update, so they are applied right
 * after create. `connectedSourceIds` is compared against the previous
 * deploy, and dropping an id disconnects it (see {@link Source}). Removing
 * `note`, a transformation, `sourceGroupId` or `userVectorConfig` from the
 * config clears it. `configuration` changes only the components you send.
 * `customBucket` is set on create; afterwards only its key pair can be
 * rotated (any other change, `null` included, fails with
 * `CustomBucketImmutable`; leaving it out sends nothing).
 *
 * @see https://betterstack.com/docs/logs/api/create-a-collector/
 * @see https://betterstack.com/docs/logs/collector/
 *
 * ### Creating a collector
 * **Example:** A Docker host with host metrics and container logs
 * ```typescript
 * const collector = yield* BetterStack.Telemetry.Collector("hosts", {
 *   platform: "docker",
 *   note: "Production hosts",
 *   configuration: {
 *     components: { logsDocker: true, metricsHostOs: true, ebpfMetrics: false },
 *     logsSampleRate: 50,
 *   },
 * });
 * ```
 *
 * ### Installing it
 * The `secret` is what the installer authenticates with; hand it to the
 * install step as a secret, never as plain text.
 *
 * **Example:** The values an install step needs
 * ```typescript
 * const install = {
 *   COLLECTOR_SECRET: collector.secret,
 *   guide: collector.installationGuideUrl,
 * };
 * ```
 *
 * @resource
 * @product Telemetry
 */
export const Collector = Resource<Collector>("BetterStack.Telemetry.Collector");

export const CollectorProvider = () =>
  crud(Collector, {
    ops: {
      create: Telemetry.createCollector,
      read: Telemetry.getCollector,
      update: Telemetry.updateCollector,
      delete: Telemetry.deleteCollector,
      list: Telemetry.listCollector,
    },
    key: (collector) => ({ id: collector.id }),
    physicalName: { prop: "name" },
    nullOnRemove: [
      "collectorLogsTransformation",
      "collectorMetricsTransformation",
      "collectorTracesTransformation",
      "ingestionLogsTransformation",
      "ingestionTracesTransformation",
      "note",
      "sourceGroupId",
      "userVectorConfig",
    ],
    // Compared against the previous deploy, not the live collector: the API
    // answers every component with its default (an update changes only the
    // ones sent), and connections it made transitively.
    inPlace: {
      configuration: {
        onCreate: true,
        set: (collector, configuration) =>
          Telemetry.updateCollector({ id: collector.id, teamId: collector.teamId, configuration }),
      },
      // Compared against the previous deploy: the API also lists connections other
      // sources declared (see Source).
      connectedSourceIds: {
        onCreate: true,
        matches: matchesPrevious,
        set: (collector, desired, previous) =>
          syncConnectedSources(desired, previous, (connectedSourceIds) =>
            Telemetry.updateCollector({
              id: collector.id,
              teamId: collector.teamId,
              connectedSourceIds: [...connectedSourceIds],
            }),
          ),
      },
      customBucket: customBucketInPlace("BetterStack.Telemetry.Collector", (collector, keys) =>
        Telemetry.updateCollector({
          id: collector.id,
          teamId: collector.teamId,
          customBucket: keys,
        }),
      ),
    },
    // Adopt a collector with the same explicit name and platform.
    adoptBy: {
      match: (props) =>
        props.name === undefined
          ? undefined
          : (collector) => collector.name === props.name && collector.platform === props.platform,
    },
    lookup: { match: (lookup, collector) => "name" in lookup && collector.name === lookup.name },
    stables: ["id", "teamId", "createdAt", "platform", "dataRegion", "sourceId"],
  });
