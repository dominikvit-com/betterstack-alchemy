// file: alchemy.run.ts
import * as Alchemy from "alchemy";
import * as BetterStack from "betterstack-alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // #region source
    const logs = yield* BetterStack.Telemetry.Source("api-logs", {
      platform: "http",
      logsRetention: 30,
    });
    // #endregion source

    // #region group
    const backend = yield* BetterStack.Telemetry.SourceGroup("backend", {
      name: "Backend",
      sortIndex: 1,
    });
    yield* BetterStack.Telemetry.Source("checkout", {
      platform: "open_telemetry",
      sourceGroupId: backend.id,
    });
    // #endregion group

    // #region env
    const env = {
      BETTERSTACK_SOURCE_TOKEN: logs.token,
      BETTERSTACK_INGESTING_HOST: logs.ingestingHost,
    };
    // #endregion env

    // #region metric
    yield* BetterStack.Telemetry.ExtractedMetric("duration", {
      sourceId: logs.id,
      name: "duration_ms",
      sqlExpression: "JSONExtract(raw, 'message_json', 'duration_ms', 'Nullable(Float64)')",
      aggregations: ["avg", "max", "min"],
    });
    // #endregion metric

    // #region aws
    const aws = yield* BetterStack.Telemetry.Source("aws", { platform: "aws" });
    yield* BetterStack.Telemetry.SourceAwsAccount("aws-account", {
      sourceId: aws.id,
      awsRoleArn: yield* Config.Redacted("BETTER_STACK_AWS_ROLE_ARN"),
      awsExternalId: yield* Config.Redacted("BETTER_STACK_AWS_EXTERNAL_ID"),
      awsAutoSubLogGroups: true,
    });
    yield* BetterStack.Telemetry.AwsLogGroupSubscription("noisy-logs", {
      sourceId: aws.id,
      region: "us-east-1",
      name: "/aws/lambda/noisy",
      subscribed: false,
    });
    // #endregion aws

    // #region gcp
    const gcp = yield* BetterStack.Telemetry.Source("gcp", { platform: "gcp" });
    yield* BetterStack.Telemetry.SourceGcpProject("gcp-project", {
      sourceId: gcp.id,
      gcpProjectId: "my-project",
      gcpProjectNumber: "123456789012",
      gcpLogFilter: 'severity >= "WARNING"',
    });
    // #endregion gcp

    // #region connection
    const sql = yield* BetterStack.Telemetry.Connection("analytics", {
      clientType: "clickhouse",
      teamIds: ["t123"],
      ipAllowlist: ["203.0.113.0/24"],
      validUntil: null,
      note: "Analytics notebooks",
    });
    // #endregion connection

    return { sourceId: logs.id, env, clickhouseHost: sql.host };
  }),
);
