// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region postgres
    const network = yield* BetterStack.Cloud.Network("private", {
      ipPrefix: "10.0.0.0",
      ipPrefixLength: 24,
    });
    const db = yield* BetterStack.Cloud.Postgres("db", {
      type: "PG1",
      database: "app",
      networkIds: [network.id],
    });
    // #endregion postgres

    // #region plans
    const version = yield* BetterStack.Cloud.latestPostgresVersion().pipe(Effect.orDie);
    const plans = yield* BetterStack.Cloud.postgresTypes().pipe(Effect.orDie);
    // #endregion plans

    // #region users
    yield* BetterStack.Cloud.PostgresDatabase("reports", {
      postgresId: db.id,
      name: "reports",
    });
    const reporter = yield* BetterStack.Cloud.PostgresUser("reporter", {
      postgresId: db.id,
      username: "reporter",
      privileges: { reports: "read_write" },
    });
    // #endregion users

    // #region env
    const env = {
      // postgresql:// with the password and sslmode=verify-full, through PgBouncer
      DATABASE_URL: reporter.pooledConnectionUri,
      // Better Stack's CA (PEM), for verify-full
      PG_CA_CERT: db.caCertificate,
    };
    // #endregion env

    // #region parts
    const parts = {
      PGHOST: db.host,
      PGPORT: db.pooledPort,
      PGDATABASE: db.database,
      PGUSER: db.user, // the instance's admin user
      PGPASSWORD: db.password, // Redacted
    };
    // #endregion parts

    // #region snapshots
    yield* BetterStack.Cloud.PostgresScheduledSnapshot("daily", {
      postgresId: db.id,
      frequency: "daily",
    });
    // #endregion snapshots

    // #region snapshot
    yield* BetterStack.Cloud.PostgresSnapshot("before-migration", { postgresId: db.id });
    // #endregion snapshot

    // #region mysql
    const orders = yield* BetterStack.Cloud.MySQL("orders", {
      type: "MY1",
      networkIds: [network.id],
    });
    // #endregion mysql

    // #region valkey
    const cache = yield* BetterStack.Cloud.Valkey("cache", {
      type: "VK1",
      persistence: "none",
      evictionPolicy: "allkeys-lru",
      networkIds: [network.id],
    });
    // #endregion valkey

    // #region clickhouse
    const analytics = yield* BetterStack.Cloud.ClickHouse("analytics", {
      type: "CH1",
      networkIds: [network.id],
    });
    // #endregion clickhouse

    // #region kafka
    const events = yield* BetterStack.Cloud.Kafka("events", {
      type: "KA1",
      brokerCount: 3,
      networkIds: [network.id],
    });
    yield* BetterStack.Cloud.KafkaTopic("orders-topic", {
      kafkaId: events.id,
      name: "orders",
      partitions: 6,
    });
    yield* BetterStack.Cloud.KafkaUser("producer", {
      kafkaId: events.id,
      username: "orders-producer",
      privileges: [{ topicPattern: "orders", permission: "produce" }],
    });
    // #endregion kafka

    return {
      env,
      parts,
      version,
      plans: plans.length,
      mysql: orders.host,
      valkey: cache.host,
      clickhouse: analytics.httpsUrl,
      kafka: events.bootstrapServers,
    };
  }),
);
