/**
 * Cloud reference data (`src/Cloud/Reference.ts`): server types and their
 * availability, images, managed-service plans and versions, quota, IPs.
 *
 * Offline the mock is seeded with a small catalog and every finder is
 * checked against it (including a miss and another zone). Live
 * (`BETTERSTACK_TEST_CLOUD=1`) is READ-ONLY: every call is a GET, nothing is
 * created, and the assertions only check the shape of real responses.
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { enabled, mock, mode, OFFLINE_ZONE, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: 120_000,
};
const run = test.provider.skipIf(!enabled.cloud);
const offline = test.provider.skipIf(mode !== "offline");
const live = test.provider.skipIf(mode !== "live" || !enabled.cloud);

const OTHER_ZONE = "eu-central-1a";

// Seeded once per process (the file's mock account is shared by its tests).
let seeded = false;
const seed = () => {
  if (mode !== "offline" || seeded) return;
  seeded = true;
  const type = (name: string, family: string, vcpu: number, ramGb: number, extra = {}) =>
    mock.seed("cloud", "server_type", {
      name,
      family,
      vcpu,
      ram_gb: ramGb,
      storage_gb: vcpu * 20,
      availability: "global",
      replacement: null,
      ...extra,
    });
  type("AM1", "AM", 1, 2);
  type("AM2", "AM", 2, 4);
  type("AM2X", "AM", 2, 8);
  type("AM4", "AM", 4, 8);
  type("AMD2", "AMD", 2, 8);
  type("OLD2", "AM", 2, 4, { availability: "unavailable", replacement: "AM2" });
  for (const [name, status] of [
    ["AM1", "available"],
    ["AM2", "over_quota"],
    ["AM2X", "available"],
    ["AM4", "available"],
    ["AMD2", "no_capacity"],
    ["OLD2", "available"],
  ] as const) {
    mock.seed("cloud", "server_type_availability", { name, status, meta: { count: 1 } });
  }
  for (const slug of [
    "ubuntu-22-04",
    "ubuntu-24-04",
    "ubuntu-25-10",
    "ubuntu-26-04",
    "debian-12",
    "debian-13",
  ]) {
    mock.seed("cloud", "image", { slug });
  }
  // Another zone has a different catalog.
  mock.seed("cloud", "image", { slug: "ubuntu-28-04" }, { zone: OTHER_ZONE });
  mock.seed(
    "cloud",
    "server_type",
    { name: "BM8", family: "AM", vcpu: 8, ram_gb: 16 },
    { zone: OTHER_ZONE },
  );

  for (const [engineVersion, latest] of [
    ["16", false],
    ["17", false],
    ["18", true],
    ["19", false],
  ] as const) {
    mock.seed("cloud", "postgres_version", { engine_version: engineVersion, latest });
  }
  for (const engineVersion of ["8.0", "8.4"]) {
    mock.seed("cloud", "mysql_version", { engine_version: engineVersion, latest: false });
  }
  mock.seed("cloud", "kubernetes_version", {
    version: "1.36",
    build: "v1.36.4+k3s1",
    latest: false,
  });
  mock.seed("cloud", "kubernetes_version", {
    version: "1.37",
    build: "v1.37.2+k3s1",
    latest: true,
  });
  mock.seed("cloud", "postgres_type", { name: "P1", vcpu: 1, ram_gb: 2, availability: "global" });
  mock.seed("cloud", "postgres_type", { name: "P2", vcpu: 2, ram_gb: 4, availability: "global" });
  mock.seed("cloud", "load_balancer_type", {
    name: "LB1",
    max_services: 5,
    availability: "global",
  });
  mock.seed("cloud", "valkey_type", { name: "V1", availability: "global" });
  mock.seed("cloud", "quota", {
    regular_servers: { default: 10, limit: 10, used: 0 },
    volumes: { default: 10, limit: 10, used: 1 },
    networks: { default: 5, limit: 5, used: 2 },
  });
  mock.seed("cloud", "ip", {
    ip: "203.0.113.7",
    type: "ipv4",
    visibility: "public",
    available: true,
  });
  mock.seed("cloud", "ip", { ip: "10.0.0.4", type: "ipv4", visibility: "private" });
};

/** The tag of a failed effect (fails the test when it succeeds). */
const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

offline(
  "server types: list, get, smallest that fits, availability and deprecation respected",
  () =>
    Effect.gen(function* () {
      seed();
      const all = yield* sdk(BetterStack.Cloud.serverTypes());
      expect(all.map((type) => type.name).sort()).toEqual([
        "AM1",
        "AM2",
        "AM2X",
        "AM4",
        "AMD2",
        "OLD2",
      ]);

      const am4 = yield* sdk(BetterStack.Cloud.serverType("AM4"));
      expect(am4.vcpu).toEqual(4);
      const missing = yield* sdk(Effect.flip(BetterStack.Cloud.serverType("NOPE")));
      expect(missing._tag).toEqual("ReferenceNotFound");
      expect(missing._tag === "ReferenceNotFound" && missing.kind).toEqual("serverType");

      // AM2 is over quota, OLD2 deprecated, AMD2 has no capacity: AM2X is the smallest that fits.
      expect((yield* sdk(BetterStack.Cloud.findServerType({ minVcpu: 2 }))).name).toEqual("AM2X");
      // Ignoring live availability, AM2 (2 vCPU, 4 GiB) is the smallest; the deprecated OLD2 never is.
      expect(
        (yield* sdk(BetterStack.Cloud.findServerType({ minVcpu: 2, available: false }))).name,
      ).toEqual("AM2");
      expect(
        (yield* sdk(
          BetterStack.Cloud.findServerType({ minRamGb: 8, family: "AMD", available: false }),
        )).name,
      ).toEqual("AMD2");
      expect(yield* sdk(tagOf(BetterStack.Cloud.findServerType({ minVcpu: 64 })))).toEqual(
        "ReferenceNotFound",
      );

      const availability = yield* sdk(BetterStack.Cloud.serverTypeAvailability({ count: 1 }));
      expect(availability.find((entry) => entry.name === "AM2")?.status).toEqual("over_quota");
      const sent = mock.requests().filter((r) => r.operationId === "list_server_type_availability");
      expect(sent.at(-1)?.query).toMatchObject({ count: "1" });
    }),
  options,
);

offline(
  "images: list, get, newest Ubuntu LTS, newest of a distribution, misses",
  () =>
    Effect.gen(function* () {
      seed();
      expect((yield* sdk(BetterStack.Cloud.images())).length).toEqual(6);
      expect((yield* sdk(BetterStack.Cloud.image("debian-13"))).slug).toEqual("debian-13");
      expect(yield* sdk(tagOf(BetterStack.Cloud.image("plan9-4")))).toEqual("ReferenceNotFound");
      // 25-10 is newer but not LTS; 26-04 is the newest LTS.
      expect(
        (yield* sdk(BetterStack.Cloud.findImage({ distribution: "ubuntu", lts: true }))).slug,
      ).toEqual("ubuntu-26-04");
      expect((yield* sdk(BetterStack.Cloud.findImage({ distribution: "debian" }))).slug).toEqual(
        "debian-13",
      );
      expect(yield* sdk(tagOf(BetterStack.Cloud.findImage({ distribution: "plan9" })))).toEqual(
        "ReferenceNotFound",
      );
    }),
  options,
);

offline(
  "another availability zone is asked when given, the credentials' zone otherwise",
  () =>
    Effect.gen(function* () {
      seed();
      const elsewhere = yield* sdk(
        BetterStack.Cloud.findImage({
          distribution: "ubuntu",
          lts: true,
          availabilityZone: OTHER_ZONE,
        }),
      );
      expect(elsewhere.slug).toEqual("ubuntu-28-04");
      const types = yield* sdk(BetterStack.Cloud.serverTypes({ availabilityZone: OTHER_ZONE }));
      expect(types.map((type) => type.name)).toEqual(["BM8"]);
      const zones = mock
        .requests()
        .filter((r) => r.operationId === "list_server_type")
        .map((r) => r.zone);
      expect(zones).toContain(OTHER_ZONE);
      // Without the option the credentials' zone answers, with its own catalog.
      expect((yield* sdk(BetterStack.Cloud.serverTypes())).map((type) => type.name)).not.toContain(
        "BM8",
      );
      expect(
        mock
          .requests()
          .filter((r) => r.operationId === "list_server_type")
          .at(-1)?.zone,
      ).toEqual(OFFLINE_ZONE);
    }),
  options,
);

offline(
  "engine versions and plans: latest marked version, highest when none is marked",
  () =>
    Effect.gen(function* () {
      seed();
      expect(yield* sdk(BetterStack.Cloud.latestPostgresVersion())).toEqual("18");
      expect(
        (yield* sdk(BetterStack.Cloud.postgresVersions())).map((v) => v.engineVersion),
      ).toEqual(["16", "17", "18", "19"]);
      // No MySQL version is marked latest: the highest is chosen.
      expect(yield* sdk(BetterStack.Cloud.latestMysqlVersion())).toEqual("8.4");
      expect(yield* sdk(BetterStack.Cloud.latestKubernetesVersion())).toEqual("1.37");
      // Nothing listed at all: a typed miss.
      expect(yield* sdk(tagOf(BetterStack.Cloud.latestValkeyVersion()))).toEqual(
        "ReferenceNotFound",
      );
      expect((yield* sdk(BetterStack.Cloud.postgresTypes())).map((t) => t.name)).toEqual([
        "P1",
        "P2",
      ]);
      expect((yield* sdk(BetterStack.Cloud.postgresType("P2"))).vcpu).toEqual(2);
      expect(yield* sdk(tagOf(BetterStack.Cloud.postgresType("P9")))).toEqual("ReferenceNotFound");
      expect((yield* sdk(BetterStack.Cloud.loadBalancerType("LB1"))).maxServices).toEqual(5);
      expect((yield* sdk(BetterStack.Cloud.valkeyTypes())).map((t) => t.name)).toEqual(["V1"]);
    }),
  options,
);

offline(
  "quota and IPs",
  () =>
    Effect.gen(function* () {
      seed();
      const quota = yield* sdk(BetterStack.Cloud.quota());
      expect(quota.networks).toMatchObject({ limit: 5, used: 2 });
      const all = yield* sdk(BetterStack.Cloud.ips());
      expect(all.map((ip) => ip.ip).sort()).toEqual(["10.0.0.4", "203.0.113.7"]);
      yield* sdk(BetterStack.Cloud.ips({ query: "203.0" }));
      const sent = mock.requests().filter((r) => r.operationId === "list_ip");
      expect(sent.at(-1)?.query).toMatchObject({ query: "203.0" });
    }),
  options,
);

run(
  "usable at plan time inside a stack program, and from plain Effect code with fromApiToken",
  (stack) =>
    Effect.gen(function* () {
      seed();
      yield* stack.destroy();
      // Inside a stack: the providers bring the credentials.
      const planned = yield* stack.deploy(
        Effect.gen(function* () {
          const image = yield* BetterStack.Cloud.findImage({ distribution: "ubuntu", lts: true });
          const types = yield* BetterStack.Cloud.serverTypes();
          return { image: image.slug, types: types.length };
        }),
      );
      expect(planned.image).toMatch(/^ubuntu-\d+-04$/);
      expect(planned.types).toBeGreaterThan(0);

      // Plain Effect code: a Credentials layer from an API token, and an HttpClient.
      const credentials =
        mode === "offline"
          ? BetterStack.fromApiToken({
              // The token test/support gives this file's mock account.
              apiToken: Redacted.make("mock-test-Cloud-Reference-test-ts"),
              endpoints: mock.endpoints(),
              availabilityZone: OFFLINE_ZONE,
            })
          : BetterStack.fromApiToken({
              apiToken: Redacted.make(process.env.BETTERSTACK_API_TOKEN ?? ""),
              availabilityZone: process.env.BETTERSTACK_AVAILABILITY_ZONE,
            });
      const plain = yield* BetterStack.Cloud.findImage({ distribution: "ubuntu", lts: true }).pipe(
        Effect.provide(Layer.mergeAll(credentials, FetchHttpClient.layer)),
      );
      expect(plain.slug).toEqual(planned.image);
      yield* stack.destroy();
    }),
  options,
);

live(
  "live, read-only: every reference list answers and decodes",
  () =>
    Effect.gen(function* () {
      const types = yield* sdk(BetterStack.Cloud.serverTypes());
      expect(types.length).toBeGreaterThan(0);
      expect(
        types.every((type) => typeof type.name === "string" && typeof type.vcpu === "number"),
      ).toEqual(true);
      const availability = yield* sdk(BetterStack.Cloud.serverTypeAvailability({ count: 1 }));
      expect(availability.length).toBeGreaterThan(0);
      const images = yield* sdk(BetterStack.Cloud.images());
      expect(images.length).toBeGreaterThan(0);
      const lts = yield* sdk(BetterStack.Cloud.findImage({ distribution: "ubuntu", lts: true }));
      expect(lts.slug).toMatch(/^ubuntu-\d+-04$/);
      const smallest = yield* sdk(BetterStack.Cloud.findServerType({}));
      expect(typeof smallest.name).toEqual("string");

      const versions = {
        postgres: yield* sdk(BetterStack.Cloud.latestPostgresVersion()),
        mysql: yield* sdk(BetterStack.Cloud.latestMysqlVersion()),
        clickhouse: yield* sdk(BetterStack.Cloud.latestClickhouseVersion()),
        kafka: yield* sdk(BetterStack.Cloud.latestKafkaVersion()),
        valkey: yield* sdk(BetterStack.Cloud.latestValkeyVersion()),
        kubernetes: yield* sdk(BetterStack.Cloud.latestKubernetesVersion()),
      };
      for (const version of Object.values(versions)) expect(version).toMatch(/\d/);
      const plans = {
        postgres: (yield* sdk(BetterStack.Cloud.postgresTypes())).map((t) => t.name),
        mysql: (yield* sdk(BetterStack.Cloud.mysqlTypes())).map((t) => t.name),
        clickhouse: (yield* sdk(BetterStack.Cloud.clickhouseTypes())).map((t) => t.name),
        kafka: (yield* sdk(BetterStack.Cloud.kafkaTypes())).map((t) => t.name),
        valkey: (yield* sdk(BetterStack.Cloud.valkeyTypes())).map((t) => t.name),
        objectCache: (yield* sdk(BetterStack.Cloud.objectCacheTypes())).map((t) => t.name),
        loadBalancer: (yield* sdk(BetterStack.Cloud.loadBalancerTypes())).map((t) => t.name),
      };
      for (const names of Object.values(plans)) expect(names.length).toBeGreaterThan(0);
      // A get by name round-trips for one of each listed plan.
      expect((yield* sdk(BetterStack.Cloud.postgresType(plans.postgres[0]!))).name).toEqual(
        plans.postgres[0],
      );
      expect((yield* sdk(BetterStack.Cloud.loadBalancerType(plans.loadBalancer[0]!))).name).toEqual(
        plans.loadBalancer[0],
      );
      expect((yield* sdk(BetterStack.Cloud.serverType(types[0]!.name!))).name).toEqual(
        types[0]!.name,
      );
      expect((yield* sdk(BetterStack.Cloud.image(lts.slug))).slug).toEqual(lts.slug);
      expect(yield* sdk(tagOf(BetterStack.Cloud.serverType("ALCHEMY-NO-SUCH-TYPE")))).toEqual(
        "ReferenceNotFound",
      );

      const quota = yield* sdk(BetterStack.Cloud.quota());
      expect(typeof quota.networks?.limit).toEqual("number");
      const ips = yield* sdk(BetterStack.Cloud.ips());

      // Facts the single live server run depends on (no secrets).
      const am1 = types.find((type) => type.name === "AM1");
      console.log(
        "REFERENCE-FACTS",
        JSON.stringify({
          zone: process.env.BETTERSTACK_AVAILABILITY_ZONE,
          am1,
          am1Availability: availability.find((entry) => entry.name === "AM1"),
          ubuntu2604: images.some((image) => image.slug === "ubuntu-26-04"),
          newestUbuntuLts: lts.slug,
          smallestAvailable: smallest.name,
          images: images.map((image) => image.slug),
          serverTypes: types.map(
            (type) => `${type.name}:${type.vcpu}/${type.ramGb}:${type.availability}`,
          ),
          availability: availability.map((entry) => `${entry.name}:${entry.status}`),
          versions,
          plans,
          quota: {
            regularServers: quota.regularServers,
            regularVcpus: quota.regularVcpus,
            ramGb: quota.ramGb,
            volumes: quota.volumes,
            volumeStorageGb: quota.volumeStorageGb,
            networks: quota.networks,
            firewalls: quota.firewalls,
            sshKeys: quota.sshKeys,
            publicIpv4Addresses: quota.publicIpv4Addresses,
          },
          ipCount: ips.length,
        }),
      );
    }),
  options,
);
