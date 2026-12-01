// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region collector
    const collector = yield* BetterStack.Telemetry.Collector("hosts", {
      platform: "docker",
      note: "Production hosts",
      configuration: {
        components: { logsDocker: true, metricsHostOs: true, ebpfMetrics: false },
        logsSampleRate: 50,
      },
    });
    // #endregion collector

    // #region postgres
    yield* BetterStack.Telemetry.CollectorTarget("orders-db", {
      collectorId: collector.id,
      kind: "postgres",
      host: "orders-db.internal",
      port: 5432,
      username: "metrics",
      password: yield* Config.Redacted("ORDERS_DB_METRICS_PASSWORD"),
      sslMode: "require",
    });
    // #endregion postgres

    // #region prometheus
    yield* BetterStack.Telemetry.CollectorTarget("api-metrics", {
      collectorId: collector.id,
      kind: "prometheus",
      host: "api.internal",
      service: "api",
      endpoint: "http://api.internal:9090/metrics",
    });
    // #endregion prometheus

    // #region install
    return {
      collectorSecret: collector.secret,
      installationGuide: collector.installationGuideUrl,
    };
    // #endregion install
  }),
);
