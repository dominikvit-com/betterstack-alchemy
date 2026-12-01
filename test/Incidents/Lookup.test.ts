/**
 * The lookup audit for every Incidents resource (offline only): each row
 * seeds an object (and its parent) in the mock, looks it up through the
 * resource's provider by its key (with parent ids), and misses. Plus: a
 * looked-up escalation policy binds into a `Monitor` like a declared one.
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import { mock, mode, providers } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const options = { tags: ["provider:betterstack:incidents", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(mode !== "offline");

const API = "incidents" as const;

interface Parent {
  readonly seed: string;
  /** The mock's path variable for the parent. */
  readonly param: string;
  /** The lookup member that names the parent. */
  readonly prop: string;
  readonly attrs?: Record<string, unknown>;
}

interface Row {
  readonly resource: any;
  readonly seed: string;
  readonly attrs?: Record<string, unknown>;
  readonly parent?: Parent;
  /** Lookup props for the seeded object (default `{ ...parent, id }`). */
  readonly byKey?: (id: string, parentId: string | undefined) => Record<string, unknown>;
  /** The same props pointing at nothing. */
  readonly miss?: (id: string, parentId: string | undefined) => Record<string, unknown>;
  /** What the found attributes must carry: `[member, expected value]` (default `["id", id]`). */
  readonly expect?: (id: string, parentId: string | undefined) => readonly [string, string];
}

const policyParent = (seed: string, param: string, prop: string): Parent => ({ seed, param, prop });
const integration = (name: string, attrs: Record<string, unknown> = {}): Row => ({
  resource: (BetterStack.Incidents as any)[name],
  seed: `Incidents.${name}`,
  attrs: { name: `lookup-${name}`, ...attrs },
});

const rows: ReadonlyArray<Row> = [
  integration("AmazonSnsIntegration"),
  integration("AwsCloudWatchIntegration"),
  integration("AzureIntegration"),
  {
    resource: BetterStack.Incidents.CatalogRecord,
    seed: "Incidents.CatalogRecord",
    parent: policyParent("Incidents.CatalogRelation", "catalog_relation_id", "catalogRelationId"),
  },
  {
    resource: BetterStack.Incidents.CatalogRelation,
    seed: "Incidents.CatalogRelation",
    attrs: { name: "lookup-rel" },
  },
  integration("DatadogIntegration"),
  integration("ElasticIntegration"),
  {
    resource: BetterStack.Incidents.EscalationPolicy,
    seed: "Incidents.EscalationPolicy",
    attrs: { name: "lookup-policy" },
  },
  {
    resource: BetterStack.Incidents.EscalationPolicyGroup,
    seed: "Incidents.EscalationPolicyGroup",
    attrs: { name: "lookup-policy-group" },
  },
  integration("GoogleMonitoringIntegration"),
  integration("GrafanaIntegration"),
  {
    resource: BetterStack.Incidents.Heartbeat,
    seed: "Incidents.Heartbeat",
    attrs: { name: "lookup-hb", period: 60, grace: 0 },
  },
  {
    resource: BetterStack.Incidents.HeartbeatGroup,
    seed: "Incidents.HeartbeatGroup",
    attrs: { name: "lookup-hbg" },
  },
  integration("IncomingEmailIntegration"),
  integration("IncomingWebhookIntegration"),
  integration("JiraIntegration"),
  integration("LinearIntegration"),
  {
    resource: BetterStack.Incidents.Metadata,
    seed: "Incidents.Metadata",
    attrs: {
      key: "lookup-key",
      owner_type: "Monitor",
      owner_id: "1",
      values: [{ type: "String", value: "v" }],
    },
  },
  {
    resource: BetterStack.Incidents.Monitor,
    seed: "Incidents.Monitor",
    attrs: { url: "https://lookup.example.com", monitor_type: "status", paused: true },
  },
  {
    resource: BetterStack.Incidents.MonitorGroup,
    seed: "Incidents.MonitorGroup",
    attrs: { name: "lookup-mg" },
  },
  integration("NewRelicIntegration"),
  {
    // A rotation is the schedule's own: it is found by the schedule's id.
    resource: BetterStack.Incidents.OnCallRotation,
    seed: "Incidents.OnCallRotation",
    attrs: { rotation_length: 1, rotation_interval: "week", users: ["a@example.com"] },
    parent: policyParent("Incidents.OnCallSchedule", "id", "scheduleId"),
    byKey: (_id, scheduleId) => ({ scheduleId }),
    miss: () => ({ scheduleId: "999999999" }),
    expect: (_id, scheduleId) => ["scheduleId", scheduleId!],
  },
  {
    resource: BetterStack.Incidents.OnCallSchedule,
    seed: "Incidents.OnCallSchedule",
    attrs: { name: "lookup-oncall" },
  },
  integration("OutgoingEmailIntegration"),
  integration("OutgoingPagerDutyIntegration"),
  integration("OutgoingWebhookIntegration"),
  integration("PrometheusIntegration"),
  {
    resource: BetterStack.Incidents.Severity,
    seed: "Incidents.Severity",
    attrs: { name: "lookup-sev" },
  },
  {
    resource: BetterStack.Incidents.SeverityGroup,
    seed: "Incidents.SeverityGroup",
    attrs: { name: "lookup-sevg" },
  },
  integration("SplunkOnCallIntegration"),
  {
    resource: BetterStack.Incidents.StatusPage,
    seed: "Incidents.StatusPage",
    attrs: { company_name: "Lookup", subdomain: "lookup-page" },
  },
  {
    resource: BetterStack.Incidents.StatusPageGroup,
    seed: "Incidents.StatusPageGroup",
    attrs: { name: "lookup-spg" },
  },
  {
    resource: BetterStack.Incidents.StatusPageResource,
    seed: "Incidents.StatusPageResource",
    attrs: { resource_type: "Monitor", resource_id: "1", public_name: "API" },
    parent: {
      seed: "Incidents.StatusPage",
      param: "status_page_id",
      prop: "statusPageId",
      attrs: { subdomain: "lookup-p1" },
    },
  },
  {
    resource: BetterStack.Incidents.StatusPageSection,
    seed: "Incidents.StatusPageSection",
    attrs: { name: "Core" },
    parent: {
      seed: "Incidents.StatusPage",
      param: "status_page_id",
      prop: "statusPageId",
      attrs: { subdomain: "lookup-p2" },
    },
  },
  {
    resource: BetterStack.Incidents.StatusPageSubscriber,
    seed: "Incidents.StatusPageSubscriber",
    attrs: { email: "lookup-subscriber@example.com" },
    parent: {
      seed: "Incidents.StatusPage",
      param: "status_page_id",
      prop: "statusPageId",
      attrs: { subdomain: "lookup-p3" },
    },
  },
];

for (const row of rows) {
  run(
    `${row.resource?.Type ?? row.seed}.lookup: by key, and a miss`,
    () =>
      Effect.gen(function* () {
        expect(row.resource).toBeDefined();
        const parentId =
          row.parent === undefined
            ? undefined
            : mock.seed(API, row.parent.seed, row.parent.attrs ?? {}).id;
        const scope = row.parent === undefined ? {} : { [row.parent.param]: parentId! };
        const { id } = mock.seed(API, row.seed, row.attrs ?? {}, { scope });
        const parentProps = row.parent === undefined ? {} : { [row.parent.prop]: parentId };
        const keyProps = row.byKey ? row.byKey(id, parentId) : { ...parentProps, id };
        const [member, expected] = row.expect ? row.expect(id, parentId) : (["id", id] as const);

        const provider: any = yield* Provider.findProvider(row.resource);
        expect(typeof provider.lookup).toEqual("function");
        const found = yield* provider.lookup(keyProps);
        expect(found === undefined ? undefined : String(found[member])).toEqual(expected);
        const missProps = row.miss ? row.miss(id, parentId) : { ...parentProps, id: "999999999" };
        expect(yield* provider.lookup(missProps)).toBeUndefined();
      }),
    options,
  );
}

/**
 * A natural-key lookup: `attrs(value)` seeds an object whose natural key is
 * `value`, `props(value)` looks it up. Each case finds the one object, misses,
 * and fails with `AmbiguousLookup` when two objects share the key.
 */
interface Natural {
  readonly resource: any;
  readonly seed: string;
  readonly label: string;
  readonly attrs: (value: string) => Record<string, unknown>;
  readonly props: (value: string) => Record<string, unknown>;
}

const byName = (name: string, attrs: Record<string, unknown> = {}): Natural => ({
  resource: (BetterStack.Incidents as any)[name],
  seed: `Incidents.${name}`,
  label: "name",
  attrs: (value) => ({ ...attrs, name: value }),
  props: (value) => ({ name: value }),
});

const naturals: ReadonlyArray<Natural> = [
  byName("AmazonSnsIntegration"),
  byName("EscalationPolicy"),
  byName("Heartbeat", { period: 60, grace: 0 }),
  byName("IncomingWebhookIntegration"),
  byName("OnCallSchedule"),
  byName("Severity"),
  {
    resource: BetterStack.Incidents.Monitor,
    seed: "Incidents.Monitor",
    label: "url",
    attrs: (value) => ({ url: `https://${value}.example.com`, monitor_type: "status" }),
    props: (value) => ({ url: `https://${value}.example.com` }),
  },
  {
    resource: BetterStack.Incidents.Monitor,
    seed: "Incidents.Monitor",
    label: "pronounceableName",
    attrs: (value) => ({
      url: "https://shared.example.com",
      monitor_type: "status",
      pronounceable_name: value,
    }),
    props: (value) => ({ pronounceableName: value }),
  },
  {
    resource: BetterStack.Incidents.Metadata,
    seed: "Incidents.Metadata",
    label: "key + owner",
    attrs: (value) => ({
      key: value,
      owner_type: "Monitor",
      owner_id: "4242",
      values: [{ type: "String", value: "v" }],
    }),
    props: (value) => ({ key: value, ownerType: "Monitor", ownerId: "4242" }),
  },
];

for (const natural of naturals) {
  const type: string = natural.resource.Type;
  const value = (suffix: string) =>
    `lookup-nat-${type.split(".").at(-1)!.toLowerCase()}-${natural.label.replace(/\W+/g, "")}-${suffix}`;
  run(
    `${type}.lookup by ${natural.label}: found, a miss, and AmbiguousLookup`,
    () =>
      Effect.gen(function* () {
        const { id } = mock.seed(API, natural.seed, natural.attrs(value("one")));
        mock.seed(API, natural.seed, natural.attrs(value("two")));
        mock.seed(API, natural.seed, natural.attrs(value("two")));
        const provider: any = yield* Provider.findProvider(natural.resource);

        const found = yield* provider.lookup(natural.props(value("one")));
        expect(found === undefined ? undefined : String(found.id)).toEqual(id);
        expect(yield* provider.lookup(natural.props(value("none")))).toBeUndefined();
        const error = yield* Effect.flip(
          provider.lookup(natural.props(value("two"))) as Effect.Effect<unknown, { _tag: string }>,
        );
        expect(error._tag).toEqual("AmbiguousLookup");
      }),
    options,
  );
}

run(
  "a looked-up escalation policy binds into a Monitor like a declared one",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const policy = mock.seed(API, "Incidents.EscalationPolicy", { name: "lookup-bind-policy" });
      const monitor = yield* stack.deploy(
        Effect.gen(function* () {
          const existing = BetterStack.Incidents.EscalationPolicy.lookup({ id: policy.id });
          return yield* BetterStack.Incidents.Monitor("bound", {
            url: "https://bound.example.com",
            monitorType: "status",
            paused: true,
            escalationPolicyId: existing.id,
          });
        }),
      );
      expect(monitor.escalationPolicyId).toEqual(policy.id);
      const created = mock
        .requests()
        .filter((r) => r.operationId === "create_monitor")
        .at(-1);
      expect(created?.body).toMatchObject({ escalation_policy_id: policy.id });
      yield* stack.destroy();
      // The looked-up policy is never deleted with the stack.
      expect(mock.get(API, "Incidents.EscalationPolicy", policy.id)?.deleted).toEqual(false);
    }),
  options,
);
