import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });
const adopting = Test.make({ providers: providers(), adopt: true });

// A collector holds its own source (plan quota): live, one at a time.
const options = {
  tags: ["provider:betterstack:telemetry", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 120_000 : 60_000,
  exclusive: mode === "live" ? "betterstack-telemetry-source" : false,
};
const offlineOptions = { tags: ["provider:betterstack:telemetry", "unit"], timeout: 60_000 };
const run = test.provider.skipIf(!enabled.telemetry);
const offline = test.provider.skipIf(mode !== "offline");

/** The live collector, or `undefined` once it is gone. */
const getCollector = (id: string) =>
  sdk(Telemetry.getCollector({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** Write requests the mock has seen (offline only). */
const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

run(
  "create, no-op, update, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const collectorName = name("collector");
      const props = {
        name: collectorName,
        platform: "docker",
        note: "Production hosts",
        configuration: {
          components: { logsDocker: true, metricsHostOs: true, ebpfMetrics: false },
          logsSampleRate: 50,
        },
      } as const;

      // Create (the JSDoc example): the secret and the collector's source come back
      const { collector: created, install } = yield* stack.deploy(
        Effect.gen(function* () {
          const collector = yield* BetterStack.Telemetry.Collector("Hosts", props);
          const install = {
            COLLECTOR_SECRET: collector.secret,
            guide: collector.installationGuideUrl,
          };
          return { collector, install };
        }),
      );
      expect(created.id).toEqual(expect.any(String));
      expect(created.platform).toEqual("docker");
      expect(Redacted.isRedacted(install.COLLECTOR_SECRET)).toEqual(true);
      const live = yield* getCollector(created.id);
      expect(live?.note).toEqual("Production hosts");
      expect(live?.configuration?.logsSampleRate).toEqual(50);
      expect(live?.configuration?.components?.logsDocker).toEqual(true);

      // No-op redeploy: configuration compares against the previous deploy
      const before = writes();
      yield* stack.deploy(BetterStack.Telemetry.Collector("Hosts", props));
      expect(writes()).toEqual(before);

      // Update in place; removing note clears it with null
      const updated = yield* stack.deploy(
        BetterStack.Telemetry.Collector("Hosts", {
          name: collectorName,
          platform: "docker",
          configuration: { ...props.configuration, logsSampleRate: 25 },
        }),
      );
      expect(updated.id).toEqual(created.id);
      const after = yield* getCollector(created.id);
      expect(after?.configuration?.logsSampleRate).toEqual(25);
      expect(after?.note ?? null).toBeNull();

      // list (tolerates collectors this test did not create) and lookup
      const provider = yield* Provider.findProvider(BetterStack.Telemetry.Collector);
      expect((yield* provider.list()).map((c) => c.id)).toContain(created.id);
      expect((yield* provider.lookup!({ id: created.id }))?.name).toEqual(collectorName);

      // Delete
      yield* stack.destroy();
      expect(yield* getCollector(created.id)).toBeUndefined();
    }),
  options,
);

run(
  "a collector deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const collectorName = name("collector-oob");
      const first = yield* stack.deploy(
        BetterStack.Telemetry.Collector("Oob", { name: collectorName, platform: "docker" }),
      );
      yield* sdk(Telemetry.deleteCollector({ id: first.id }));
      const again = yield* stack.deploy(
        BetterStack.Telemetry.Collector("Oob", {
          name: collectorName,
          platform: "docker",
          note: "again",
        }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getCollector(again.id))?.note).toEqual("again");
      yield* stack.destroy();
      expect(yield* getCollector(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.telemetry)(
  "an existing collector with the same name and platform is adopted",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const collectorName = name("collector-adopt");
      const outside = yield* sdk(
        Telemetry.createCollector({ name: collectorName, platform: "docker" }),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Telemetry.Collector("Adopted", {
          name: collectorName,
          platform: "docker",
          note: "adopted",
        }),
      );
      expect(adopted.id).toEqual(outside.id);
      expect((yield* getCollector(outside.id))?.note).toEqual("adopted");
      yield* stack.destroy();
      expect(yield* getCollector(outside.id)).toBeUndefined();
    }),
  { ...options, exclusive: mode === "live" ? "betterstack-telemetry-source" : false },
);

run(
  "an unknown platform fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Telemetry.Collector("Bad", {
            name: name("collector-bad"),
            platform: "not-a-platform",
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "changing platform replaces the collector; update-only fields are applied right after create",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(
        BetterStack.Telemetry.Collector("Cluster", {
          name: name("collector-cluster"),
          platform: "docker",
          connectedSourceIds: ["42"],
          serviceFields: [{ nameKey: "service.name" }],
        }),
      );
      const patches = mock
        .requests()
        .filter((r) => r.method === "PATCH" && r.path.endsWith(`/${first.id}`));
      expect(patches.map((r) => r.body)).toEqual([
        { connected_source_ids: ["42"], service_fields: [{ name_key: "service.name" }] },
      ]);
      const second = yield* stack.deploy(
        BetterStack.Telemetry.Collector("Cluster", {
          name: name("collector-cluster"),
          platform: "kubernetes",
          connectedSourceIds: ["42"],
          serviceFields: [{ nameKey: "service.name" }],
        }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.platform).toEqual("kubernetes");
      expect(yield* getCollector(first.id)).toBeUndefined();
      yield* stack.destroy();
    }),
  offlineOptions,
);
