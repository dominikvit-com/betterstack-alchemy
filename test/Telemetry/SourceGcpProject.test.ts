import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { mock, mode, name, providers, sdk } from "../support/index.ts";

/**
 * Offline only: connecting a GCP project makes Better Stack reach the
 * project through Workload Identity Federation, and the log filter is
 * checked by Google Cloud. The `gcp` source is seeded in the mock, as one
 * connected through the web app would be.
 */
const { test } = Test.make({ providers: providers() });
const offline = test.provider.skipIf(mode !== "offline");
const options = { tags: ["provider:betterstack:telemetry", "unit"], timeout: 60_000 };

const seedGcpSource = (suffix: string) =>
  mock.seed("telemetry", "source", { name: name(suffix), platform: "gcp" }).id;

/** Writes that reached the seeded source since `mark`. */
const writesTo = (id: string, mark: number) =>
  mock
    .requests({ since: mark })
    .filter((r) => r.path.endsWith(`/sources/${id}`) && r.method !== "GET")
    .map((r) => r.body);

offline(
  "takes over the source: connect, then filter in its own request; no-op; update; forget on destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const sourceId = seedGcpSource("source-gcp-project");
      const props = (gcpLogFilter: string | null) => ({
        sourceId,
        gcpProjectId: "my-project",
        gcpProjectNumber: "123456789012",
        gcpLogFilter,
      });

      // Connect, then set the filter in a later request
      let mark = mock.mark();
      const connected = yield* stack.deploy(
        BetterStack.Telemetry.SourceGcpProject("Project", props('severity >= "WARNING"')),
      );
      expect(writesTo(sourceId, mark)).toEqual([
        { gcp_project_id: "my-project", gcp_project_number: "123456789012" },
        { gcp_log_filter: 'severity >= "WARNING"' },
      ]);
      expect(connected.gcpLogFilter).toEqual('severity >= "WARNING"');
      expect(connected.gcpProjectId).toEqual("my-project");

      // No-op
      mark = mock.mark();
      yield* stack.deploy(
        BetterStack.Telemetry.SourceGcpProject("Project", props('severity >= "WARNING"')),
      );
      expect(writesTo(sourceId, mark)).toEqual([]);

      // Update the filter; null forwards every log again
      mark = mock.mark();
      yield* stack.deploy(BetterStack.Telemetry.SourceGcpProject("Project", props(null)));
      expect(writesTo(sourceId, mark)).toEqual([{ gcp_log_filter: null }]);
      expect((yield* sdk(Telemetry.getSource({ id: sourceId }))).gcpLogFilter ?? null).toBeNull();

      // Destroy only forgets
      mark = mock.mark();
      yield* stack.destroy();
      expect(mock.requests({ since: mark }).filter((r) => r.method === "DELETE")).toEqual([]);
      expect((yield* sdk(Telemetry.getSource({ id: sourceId }))).platform).toEqual("gcp");
    }),
  options,
);

offline(
  "a filter Google Cloud refuses fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const sourceId = seedGcpSource("source-gcp-project-bad");
      yield* stack.deploy(
        BetterStack.Telemetry.SourceGcpProject("Project", { sourceId, gcpAccountId: "77" }),
      );
      mock.failNext({ operationId: "update_source" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Telemetry.SourceGcpProject("Project", {
            sourceId,
            gcpAccountId: "77",
            gcpLogFilter: "severity >>> nonsense",
          }),
        ),
      );
      expect(error._tag).toEqual("UnprocessableEntity");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "the JSDoc example: a gcp source connected with a log filter",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const project = yield* stack.deploy(
        Effect.gen(function* () {
          const gcp = yield* BetterStack.Telemetry.Source("gcp", { platform: "gcp" });
          return yield* BetterStack.Telemetry.SourceGcpProject("gcp-project", {
            sourceId: gcp.id,
            gcpProjectId: "my-project",
            gcpProjectNumber: "123456789012",
            gcpLogFilter: 'severity >= "WARNING"',
          });
        }),
      );
      expect(project.gcpLogFilter).toEqual('severity >= "WARNING"');
      yield* stack.destroy();
    }),
  options,
);
