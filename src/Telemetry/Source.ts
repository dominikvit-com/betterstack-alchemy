import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { budgetsFor } from "../internal/budget.ts";
import { syncConnectedSources } from "../internal/connectedSources.ts";
import { crud } from "../internal/crud.ts";
import { matchesPrevious } from "../internal/fields.ts";
import { wrapOp } from "../internal/ops.ts";
import type { TeamProp } from "../internal/scope.ts";
import { waitFor } from "../internal/wait.ts";
import type { Providers } from "../Providers.ts";
import { fromSource } from "../sdk/credentials.ts";
import * as Ingest from "../sdk/services/ingest.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";
import { customBucketInPlace } from "./customBucket.ts";

/**
 * Members of the source API that belong to {@link SourceAwsAccount} and
 * {@link SourceGcpProject} (connecting a cloud account), not to the source.
 */
type CloudAccountMembers =
  | "awsAccountId"
  | "awsRoleArn"
  | "awsExternalId"
  | "awsAutoSubLogGroups"
  | "gcpAccountId"
  | "gcpProjectId"
  | "gcpProjectNumber";

/** Props of {@link Source}. */
export interface SourceProps
  extends Omit<Telemetry.CreateSourceRequest, "teamId" | "name" | CloudAccountMembers>, TeamProp {
  /** Source name. Defaults to a unique name generated from the stack, stage and logical id. */
  name?: string;
}

/** Attributes of {@link Source}: the source as the API returns it, plus its ingest URL. */
export interface SourceAttributes extends Telemetry.Source {
  /**
   * `https://<ingestingHost>`: where applications send data, with
   * `Authorization: Bearer <token>` (HTTP and OTLP/HTTP alike). `null` for the
   * `prometheus_scrape` and `cloudflare_prometheus_exporter` platforms, whose
   * data Better Stack scrapes.
   */
  ingestUrl: string | null;
}

/** Props for {@link Source.lookup}: find a source this stack doesn't manage. */
export type SourceLookup =
  | {
      /** The source's id. */
      id: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The source's name. Names aren't unique: more than one match fails with `AmbiguousLookup`. */
      name: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    }
  | {
      /** The source's table name, such as `my_app` (what queries read from). More than one match fails with `AmbiguousLookup`. */
      tableName: string;
      /** Team that owns it, such as `t123`. Defaults to the credentials' team. */
      teamId?: string;
    };

export type Source = Resource<
  "BetterStack.Telemetry.Source",
  SourceProps,
  SourceAttributes,
  never,
  Providers,
  SourceLookup
>;

/**
 * A telemetry source: a stream of logs, metrics or traces ingested into
 * Better Stack. Create one per application or platform, then hand its
 * `token` (a `Redacted` secret) and `ingestingHost` / `ingestUrl` to whatever
 * sends the data: an application's environment, a Cloudflare Worker's
 * `vars`, a `Cloud.Service`'s `env`, or a Vector / OpenTelemetry Collector
 * configuration. Everything is sent to `https://<ingestingHost>` with
 * `Authorization: Bearer <token>`.
 *
 * `platform` decides which integration the source is set up for (its
 * default VRL transformation, Live tail format and setup guide). Values:
 * `apache2`, `aws`, `aws_cloudwatch`, `aws_ecs`, `aws_elb`, `aws_fargate`,
 * `azure`, `azure_logs`, `claude_platform`, `cloudflare_logpush`,
 * `cloudflare_prometheus_exporter`, `cloudflare_worker`, `datadog_agent`,
 * `digitalocean`, `docker`, `dokku`, `dotnet`, `elasticsearch`, `erlang`,
 * `fastly`, `filebeat`, `flights`, `fluentbit`, `fluentd`, `fly_io`, `gcp`,
 * `go`, `google_cloud_pubsub`, `haproxy`, `heroku`, `http`, `java`,
 * `javascript`, `kubernetes`, `logstash`, `minio`, `mongodb`, `mysql`,
 * `nginx`, `open_telemetry`, `oracle_cloud`, `php`, `postgresql`,
 * `prometheus`, `prometheus_scrape`, `python`, `rabbitmq`, `redis`,
 * `render`, `rsyslog`, `ruby`, `syslog-ng`, `traefik`, `ubuntu`, `vector`,
 * `vercel_integration`, `winlogbeat`. For a host or cluster agent, use a
 * {@link Collector}, which creates its own source.
 *
 * Lifecycle:
 * - `platform`, `dataRegion` and `teamId` can't change: changing one
 *   replaces the source, which deletes its data and issues a new token.
 * - `connectedSourceIds` is compared against the previous deploy, not the
 *   live list (the API also lists sources connected from the other side).
 *   The API only adds connections, or removes all of them with `[]`: when
 *   you drop an id, the deploy disconnects every source (also one that only
 *   the other side declared) and connects the listed ones again. Leave it out to leave
 *   the connections alone; `[]` disconnects every one. A connection needs
 *   an OpenTelemetry source (`platform: "open_telemetry"`) on at least one
 *   side: connecting it with an `http`, `vector` or another OpenTelemetry
 *   source works, while `vector`↔`vector` or `http`↔`http` is refused with a
 *   422 (`connected_source_ids[0]: is not a source this source can be
 *   connected to`; observed live, the API description does not say so).
 *   Ids are strings.
 * - Deleting sends `force=true`, so a source that has received data is
 *   deleted with its data (Terraform's `deletion_protection` is a
 *   Terraform-state-only guard; use Alchemy's `RemovalPolicy` to retain a
 *   source instead).
 * - `scrapeRequestBasicAuthPassword` is never returned: changes are detected
 *   against the previous deploy. Removing it, `scrapeRequestBasicAuthUser` or
 *   `sourceGroupId` from the config clears it.
 * - `customBucket` is set on create; afterwards only its key pair can be
 *   rotated (any other change, `null` included, fails with
 *   `CustomBucketImmutable`). Leaving it out of the config sends nothing:
 *   the bucket stays.
 * - Connecting an AWS account or a GCP project is done by
 *   {@link SourceAwsAccount} / {@link SourceGcpProject}.
 *
 * @see https://betterstack.com/docs/logs/api/list-all-existing-sources/
 * @see https://betterstack.com/docs/logs/ingesting-data/http/logs/
 *
 * ### Creating a source
 * **Example:** An HTTP source kept for 30 days
 * ```typescript
 * const logs = yield* BetterStack.Telemetry.Source("api-logs", {
 *   platform: "http",
 *   logsRetention: 30,
 * });
 * ```
 *
 * ### Sending data to it
 * The token is a `Redacted` secret: pass it as a secret environment value,
 * never interpolate it into a string that ends up in state.
 *
 * **Example:** Environment for an application (a `Cloud.Service`'s `env`, a Worker's `vars`)
 * ```typescript
 * const otel = yield* BetterStack.Telemetry.Source("otel", { platform: "open_telemetry" });
 * const env = {
 *   OTEL_EXPORTER_OTLP_ENDPOINT: otel.ingestUrl,
 *   BETTERSTACK_SOURCE_TOKEN: otel.token,
 * };
 * ```
 *
 * **Example:** A Vector sink that reads the token from its environment
 * ```typescript
 * const vector = yield* BetterStack.Telemetry.Source("vector", { platform: "vector" });
 * const sink = Output.interpolate`[sinks.better_stack]
 * type = "http"
 * inputs = ["app_logs"]
 * uri = "${vector.ingestUrl}"
 * encoding.codec = "json"
 * auth.strategy = "bearer"
 * auth.token = "\${BETTERSTACK_SOURCE_TOKEN}"
 * `;
 * ```
 *
 * **Example:** An OpenTelemetry Collector exporter
 * ```typescript
 * const traces = yield* BetterStack.Telemetry.Source("traces", { platform: "open_telemetry" });
 * const exporter = Output.interpolate`exporters:
 *   otlphttp/betterstack:
 *     endpoint: "${traces.ingestUrl}"
 *     headers:
 *       Authorization: "Bearer \${env:BETTERSTACK_SOURCE_TOKEN}"
 * `;
 * ```
 *
 * ### Sending right after create
 * A new source's ingesting host refuses its token for its first seconds
 * (`401 {"error": "Unauthorized"}`; 1-4 s measured). So that a host deployed
 * in the same stack — a `Cloud.Service` exporting with `Telemetry.Export`, a
 * Worker using `Telemetry.IngestLogs` — never sends into that window, a
 * create only returns once the host accepts the token: it sends EMPTY
 * batches (`[]`, which carry no event and write nothing) until one is
 * accepted, for at most 60 seconds (then it logs a warning and continues).
 * Anything that binds the source is created after it, so it starts with an
 * accepted token. A sender outside the stack that uses a source the moment
 * it is created should retry a 401 for a few seconds.
 *
 * ### Grouping sources
 * **Example:** A source in a {@link SourceGroup}
 * ```typescript
 * const backend = yield* BetterStack.Telemetry.SourceGroup("backend", { name: "Backend" });
 * yield* BetterStack.Telemetry.Source("checkout", {
 *   platform: "open_telemetry",
 *   sourceGroupId: backend.id,
 * });
 * ```
 *
 * ### Looking up an existing source
 * **Example:** Reference a source by id
 * ```typescript
 * const existing = BetterStack.Telemetry.Source.lookup({ id: "123456" });
 * ```
 *
 * **Example:** Reference a source by name, or by its table name (either fails with `AmbiguousLookup` when several sources match)
 * ```typescript
 * const production = BetterStack.Telemetry.Source.lookup({ name: "Production" });
 * const byTable = BetterStack.Telemetry.Source.lookup({ tableName: "production" });
 * ```
 *
 * @resource
 * @product Telemetry
 */
export const Source = Resource<Source>("BetterStack.Telemetry.Source");

const TYPE = "BetterStack.Telemetry.Source";

/**
 * Wait (bounded) until a NEW source's ingesting host accepts its token.
 *
 * Live, a just-created source's host answers `401 {"error": "Unauthorized"}`
 * for its first seconds (1-4 s measured on 2026-12-01), so anything that
 * sends right after the create — a host deployed in the same stack — would
 * lose its first batches. The probe is an EMPTY batch (`POST /` with `[]`):
 * it carries no event and writes nothing, and it answers 401 exactly while
 * the token is unknown. Any other answer ends the wait. A source with no
 * ingesting host (one Better Stack scrapes) is not probed. Running out of
 * budget only logs a warning: the source exists and is recorded.
 */
const awaitIngestReady = (source: Telemetry.Source) =>
  Effect.gen(function* () {
    if (!source.ingestingHost || source.token === undefined) return;
    const budget = (yield* budgetsFor(TYPE))("ingest", {
      timeout: "60 seconds",
      interval: "1 second",
    });
    const token = Redacted.isRedacted(source.token) ? source.token : Redacted.make(source.token);
    const accepted = Ingest.ingestLogs({ events: [] }).pipe(
      Effect.provide(fromSource({ token, ingestingHost: source.ingestingHost })),
      Effect.as(true),
      Effect.catchTag("Unauthorized", () => Effect.succeed(false)),
      // Any other answer (202, a platform that takes no logs on `/`, …): the token is known.
      Effect.catch(() => Effect.succeed(true)),
    );
    yield* waitFor(
      accepted,
      { until: (ok) => ok === true, ...budget },
      {
        resourceType: TYPE,
        phase: "ingest",
      },
    ).pipe(
      Effect.catchTag("WaitTimeout", () =>
        Effect.logWarning(
          `${TYPE} ${source.id}: its ingesting host still refuses the new token; senders may get 401 for a while`,
        ),
      ),
    );
  });

export const SourceProvider = () =>
  crud(Source, {
    ops: {
      // A new source's token is refused by its ingesting host for a few seconds.
      create: wrapOp(Telemetry.createSource, (input: Telemetry.CreateSourceRequest) =>
        Telemetry.createSource(input).pipe(Effect.tap(awaitIngestReady)),
      ),
      read: Telemetry.getSource,
      update: Telemetry.updateSource,
      // A source that has received data is only deleted with `force`.
      delete: wrapOp(Telemetry.deleteSource, (input: Telemetry.DeleteSourceRequest) =>
        Telemetry.deleteSource({ ...input, force: true }),
      ),
      list: Telemetry.listSource,
    },
    key: (source) => ({ id: source.id }),
    toAttributes: (source) => ({
      ...source,
      ingestUrl: source.ingestingHost ? `https://${source.ingestingHost}` : null,
    }),
    physicalName: { prop: "name" },
    nullOnRemove: ["scrapeRequestBasicAuthPassword", "scrapeRequestBasicAuthUser", "sourceGroupId"],
    inPlace: {
      // Compared against the previous deploy: the API also lists the sources
      // a connection reached transitively, and connections the other source declared.
      connectedSourceIds: {
        onCreate: true,
        matches: matchesPrevious,
        set: (source, desired, previous) =>
          syncConnectedSources(desired, previous, (connectedSourceIds) =>
            Telemetry.updateSource({
              id: source.id,
              teamId: source.teamId,
              connectedSourceIds: [...connectedSourceIds],
            }),
          ),
      },
      customBucket: customBucketInPlace("BetterStack.Telemetry.Source", (source, keys) =>
        Telemetry.updateSource({
          id: source.id,
          teamId: source.teamId,
          customBucket: keys,
        }),
      ),
    },
    // Adopt a source with the same explicit name and platform.
    adoptBy: {
      match: (props) =>
        props.name === undefined
          ? undefined
          : (source) => source.name === props.name && source.platform === props.platform,
    },
    // By name (the list filters on it) or by table name.
    lookup: {
      match: (lookup, source) =>
        "name" in lookup
          ? source.name === lookup.name
          : "tableName" in lookup && source.tableName === lookup.tableName,
    },
    // Set at create and never changed by an update: what hosts and connections bind to.
    stables: [
      "id",
      "teamId",
      "createdAt",
      "platform",
      "dataRegion",
      "tableName",
      "cluster",
      "token",
      "ingestingHost",
      "ingestUrl",
    ],
  });
