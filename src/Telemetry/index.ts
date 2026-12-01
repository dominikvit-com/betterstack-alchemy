/**
 * Better Stack Telemetry resources — the Telemetry API, `telemetry.betterstack.com`: sources, collectors, dashboards, alerts, metrics.
 *
 * Adding a resource `src/Telemetry/<Resource>.ts` takes three insertions here:
 * `export * from "./<Resource>.ts";`, its resource class in {@link resources},
 * and its `<Resource>Provider()` layer in {@link providers}.
 */
import * as Layer from "effect/Layer";
import { Alert, AlertProvider } from "./Alert.ts";
import {
  AwsLogGroupSubscription,
  AwsLogGroupSubscriptionProvider,
} from "./AwsLogGroupSubscription.ts";
import { Collector, CollectorProvider } from "./Collector.ts";
import { CollectorTarget, CollectorTargetProvider } from "./CollectorTarget.ts";
import { Connection, ConnectionProvider } from "./Connection.ts";
import { Dashboard, DashboardProvider } from "./Dashboard.ts";
import { DashboardChart, DashboardChartProvider } from "./DashboardChart.ts";
import { DashboardGroup, DashboardGroupProvider } from "./DashboardGroup.ts";
import { DashboardSection, DashboardSectionProvider } from "./DashboardSection.ts";
import { Exploration, ExplorationProvider } from "./Exploration.ts";
import { ExplorationGroup, ExplorationGroupProvider } from "./ExplorationGroup.ts";
import { ExtractedMetric, ExtractedMetricProvider } from "./ExtractedMetric.ts";
import { Source, SourceProvider } from "./Source.ts";
import { SourceAwsAccount, SourceAwsAccountProvider } from "./SourceAwsAccount.ts";
import { SourceGcpProject, SourceGcpProjectProvider } from "./SourceGcpProject.ts";
import { SourceGroup, SourceGroupProvider } from "./SourceGroup.ts";

export * from "./Alert.ts";
export * from "./AwsLogGroupSubscription.ts";
export * as Chart from "./Chart.ts";
export * from "./Collector.ts";
export * from "./CollectorTarget.ts";
export * from "./Connection.ts";
export { CustomBucketImmutable } from "./customBucket.ts";
export * from "./Dashboard.ts";
export * from "./DashboardChart.ts";
export * from "./DashboardGroup.ts";
export * from "./DashboardSection.ts";
export * from "./Exploration.ts";
export * from "./ExplorationGroup.ts";
export * from "./Export.ts";
export * from "./ExtractedMetric.ts";
export * from "./IngestLogs.ts";
export * from "./IngestLogsHttp.ts";
export * from "./IngestMetrics.ts";
export * from "./IngestMetricsHttp.ts";
export * from "./OtelHeaders.ts";
export * from "./Query.ts";
export * from "./QueryHttp.ts";
export * from "./Reference.ts";
export * from "./ShipLogs.ts";
export * from "./Source.ts";
export * from "./SourceAwsAccount.ts";
export * from "./SourceGcpProject.ts";
export * from "./SourceGroup.ts";

/**
 * The Telemetry resource classes, registered in the BetterStack provider
 * collection by `providers()` in `src/Providers.ts`.
 */
export const resources = [
  Alert,
  AwsLogGroupSubscription,
  Collector,
  CollectorTarget,
  Connection,
  Dashboard,
  DashboardChart,
  DashboardGroup,
  DashboardSection,
  Exploration,
  ExplorationGroup,
  ExtractedMetric,
  Source,
  SourceAwsAccount,
  SourceGcpProject,
  SourceGroup,
] as const;

/**
 * The Telemetry resource provider layers, merged into the package-wide
 * `BetterStack.providers()`. Not a complete provider layer on its own: the
 * SDK credentials, HTTP client and retry policy come from `providers()`.
 */
export const providers = () =>
  Layer.mergeAll(
    AlertProvider(),
    AwsLogGroupSubscriptionProvider(),
    CollectorProvider(),
    CollectorTargetProvider(),
    ConnectionProvider(),
    DashboardProvider(),
    DashboardChartProvider(),
    DashboardGroupProvider(),
    DashboardSectionProvider(),
    ExplorationProvider(),
    ExplorationGroupProvider(),
    ExtractedMetricProvider(),
    SourceProvider(),
    SourceAwsAccountProvider(),
    SourceGcpProjectProvider(),
    SourceGroupProvider(),
  );
