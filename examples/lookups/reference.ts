/**
 * The reference data from plain Effect code (no stack): every JSDoc example
 * of `src/*\/Reference.ts` in one program, so `bun run typecheck` checks
 * them, with typed errors handled where a miss is expected.
 *
 *   BETTERSTACK_API_TOKEN=… BETTERSTACK_TEAM_ID=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
 *   bun examples/lookups/reference.ts
 *
 * Read-only: it only lists and reads.
 */
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";

export const program = Effect.gen(function* () {
  // Cloud: server types, availability, images.
  const types = yield* BetterStack.Cloud.serverTypes();
  const dedicated = types.filter((type) => type.family === "AMD");
  const am1 = yield* BetterStack.Cloud.serverType("AM1");
  const availability = yield* BetterStack.Cloud.serverTypeAvailability({ count: 2 });
  const canStart = availability.find((entry) => entry.name === "AM1")?.status === "available";
  const type = yield* BetterStack.Cloud.findServerType({ minVcpu: 2, minRamGb: 4, family: "AM" });
  const slugs = (yield* BetterStack.Cloud.images()).map((image) => image.slug);
  const image = yield* BetterStack.Cloud.image("ubuntu-26-04");
  const ubuntu = yield* BetterStack.Cloud.findImage({ distribution: "ubuntu", lts: true });

  // Cloud: managed services.
  const postgres = {
    plans: yield* BetterStack.Cloud.postgresTypes(),
    plan: yield* BetterStack.Cloud.postgresType("PG1"),
    versions: (yield* BetterStack.Cloud.postgresVersions()).map((v) => v.engineVersion),
    latest: yield* BetterStack.Cloud.latestPostgresVersion(),
  };
  const mysql = {
    plans: yield* BetterStack.Cloud.mysqlTypes(),
    plan: yield* BetterStack.Cloud.mysqlType("MY1"),
    versions: yield* BetterStack.Cloud.mysqlVersions(),
    latest: yield* BetterStack.Cloud.latestMysqlVersion(),
  };
  const clickhouse = {
    plans: yield* BetterStack.Cloud.clickhouseTypes(),
    plan: yield* BetterStack.Cloud.clickhouseType("CH1"),
    versions: yield* BetterStack.Cloud.clickhouseVersions(),
    latest: yield* BetterStack.Cloud.latestClickhouseVersion(),
  };
  const kafka = {
    types: yield* BetterStack.Cloud.kafkaTypes(),
    type: yield* BetterStack.Cloud.kafkaType("KA1"),
    versions: yield* BetterStack.Cloud.kafkaVersions(),
    latest: yield* BetterStack.Cloud.latestKafkaVersion(),
  };
  const valkey = {
    types: yield* BetterStack.Cloud.valkeyTypes(),
    type: yield* BetterStack.Cloud.valkeyType("VK1"),
    versions: yield* BetterStack.Cloud.valkeyVersions(),
    latest: yield* BetterStack.Cloud.latestValkeyVersion(),
  };
  const objectCache = {
    types: yield* BetterStack.Cloud.objectCacheTypes(),
    type: yield* BetterStack.Cloud.objectCacheType("OP100"),
  };
  const loadBalancer = {
    types: yield* BetterStack.Cloud.loadBalancerTypes(),
    type: yield* BetterStack.Cloud.loadBalancerType("LB1"),
  };
  const kubernetes = {
    versions: yield* BetterStack.Cloud.kubernetesVersions(),
    latest: yield* BetterStack.Cloud.latestKubernetesVersion(),
  };

  // Cloud: quota and addresses.
  const { networks } = yield* BetterStack.Cloud.quota();
  const networksLeft = (networks?.limit ?? 0) - (networks?.used ?? 0);
  const publicV4 = (yield* BetterStack.Cloud.ips())
    .filter((ip) => ip.visibility === "public" && ip.type === "ipv4")
    .map((ip) => ip.ip);

  // Incidents.
  const { cidrs } = yield* BetterStack.Incidents.monitorIps({ clusters: ["eu", "us"] });
  const channels = (yield* BetterStack.Incidents.slackIntegrations()).map(
    (s) => s.slackChannelName,
  );
  // A channel that may not be connected: handle the typed miss.
  const slack = yield* BetterStack.Incidents.findSlackIntegration({
    channelName: "#incidents",
  }).pipe(Effect.catchTag("ReferenceNotFound", () => Effect.succeed(undefined)));

  // Telemetry.
  const regions = (yield* BetterStack.Telemetry.dataRegions()).map((region) => region.name);
  const europe = yield* BetterStack.Telemetry.dataRegion("Europe");
  const templates = yield* BetterStack.Telemetry.dashboardTemplates();
  const template = yield* BetterStack.Telemetry.findDashboardTemplate(
    templates[0]?.name ?? "Node.js",
  );

  // Errors.
  const errorRegions = yield* BetterStack.Errors.dataRegions();
  const github = (yield* BetterStack.Errors.gitHubIntegrations()).map((g) => g.accountLogin);

  // Account.
  const roles = yield* BetterStack.Account.roles();
  const responder = yield* BetterStack.Account.findRole("responder");
  const teams = yield* BetterStack.Account.teams();

  return {
    dedicated: dedicated.length,
    am1: am1.vcpu,
    canStart,
    type: type.name,
    slugs,
    image: image.slug,
    ubuntu: ubuntu.slug,
    postgres: postgres.latest,
    mysql: mysql.latest,
    clickhouse: clickhouse.latest,
    kafka: kafka.latest,
    valkey: valkey.latest,
    objectCache: objectCache.type.name,
    loadBalancer: loadBalancer.type.name,
    kubernetes: kubernetes.latest,
    networksLeft,
    publicV4,
    cidrs: cidrs.length,
    channels,
    slack: slack?.id,
    regions,
    europe: europe.id,
    template: template.id,
    errorRegions: errorRegions.length,
    github,
    roles: roles.length,
    responder: responder.id,
    teams: teams.length,
  };
});

// Plain Effect code: credentials from an API token, and an HttpClient.
if (import.meta.main) {
  const credentials = BetterStack.fromApiToken({
    apiToken: Redacted.make(process.env.BETTERSTACK_API_TOKEN ?? ""),
    teamId: process.env.BETTERSTACK_TEAM_ID,
    availabilityZone: process.env.BETTERSTACK_AVAILABILITY_ZONE ?? "us-west-2a",
  });
  Effect.runPromise(
    program.pipe(Effect.provide(Layer.mergeAll(credentials, FetchHttpClient.layer))),
  ).then(console.log, console.error);
}
