/**
 * The lookup audit for every Cloud resource (offline only): each row seeds
 * an object (and its parent) in the mock, then looks it up through the
 * resource's provider by id (with its parent ids), by every natural key the
 * resource supports, and misses. Plus: a looked-up network and SSH key bind
 * into a `Cloud.Server`'s props like declared resources.
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import { mock, mode, providers } from "../support/index.ts";

const { test } = Test.make({
  providers: providers().pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(WaitBudgets, { "*": { timeout: "10 seconds", interval: "5 millis" } }),
        Layer.succeed(BetterStack.Cloud.SshReadiness, () => Effect.void),
      ),
    ),
  ),
});
const options = { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(mode !== "offline");

/** A parent the object lives under: the mock resource and the path variable / lookup member that name it. */
interface Parent {
  readonly seed: string;
  readonly param: string;
  readonly prop: string;
  readonly attrs?: Record<string, unknown>;
}

interface Row {
  readonly resource: any;
  /** The mock resource to seed (catalog name). */
  readonly seed: string;
  readonly attrs?: Record<string, unknown>;
  readonly parent?: Parent;
  /** The lookup props that address the seeded object by its key (default `{ id }` plus the parent). */
  readonly byKey?: (id: string, parentId: string | undefined) => Record<string, unknown>;
  /** Natural keys: lookup props built from the seeded attributes, and a miss for each. */
  readonly natural?: ReadonlyArray<{
    readonly label: string;
    readonly props: Record<string, unknown>;
    readonly miss: Record<string, unknown>;
  }>;
  /** What identifies the found object (default `id`). */
  readonly keyOf?: (attrs: any) => string;
}

const unique = (suffix: string) => `lookup-${suffix}`;
const running = { status: "running" };
const parent = (
  seed: string,
  param: string,
  prop: string,
  attrs: Record<string, unknown> = {},
): Parent => ({
  seed,
  param,
  prop,
  attrs,
});

const rows: ReadonlyArray<Row> = [
  {
    resource: BetterStack.Cloud.Certificate,
    seed: "Cloud.Certificate",
    attrs: { name: unique("cert") },
    natural: [
      { label: "name", props: { name: unique("cert") }, miss: { name: unique("cert-none") } },
    ],
  },
  {
    resource: BetterStack.Cloud.ClickHouse,
    seed: "Cloud.ClickHouse",
    attrs: { name: unique("ch"), ...running },
    natural: [{ label: "name", props: { name: unique("ch") }, miss: { name: unique("ch-none") } }],
  },
  {
    resource: BetterStack.Cloud.ClickHouseScheduledSnapshot,
    seed: "Cloud.ClickHouseScheduledSnapshot",
    parent: parent("Cloud.ClickHouse", "clickhouse_id", "clickhouseId", {
      name: unique("ch-p"),
      ...running,
    }),
  },
  {
    resource: BetterStack.Cloud.ClickHouseSnapshot,
    seed: "Cloud.ClickHouseSnapshot",
    attrs: { name: unique("ch-snap"), status: "available" },
    parent: parent("Cloud.ClickHouse", "clickhouse_id", "clickhouseId", {
      name: unique("ch-p-snap"),
      ...running,
    }),
    natural: [
      { label: "name", props: { name: unique("ch-snap") }, miss: { name: unique("ch-snap-none") } },
    ],
  },
  {
    resource: BetterStack.Cloud.Firewall,
    seed: "Cloud.Firewall",
    attrs: { name: unique("fw") },
    natural: [{ label: "name", props: { name: unique("fw") }, miss: { name: unique("fw-none") } }],
  },
  {
    resource: BetterStack.Cloud.FirewallRule,
    seed: "Cloud.FirewallRule",
    attrs: { direction: "inbound", protocol: "tcp", port_from: 22, ip_addresses: ["0.0.0.0/0"] },
    parent: parent("Cloud.Firewall", "firewall_id", "firewallId", { name: unique("fw-p") }),
  },
  {
    resource: BetterStack.Cloud.Kafka,
    seed: "Cloud.Kafka",
    attrs: { name: unique("kafka"), ...running },
    natural: [
      { label: "name", props: { name: unique("kafka") }, miss: { name: unique("kafka-none") } },
    ],
  },
  {
    resource: BetterStack.Cloud.KafkaTopic,
    seed: "Cloud.KafkaTopic",
    attrs: { name: unique("topic") },
    parent: parent("Cloud.Kafka", "kafka_id", "kafkaId", { name: unique("kafka-p1"), ...running }),
  },
  {
    resource: BetterStack.Cloud.KafkaUser,
    seed: "Cloud.KafkaUser",
    attrs: { username: unique("user") },
    parent: parent("Cloud.Kafka", "kafka_id", "kafkaId", { name: unique("kafka-p2"), ...running }),
  },
  {
    resource: BetterStack.Cloud.KubernetesCluster,
    seed: "Cloud.KubernetesCluster",
    attrs: { name: unique("k8s"), ...running },
    natural: [
      { label: "name", props: { name: unique("k8s") }, miss: { name: unique("k8s-none") } },
    ],
  },
  {
    resource: BetterStack.Cloud.KubernetesNodePool,
    seed: "Cloud.KubernetesNodePool",
    attrs: { name: unique("pool"), ...running },
    parent: parent("Cloud.KubernetesCluster", "kubernetes_cluster_id", "kubernetesClusterId", {
      name: unique("k8s-p1"),
      ...running,
    }),
  },
  {
    resource: BetterStack.Cloud.KubernetesScheduledSnapshot,
    seed: "Cloud.KubernetesScheduledSnapshot",
    parent: parent("Cloud.KubernetesCluster", "kubernetes_cluster_id", "kubernetesClusterId", {
      name: unique("k8s-p2"),
      ...running,
    }),
  },
  {
    resource: BetterStack.Cloud.LoadBalancer,
    seed: "Cloud.LoadBalancer",
    attrs: { name: unique("lb"), ...running },
    natural: [{ label: "name", props: { name: unique("lb") }, miss: { name: unique("lb-none") } }],
  },
  {
    resource: BetterStack.Cloud.LoadBalancerService,
    seed: "Cloud.LoadBalancerService",
    attrs: { protocol: "tcp", listen_port: 80, destination_port: 8080 },
    parent: parent("Cloud.LoadBalancer", "load_balancer_id", "loadBalancerId", {
      name: unique("lb-p1"),
      ...running,
    }),
  },
  {
    resource: BetterStack.Cloud.LoadBalancerTarget,
    seed: "Cloud.LoadBalancerTarget",
    attrs: { type: "ip", ip: "10.0.0.9" },
    parent: parent("Cloud.LoadBalancer", "load_balancer_id", "loadBalancerId", {
      name: unique("lb-p2"),
      ...running,
    }),
  },
  {
    resource: BetterStack.Cloud.MySQL,
    seed: "Cloud.MySQL",
    attrs: { name: unique("mysql"), ...running },
    natural: [
      { label: "name", props: { name: unique("mysql") }, miss: { name: unique("mysql-none") } },
    ],
  },
  {
    resource: BetterStack.Cloud.MySQLScheduledSnapshot,
    seed: "Cloud.MySQLScheduledSnapshot",
    parent: parent("Cloud.MySQL", "mysql_id", "mysqlId", { name: unique("mysql-p"), ...running }),
  },
  {
    resource: BetterStack.Cloud.MySQLSnapshot,
    seed: "Cloud.MySQLSnapshot",
    attrs: { name: unique("mysql-snap"), status: "available" },
    parent: parent("Cloud.MySQL", "mysql_id", "mysqlId", {
      name: unique("mysql-p-snap"),
      ...running,
    }),
    natural: [
      {
        label: "name",
        props: { name: unique("mysql-snap") },
        miss: { name: unique("mysql-snap-none") },
      },
    ],
  },
  { resource: BetterStack.Cloud.Network, seed: "Cloud.Network", attrs: { name: unique("net") } },
  {
    resource: BetterStack.Cloud.ObjectCache,
    seed: "Cloud.ObjectCache",
    attrs: { name: unique("cache"), ...running },
    natural: [
      { label: "name", props: { name: unique("cache") }, miss: { name: unique("cache-none") } },
    ],
  },
  {
    resource: BetterStack.Cloud.ObjectCacheBucket,
    seed: "Cloud.ObjectCacheBucket",
    attrs: { name: unique("bucket") },
    parent: parent("Cloud.ObjectCache", "object_proxy_id", "objectProxyId", {
      name: unique("cache-p"),
      ...running,
    }),
  },
  { resource: BetterStack.Cloud.Otlp, seed: "Cloud.Otlp", attrs: { name: unique("otlp") } },
  {
    resource: BetterStack.Cloud.PlacementGroup,
    seed: "Cloud.PlacementGroup",
    attrs: { name: unique("pg") },
    natural: [{ label: "name", props: { name: unique("pg") }, miss: { name: unique("pg-none") } }],
  },
  {
    resource: BetterStack.Cloud.Postgres,
    seed: "Cloud.Postgres",
    attrs: { name: unique("pg-db"), ...running },
    natural: [
      { label: "name", props: { name: unique("pg-db") }, miss: { name: unique("pg-db-none") } },
    ],
  },
  {
    resource: BetterStack.Cloud.PostgresDatabase,
    seed: "Cloud.PostgresDatabase",
    attrs: { name: "app" },
    parent: parent("Cloud.Postgres", "postgres_id", "postgresId", {
      name: unique("pg-p1"),
      ...running,
    }),
  },
  {
    resource: BetterStack.Cloud.PostgresScheduledSnapshot,
    seed: "Cloud.PostgresScheduledSnapshot",
    parent: parent("Cloud.Postgres", "postgres_id", "postgresId", {
      name: unique("pg-p2"),
      ...running,
    }),
  },
  {
    resource: BetterStack.Cloud.PostgresSnapshot,
    seed: "Cloud.PostgresSnapshot",
    attrs: { name: unique("pg-snap"), status: "available" },
    parent: parent("Cloud.Postgres", "postgres_id", "postgresId", {
      name: unique("pg-p-snap"),
      ...running,
    }),
    natural: [
      { label: "name", props: { name: unique("pg-snap") }, miss: { name: unique("pg-snap-none") } },
    ],
  },
  {
    resource: BetterStack.Cloud.PostgresUser,
    seed: "Cloud.PostgresUser",
    attrs: { username: "app" },
    parent: parent("Cloud.Postgres", "postgres_id", "postgresId", {
      name: unique("pg-p3"),
      ...running,
    }),
  },
  {
    resource: BetterStack.Cloud.ReservedIp,
    seed: "Cloud.ReservedIp",
    attrs: { name: unique("rip"), ip: "198.51.100.77" },
    natural: [
      { label: "name", props: { name: unique("rip") }, miss: { name: unique("rip-none") } },
      { label: "ip", props: { ip: "198.51.100.77" }, miss: { ip: "198.51.100.78" } },
    ],
  },
  { resource: BetterStack.Cloud.ScheduledSnapshot, seed: "Cloud.ScheduledSnapshot" },
  { resource: BetterStack.Cloud.ScheduledVolumeSnapshot, seed: "Cloud.ScheduledVolumeSnapshot" },
  {
    resource: BetterStack.Cloud.Server,
    seed: "Cloud.Server",
    attrs: { name: unique("server"), ...running },
    natural: [
      { label: "name", props: { name: unique("server") }, miss: { name: unique("server-none") } },
    ],
  },
  {
    resource: BetterStack.Cloud.ServerPool,
    seed: "Cloud.ServerPool",
    attrs: { name: unique("srv-pool") },
  },
  {
    resource: BetterStack.Cloud.ServerPrivateIp,
    seed: "Cloud.ServerPrivateIp",
    attrs: { ip: "10.0.0.5" },
    parent: parent("Cloud.Server", "server_id", "serverId", {
      name: unique("server-p"),
      ...running,
    }),
  },
  {
    resource: BetterStack.Cloud.Snapshot,
    seed: "Cloud.Snapshot",
    attrs: { name: unique("snap"), status: "available" },
    natural: [
      { label: "name", props: { name: unique("snap") }, miss: { name: unique("snap-none") } },
    ],
  },
  {
    resource: BetterStack.Cloud.SshKey,
    seed: "Cloud.SshKey",
    attrs: { slug: unique("key"), public_key: "ssh-ed25519 AAAA lookup" },
    byKey: () => ({ slug: unique("key") }),
    keyOf: (key) => key.slug,
  },
  {
    resource: BetterStack.Cloud.Valkey,
    seed: "Cloud.Valkey",
    attrs: { name: unique("valkey"), ...running },
    natural: [
      { label: "name", props: { name: unique("valkey") }, miss: { name: unique("valkey-none") } },
    ],
  },
  {
    resource: BetterStack.Cloud.ValkeyScheduledSnapshot,
    seed: "Cloud.ValkeyScheduledSnapshot",
    parent: parent("Cloud.Valkey", "valkey_id", "valkeyId", {
      name: unique("valkey-p"),
      ...running,
    }),
  },
  {
    resource: BetterStack.Cloud.ValkeySnapshot,
    seed: "Cloud.ValkeySnapshot",
    attrs: { name: unique("valkey-snap"), status: "available" },
    parent: parent("Cloud.Valkey", "valkey_id", "valkeyId", {
      name: unique("valkey-p-snap"),
      ...running,
    }),
    natural: [
      {
        label: "name",
        props: { name: unique("valkey-snap") },
        miss: { name: unique("valkey-snap-none") },
      },
    ],
  },
  {
    resource: BetterStack.Cloud.Volume,
    seed: "Cloud.Volume",
    attrs: { name: unique("vol"), status: "available" },
    natural: [
      { label: "name", props: { name: unique("vol") }, miss: { name: unique("vol-none") } },
    ],
  },
  {
    resource: BetterStack.Cloud.VolumeSnapshot,
    seed: "Cloud.VolumeSnapshot",
    attrs: { name: unique("vol-snap"), status: "available" },
    natural: [
      {
        label: "name",
        props: { name: unique("vol-snap") },
        miss: { name: unique("vol-snap-none") },
      },
    ],
  },
  {
    resource: BetterStack.Cloud.Webhook,
    seed: "Cloud.Webhook",
    attrs: { name: unique("hook") },
    natural: [
      { label: "name", props: { name: unique("hook") }, miss: { name: unique("hook-none") } },
    ],
  },
];

for (const row of rows) {
  const type: string = row.resource.Type;
  run(
    `${type}.lookup: by key${row.natural?.length ? ` and ${row.natural.map((n) => n.label).join(", ")}` : ""}, and a miss`,
    () =>
      Effect.gen(function* () {
        const parentId =
          row.parent === undefined
            ? undefined
            : mock.seed("cloud", row.parent.seed, row.parent.attrs ?? {}).id;
        const scope = row.parent === undefined ? {} : { [row.parent.param]: parentId! };
        const { id } = mock.seed("cloud", row.seed, row.attrs ?? {}, { scope });
        const parentProps = row.parent === undefined ? {} : { [row.parent.prop]: parentId };
        const keyProps = row.byKey ? row.byKey(id, parentId) : { ...parentProps, id };
        const keyOf = row.keyOf ?? ((attrs: { id: unknown }) => String(attrs.id));

        const provider: any = yield* Provider.findProvider(row.resource);
        expect(typeof provider.lookup).toEqual("function");
        const found = yield* provider.lookup(keyProps);
        expect(found === undefined ? undefined : keyOf(found)).toEqual(id);
        expect(found.availabilityZone).toEqual("us-west-2a");
        for (const natural of row.natural ?? []) {
          const byNatural = yield* provider.lookup({ ...parentProps, ...natural.props });
          expect(byNatural === undefined ? `${natural.label}: none` : keyOf(byNatural)).toEqual(id);
          expect(yield* provider.lookup({ ...parentProps, ...natural.miss })).toBeUndefined();
        }
        const missKey = row.byKey
          ? Object.fromEntries(Object.entries(keyProps).map(([k, v]) => [k, `${String(v)}-none`]))
          : { ...parentProps, id: "999999999" };
        expect(yield* provider.lookup(missKey)).toBeUndefined();
      }),
    options,
  );
}

/**
 * Name lookups that require exactly one match: two live objects with the
 * name fail with `AmbiguousLookup`; a destroyed one with the name never
 * counts.
 */
const byName: ReadonlyArray<{
  readonly resource: any;
  readonly seed: string;
  readonly live: Record<string, unknown>;
}> = [
  { resource: BetterStack.Cloud.ClickHouse, seed: "Cloud.ClickHouse", live: running },
  { resource: BetterStack.Cloud.Kafka, seed: "Cloud.Kafka", live: running },
  { resource: BetterStack.Cloud.KubernetesCluster, seed: "Cloud.KubernetesCluster", live: running },
  { resource: BetterStack.Cloud.LoadBalancer, seed: "Cloud.LoadBalancer", live: running },
  { resource: BetterStack.Cloud.MySQL, seed: "Cloud.MySQL", live: running },
  { resource: BetterStack.Cloud.ObjectCache, seed: "Cloud.ObjectCache", live: running },
  { resource: BetterStack.Cloud.Postgres, seed: "Cloud.Postgres", live: running },
  { resource: BetterStack.Cloud.Valkey, seed: "Cloud.Valkey", live: running },
  { resource: BetterStack.Cloud.Volume, seed: "Cloud.Volume", live: { status: "available" } },
];

for (const row of byName) {
  const type: string = row.resource.Type;
  const value = (suffix: string) =>
    unique(`nat-${type.split(".").at(-1)!.toLowerCase()}-${suffix}`);
  run(
    `${type}.lookup by name: AmbiguousLookup on two, a destroyed one never counts`,
    () =>
      Effect.gen(function* () {
        mock.seed("cloud", row.seed, { name: value("two"), ...row.live });
        mock.seed("cloud", row.seed, { name: value("two"), ...row.live });
        const { id } = mock.seed("cloud", row.seed, { name: value("one"), ...row.live });
        mock.seed("cloud", row.seed, { name: value("one"), status: "destroyed" });
        const provider: any = yield* Provider.findProvider(row.resource);

        const error = yield* Effect.flip(
          provider.lookup({ name: value("two") }) as Effect.Effect<unknown, { _tag: string }>,
        );
        expect(error._tag).toEqual("AmbiguousLookup");
        const found = yield* provider.lookup({ name: value("one") });
        expect(found === undefined ? undefined : String(found.id)).toEqual(id);
        expect(found.availabilityZone).toEqual("us-west-2a");
      }),
    options,
  );
}

run(
  "a looked-up network and SSH key bind into a Cloud.Server like declared resources",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const network = mock.seed("cloud", "Cloud.Network", {
        name: unique("bind-net"),
        ip_prefix: "10.90.0.0",
        ip_prefix_length: 24,
      });
      mock.seed("cloud", "Cloud.SshKey", {
        slug: unique("bind-key"),
        public_key: "ssh-ed25519 AAAA bind",
      });
      const server = yield* stack.deploy(
        Effect.gen(function* () {
          const net = BetterStack.Cloud.Network.lookup({ id: network.id });
          const key = BetterStack.Cloud.SshKey.lookup({ slug: unique("bind-key") });
          return yield* BetterStack.Cloud.Server("bound", {
            teamId: "t1",
            serverType: "AM1",
            image: "ubuntu-26-04",
            sshKeys: [key.slug],
            networkIds: [net.id],
          });
        }),
      );
      expect(server.networkIds).toEqual([network.id]);
      expect(server.sshKeys).toContain(unique("bind-key"));
      const created = mock
        .requests()
        .filter((r) => r.operationId === "create_server")
        .at(-1);
      expect(created?.body).toMatchObject({ network_ids: [network.id] });
      expect((created?.body as { ssh_keys?: string[] } | undefined)?.ssh_keys).toContain(
        unique("bind-key"),
      );

      // A lookup that finds nothing fails the plan with the engine's typed error.
      const missing = yield* Effect.flip(
        stack
          .deploy(
            Effect.gen(function* () {
              const net = BetterStack.Cloud.Network.lookup({ id: "999999999" });
              return yield* BetterStack.Cloud.Firewall("never", { teamId: "t1", name: net.name });
            }),
          )
          .pipe(Effect.sandbox),
      );
      expect(JSON.stringify(missing)).toContain("LookupNotFoundError");

      yield* stack.destroy();
      // Destroying the stack never touches the looked-up objects.
      expect(mock.get("cloud", "Cloud.Network", network.id)?.deleted).toEqual(false);
    }),
  { ...options, timeout: 90_000 },
);

run(
  "a lookup returns undefined only on NotFound: another error fails it with its typed tag",
  () =>
    Effect.gen(function* () {
      const { id } = mock.seed("cloud", "Cloud.Network", { name: unique("net-forbidden") });
      const provider: any = yield* Provider.findProvider(BetterStack.Cloud.Network);
      mock.failNext({ operationId: "get_network" }, { status: 403 });
      const error = yield* Effect.flip(
        provider.lookup({ id }) as Effect.Effect<unknown, { _tag: string }>,
      );
      expect(error._tag).toEqual("Forbidden");
      // By natural key (through the list) the same holds.
      const firewalls: any = yield* Provider.findProvider(BetterStack.Cloud.Firewall);
      mock.failNext({ operationId: "list_firewall" }, { status: 403 });
      const listError = yield* Effect.flip(
        firewalls.lookup({ name: "x" }) as Effect.Effect<unknown, { _tag: string }>,
      );
      expect(listError._tag).toEqual("Forbidden");
    }),
  { ...options, exclusive: "mock:cloud-lookup-fail" },
);
