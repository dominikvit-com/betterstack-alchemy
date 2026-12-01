/**
 * Read-only smoke test of the SDK against the live Better Stack Cloud API.
 *
 * Runs only with `BETTERSTACK_TEST_MODE=live`, `BETTERSTACK_TEST_CLOUD=1` and
 * `BETTERSTACK_API_TOKEN` (a Cloud-scoped team token); the zone is
 * `BETTERSTACK_AVAILABILITY_ZONE`, default `us-west-2a`. It makes GET
 * requests only: nothing is created, changed or deleted. Every response is
 * checked against the generated schemas (`ResponseValidation.strict`), so a
 * spec that disagrees with the wire fails here.
 */
import { expect, it } from "@alchemy.run/test";
import { ResponseValidation } from "@distilled.cloud/core";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { fromApiToken } from "../../src/sdk/credentials.ts";
import * as Retry from "../../src/sdk/retry.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";

const token = process.env.BETTERSTACK_API_TOKEN;
const enabled =
  process.env.BETTERSTACK_TEST_MODE === "live" &&
  process.env.BETTERSTACK_TEST_CLOUD === "1" &&
  token !== undefined &&
  token !== "";
const zone = process.env.BETTERSTACK_AVAILABILITY_ZONE || "us-west-2a";
const options = { tags: ["live", "sdk", "provider:betterstack:cloud"], timeout: 120_000 };

const live = () =>
  Layer.mergeAll(
    FetchHttpClient.layer,
    fromApiToken({ apiToken: Redacted.make(token ?? ""), availabilityZone: zone }),
    ResponseValidation.strict,
  );

/** Run against the live API with strict decoding and a bounded time. */
const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  effect.pipe(Effect.timeout("60 seconds"), Effect.provide(live())) as Effect.Effect<A, unknown>;

/** The typed failure of an effect, or fail the test when it succeeded. */
const failureOf = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.flatMap(Effect.exit(run(effect.pipe(Retry.none))), (exit) =>
    Exit.isFailure(exit)
      ? Effect.succeed(exit.cause.reasons.flatMap((r) => (r._tag === "Fail" ? [r.error] : [])))
      : Effect.die(new Error("expected a failure, got a success")),
  );

it.live.skipIf(!enabled)(
  "reads the catalog: images, server types (paginated), versions and types",
  () =>
    Effect.gen(function* () {
      const images = yield* run(Cloud.listImage({}));
      expect(images.data.length > 0).toEqual(true);
      expect(images.data.length).toEqual(images.meta?.total);

      // Page through every server type five at a time: the count must be the
      // total the API reports, over more than one page.
      const first = yield* run(Cloud.listServerType({ perPage: 5 }));
      const total = first.meta?.total ?? -1;
      expect(total > 5).toEqual(true);
      const pages = yield* run(Stream.runCollect(Cloud.listServerType.pages({ perPage: 5 })));
      expect(pages.length).toEqual(Math.ceil(total / 5));
      const types = Array.from(
        yield* run(Stream.runCollect(Cloud.listServerType.items({ perPage: 5 }))),
      );
      expect(types.length).toEqual(total);
      expect(new Set(types.map((t) => t.name)).size).toEqual(total);
      expect(types.some((t) => t.name === "AM1")).toEqual(true);

      const versions = [
        yield* run(Cloud.listKubernetesVersion({})),
        yield* run(Cloud.listPostgresVersion({})),
        yield* run(Cloud.listMysqlVersion({})),
        yield* run(Cloud.listClickhouseVersion({})),
        yield* run(Cloud.listKafkaVersion({})),
        yield* run(Cloud.listValkeyVersion({})),
      ];
      for (const list of versions) {
        expect((list.versions ?? []).length > 0).toEqual(true);
        expect((list.versions ?? []).filter((v) => v.latest === true).length).toEqual(1);
      }

      const typeLists = [
        yield* run(Cloud.listPostgresType({})),
        yield* run(Cloud.listMysqlType({})),
        yield* run(Cloud.listClickhouseType({})),
        yield* run(Cloud.listKafkaType({})),
        yield* run(Cloud.listValkeyType({})),
        yield* run(Cloud.listLoadBalancerType({})),
        yield* run(Cloud.listObjectCacheType({})),
      ];
      for (const list of typeLists) {
        expect((list.data ?? []).length > 0).toEqual(true);
        for (const type of list.data ?? []) expect(typeof type.name).toEqual("string");
      }

      const quota = yield* run(Cloud.getQuota({}));
      expect(typeof quota.regularServers?.limit).toEqual("number");
      expect(typeof quota.sandboxVcpus?.limit).toEqual("number");
    }),
  options,
);

it.live.skipIf(!enabled)(
  "lists the (empty) account resources and types a missing server as NotFound",
  () =>
    Effect.gen(function* () {
      // The test account holds no resources outside a live lifecycle run.
      for (const list of [
        yield* run(Cloud.listServer({})),
        yield* run(Cloud.listNetwork({})),
        yield* run(Cloud.listVolume({})),
        yield* run(Cloud.listSshKey({})),
        yield* run(Cloud.listFirewall({})),
      ]) {
        expect(list.data.length).toEqual(list.meta?.total);
      }
      const noServers = yield* run(Stream.runCollect(Cloud.listServer.items({})));
      expect(Array.from(noServers)).toEqual([]);

      const [missing] = (yield* failureOf(Cloud.getServer({ id: "999999999" }))) as any[];
      expect(missing._tag).toEqual("NotFound");
    }),
  options,
);

it.live.skipIf(!enabled)(
  "is refused by the Incidents API with a typed Unauthorized",
  () =>
    Effect.gen(function* () {
      const [refused] = (yield* failureOf(Incidents.listMonitor({ perPage: 1 }))) as any[];
      expect(refused._tag).toEqual("Unauthorized");
    }),
  options,
);
