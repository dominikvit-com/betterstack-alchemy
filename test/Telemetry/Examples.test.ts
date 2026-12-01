import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { mode, providers } from "../support/index.ts";

/**
 * The Telemetry JSDoc examples not deployed by a resource's own suite,
 * verbatim, so they type-check; offline they also deploy against the mock.
 */
const { test } = Test.make({ providers: providers() });
const offline = test.provider.skipIf(mode !== "offline");
const options = { tags: ["provider:betterstack:telemetry", "unit"], timeout: 60_000 };

offline(
  "Source, SourceGroup, Connection and Collector examples",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const out = yield* stack.deploy(
        Effect.gen(function* () {
          // Source: an HTTP source kept for 30 days
          const logs = yield* BetterStack.Telemetry.Source("api-logs", {
            platform: "http",
            logsRetention: 30,
          });
          // SourceGroup / Source: a group with a source in it
          const backend = yield* BetterStack.Telemetry.SourceGroup("backend", {
            name: "Backend",
            sortIndex: 1,
          });
          yield* BetterStack.Telemetry.Source("checkout", {
            platform: "open_telemetry",
            sourceGroupId: backend.id,
          });
          // Connection: ClickHouse that never expires, from one office
          const sql = yield* BetterStack.Telemetry.Connection("analytics", {
            clientType: "clickhouse",
            teamIds: ["t123"],
            ipAllowlist: ["203.0.113.0/24"],
            validUntil: null,
            note: "Analytics notebooks",
          });
          const clickhouse = {
            CLICKHOUSE_HOST: sql.host,
            CLICKHOUSE_USER: sql.username,
            CLICKHOUSE_PASSWORD: sql.password,
          };
          // Connection: a Grafana data source for one source's cluster
          const app = yield* BetterStack.Telemetry.Source("app", { platform: "http" });
          const grafana = yield* BetterStack.Telemetry.Connection("grafana", {
            clientType: "grafana",
            cluster: app.cluster,
            teamIds: ["t123"],
            validUntil: null,
          });
          // CollectorTarget: a Postgres target with credentials
          const collector = yield* BetterStack.Telemetry.Collector("db-hosts", {
            platform: "docker",
          });
          yield* BetterStack.Telemetry.CollectorTarget("orders-db", {
            collectorId: collector.id,
            kind: "postgres",
            host: "orders-db.internal",
            port: 5432,
            username: "metrics",
            password: Redacted.make(process.env.ORDERS_DB_METRICS_PASSWORD ?? ""),
            sslMode: "require",
          });
          // Source: an OpenTelemetry Collector exporter
          const traces = yield* BetterStack.Telemetry.Source("traces", {
            platform: "open_telemetry",
          });
          const exporter = Output.interpolate`exporters:
  otlphttp/betterstack:
    endpoint: "${traces.ingestUrl}"
    headers:
      Authorization: "Bearer \${env:BETTERSTACK_SOURCE_TOKEN}"
`;
          return { logs, backend, clickhouse, grafana, app, exporter };
        }),
      );
      expect(out.logs.logsRetention).toEqual(30);
      expect(out.backend.name).toEqual("Backend");
      expect(Redacted.isRedacted(out.clickhouse.CLICKHOUSE_PASSWORD)).toEqual(true);
      expect(out.grafana.clientType).toEqual("grafana");
      expect(out.exporter).toContain('Authorization: "Bearer ${env:BETTERSTACK_SOURCE_TOKEN}"');
      yield* stack.destroy();
    }),
  options,
);

/**
 * The lookup examples name objects that only exist in a real account, so
 * they are type-checked here, never deployed.
 */
export const lookupExamples = Effect.gen(function* () {
  const source = BetterStack.Telemetry.Source.lookup({ id: "123456" });
  const group = BetterStack.Telemetry.SourceGroup.lookup({ id: "123456" });
  const dashboard = BetterStack.Telemetry.Dashboard.lookup({ id: "1234" });
  const chart = BetterStack.Telemetry.DashboardChart.lookup({ dashboardId: "1234", id: "5678" });
  return yield* Effect.succeed({ source, group, dashboard, chart });
});
