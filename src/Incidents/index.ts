/**
 * Better Stack Incidents resources — the Incidents (Uptime) API, `uptime.betterstack.com`: monitors, heartbeats, status pages, on-call, escalation policies, integrations.
 *
 * Adding a resource `src/Incidents/<Resource>.ts` takes three insertions here:
 * `export * from "./<Resource>.ts";`, its resource class in {@link resources},
 * and its `<Resource>Provider()` layer in {@link providers}.
 */
import * as Layer from "effect/Layer";
import { AmazonSnsIntegration, AmazonSnsIntegrationProvider } from "./AmazonSnsIntegration.ts";
import {
  AwsCloudWatchIntegration,
  AwsCloudWatchIntegrationProvider,
} from "./AwsCloudWatchIntegration.ts";
import { AzureIntegration, AzureIntegrationProvider } from "./AzureIntegration.ts";
import { CatalogRecord, CatalogRecordProvider } from "./CatalogRecord.ts";
import { CatalogRelation, CatalogRelationProvider } from "./CatalogRelation.ts";
import { DatadogIntegration, DatadogIntegrationProvider } from "./DatadogIntegration.ts";
import { ElasticIntegration, ElasticIntegrationProvider } from "./ElasticIntegration.ts";
import { EscalationPolicy, EscalationPolicyProvider } from "./EscalationPolicy.ts";
import { EscalationPolicyGroup, EscalationPolicyGroupProvider } from "./EscalationPolicyGroup.ts";
import {
  GoogleMonitoringIntegration,
  GoogleMonitoringIntegrationProvider,
} from "./GoogleMonitoringIntegration.ts";
import { GrafanaIntegration, GrafanaIntegrationProvider } from "./GrafanaIntegration.ts";
import { Heartbeat, HeartbeatProvider } from "./Heartbeat.ts";
import { HeartbeatGroup, HeartbeatGroupProvider } from "./HeartbeatGroup.ts";
import {
  IncomingEmailIntegration,
  IncomingEmailIntegrationProvider,
} from "./IncomingEmailIntegration.ts";
import {
  IncomingWebhookIntegration,
  IncomingWebhookIntegrationProvider,
} from "./IncomingWebhookIntegration.ts";
import { JiraIntegration, JiraIntegrationProvider } from "./JiraIntegration.ts";
import { LinearIntegration, LinearIntegrationProvider } from "./LinearIntegration.ts";
import { Metadata, MetadataProvider } from "./Metadata.ts";
import { Monitor, MonitorProvider } from "./Monitor.ts";
import { MonitorGroup, MonitorGroupProvider } from "./MonitorGroup.ts";
import { NewRelicIntegration, NewRelicIntegrationProvider } from "./NewRelicIntegration.ts";
import { OnCallRotation, OnCallRotationProvider } from "./OnCallRotation.ts";
import { OnCallSchedule, OnCallScheduleProvider } from "./OnCallSchedule.ts";
import {
  OutgoingEmailIntegration,
  OutgoingEmailIntegrationProvider,
} from "./OutgoingEmailIntegration.ts";
import {
  OutgoingPagerDutyIntegration,
  OutgoingPagerDutyIntegrationProvider,
} from "./OutgoingPagerDutyIntegration.ts";
import {
  OutgoingWebhookIntegration,
  OutgoingWebhookIntegrationProvider,
} from "./OutgoingWebhookIntegration.ts";
import { PrometheusIntegration, PrometheusIntegrationProvider } from "./PrometheusIntegration.ts";
import { Severity, SeverityProvider } from "./Severity.ts";
import { SeverityGroup, SeverityGroupProvider } from "./SeverityGroup.ts";
import {
  SplunkOnCallIntegration,
  SplunkOnCallIntegrationProvider,
} from "./SplunkOnCallIntegration.ts";
import { StatusPage, StatusPageProvider } from "./StatusPage.ts";
import { StatusPageGroup, StatusPageGroupProvider } from "./StatusPageGroup.ts";
import { StatusPageResource, StatusPageResourceProvider } from "./StatusPageResource.ts";
import { StatusPageSection, StatusPageSectionProvider } from "./StatusPageSection.ts";
import { StatusPageSubscriber, StatusPageSubscriberProvider } from "./StatusPageSubscriber.ts";

export * from "./AcknowledgeIncident.ts";
export * from "./AcknowledgeIncidentHttp.ts";
export * from "./AmazonSnsIntegration.ts";
export * from "./AwsCloudWatchIntegration.ts";
export * from "./AzureIntegration.ts";
export * from "./CatalogRecord.ts";
export * from "./CatalogRelation.ts";
export * from "./CreateIncident.ts";
export * from "./CreateIncidentHttp.ts";
export * from "./CreateStatusReport.ts";
export * from "./CreateStatusReportHttp.ts";
export * from "./CreateStatusUpdate.ts";
export * from "./CreateStatusUpdateHttp.ts";
export * from "./DatadogIntegration.ts";
export * from "./ElasticIntegration.ts";
export * from "./EscalationPolicy.ts";
export * from "./EscalationPolicyGroup.ts";
export * from "./FailHeartbeat.ts";
export * from "./FailHeartbeatHttp.ts";
export * from "./GoogleMonitoringIntegration.ts";
export * from "./GrafanaIntegration.ts";
export * from "./Heartbeat.ts";
export * from "./HeartbeatGroup.ts";
export * from "./IncomingEmailIntegration.ts";
export * from "./IncomingWebhookIntegration.ts";
export type {
  AlertField,
  AlertingProps,
  AlertRule,
  AlertRuleType,
  IntegrationLookup,
} from "./integrationFields.ts";
export * from "./JiraIntegration.ts";
export * from "./LinearIntegration.ts";
export * from "./Metadata.ts";
export * from "./Monitor.ts";
export * from "./MonitorGroup.ts";
export * from "./NewRelicIntegration.ts";
export * from "./OnCallRotation.ts";
export * from "./OnCallSchedule.ts";
export * from "./OutgoingEmailIntegration.ts";
export * from "./OutgoingPagerDutyIntegration.ts";
export * from "./OutgoingWebhookIntegration.ts";
export * from "./PrometheusIntegration.ts";
export * from "./Reference.ts";
export * from "./ReportHeartbeat.ts";
export * from "./ReportHeartbeatHttp.ts";
export * from "./ResolveIncident.ts";
export * from "./ResolveIncidentHttp.ts";
export * from "./SendHeartbeat.ts";
export * from "./SendHeartbeatHttp.ts";
export * from "./Severity.ts";
export * from "./SeverityGroup.ts";
export * from "./SplunkOnCallIntegration.ts";
export * from "./StatusPage.ts";
export * from "./StatusPageGroup.ts";
export * from "./StatusPageResource.ts";
export * from "./StatusPageSection.ts";
export * from "./StatusPageSubscriber.ts";

/**
 * The Incidents resource classes, registered in the BetterStack provider
 * collection by `providers()` in `src/Providers.ts`.
 */
export const resources = [
  AmazonSnsIntegration,
  AwsCloudWatchIntegration,
  AzureIntegration,
  CatalogRecord,
  CatalogRelation,
  DatadogIntegration,
  ElasticIntegration,
  EscalationPolicy,
  EscalationPolicyGroup,
  GoogleMonitoringIntegration,
  GrafanaIntegration,
  Heartbeat,
  HeartbeatGroup,
  IncomingEmailIntegration,
  IncomingWebhookIntegration,
  JiraIntegration,
  LinearIntegration,
  Metadata,
  Monitor,
  MonitorGroup,
  NewRelicIntegration,
  OnCallRotation,
  OnCallSchedule,
  OutgoingEmailIntegration,
  OutgoingPagerDutyIntegration,
  OutgoingWebhookIntegration,
  PrometheusIntegration,
  Severity,
  SeverityGroup,
  SplunkOnCallIntegration,
  StatusPage,
  StatusPageGroup,
  StatusPageResource,
  StatusPageSection,
  StatusPageSubscriber,
] as const;

/**
 * The Incidents resource provider layers, merged into the package-wide
 * `BetterStack.providers()`. Not a complete provider layer on its own: the
 * SDK credentials, HTTP client and retry policy come from `providers()`.
 */
export const providers = () =>
  Layer.mergeAll(
    AmazonSnsIntegrationProvider(),
    AwsCloudWatchIntegrationProvider(),
    AzureIntegrationProvider(),
    CatalogRecordProvider(),
    CatalogRelationProvider(),
    DatadogIntegrationProvider(),
    ElasticIntegrationProvider(),
    EscalationPolicyProvider(),
    EscalationPolicyGroupProvider(),
    GoogleMonitoringIntegrationProvider(),
    GrafanaIntegrationProvider(),
    HeartbeatProvider(),
    HeartbeatGroupProvider(),
    IncomingEmailIntegrationProvider(),
    IncomingWebhookIntegrationProvider(),
    JiraIntegrationProvider(),
    LinearIntegrationProvider(),
    MetadataProvider(),
    MonitorProvider(),
    MonitorGroupProvider(),
    NewRelicIntegrationProvider(),
    OnCallRotationProvider(),
    OnCallScheduleProvider(),
    OutgoingEmailIntegrationProvider(),
    OutgoingPagerDutyIntegrationProvider(),
    OutgoingWebhookIntegrationProvider(),
    PrometheusIntegrationProvider(),
    SeverityProvider(),
    SeverityGroupProvider(),
    SplunkOnCallIntegrationProvider(),
    StatusPageProvider(),
    StatusPageGroupProvider(),
    StatusPageResourceProvider(),
    StatusPageSectionProvider(),
    StatusPageSubscriberProvider(),
  );
