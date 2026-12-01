/**
 * Telemetry reference data (`src/Telemetry/Reference.ts`): data regions,
 * dashboard templates, GCP metrics, source fields. Live runs are READ-ONLY
 * (GETs only, in the test team).
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as BetterStack from "../../src/index.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { enabled, mock, mode, providers, sdk } from "../support/index.ts";

const { test } = Test.make({ providers: providers() });

const options = {
  tags: ["provider:betterstack:telemetry", mode === "live" ? "live" : "unit"],
  timeout: 120_000,
};
const offline = test.provider.skipIf(mode !== "offline");
const live = test.provider.skipIf(mode !== "live" || !enabled.telemetry);

const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

offline(
  "data regions and dashboard templates: list, by name, misses",
  () =>
    Effect.gen(function* () {
      mock.seed("telemetry", "data_region", { name: "eu-nbg-2", kind: "region" });
      mock.seed("telemetry", "data_region", { name: "us-east-9", kind: "region" });
      expect((yield* sdk(BetterStack.Telemetry.dataRegions())).map((r) => r.name).sort()).toEqual([
        "eu-nbg-2",
        "us-east-9",
      ]);
      expect((yield* sdk(BetterStack.Telemetry.dataRegion("EU-NBG-2"))).name).toEqual("eu-nbg-2");
      expect(yield* sdk(tagOf(BetterStack.Telemetry.dataRegion("mars-1")))).toEqual(
        "ReferenceNotFound",
      );

      const { id } = mock.seed("telemetry", "dashboard_template", {
        name: "Node.js",
        categories: ["runtime"],
      });
      mock.seed("telemetry", "dashboard_template", { name: "PostgreSQL" });
      expect((yield* sdk(BetterStack.Telemetry.dashboardTemplates())).length).toEqual(2);
      expect((yield* sdk(BetterStack.Telemetry.findDashboardTemplate("Node.js"))).id).toEqual(id);
      expect(yield* sdk(tagOf(BetterStack.Telemetry.findDashboardTemplate("COBOL")))).toEqual(
        "ReferenceNotFound",
      );
    }),
  options,
);

offline(
  "GCP metrics and source fields are read for one source",
  () =>
    Effect.gen(function* () {
      mock.seed("telemetry", "source", { name: "gcp", platform: "gcp_metrics" }, { id: "4242" });
      mock.seed("telemetry", "source", { name: "other", platform: "gcp_metrics" }, { id: "1" });
      const source = { source_id: "4242" };
      mock.seed(
        "telemetry",
        "gcp_metric",
        { metric_type: "compute.googleapis.com/instance/cpu/utilization", collected: true },
        { scope: source },
      );
      mock.seed(
        "telemetry",
        "gcp_metric",
        { metric_type: "other/metric", collected: false },
        { scope: { source_id: "1" } },
      );
      const metrics = yield* sdk(BetterStack.Telemetry.gcpMetrics("4242"));
      expect(metrics.map((m) => m.metricType)).toEqual([
        "compute.googleapis.com/instance/cpu/utilization",
      ]);

      mock.seed(
        "telemetry",
        "source_field",
        { path: "nginx.status", type: "Int64" },
        { scope: source },
      );
      const fields = yield* sdk(BetterStack.Telemetry.sourceFields("4242", { sourceType: "logs" }));
      expect(fields.map((f) => f.path)).toEqual(["nginx.status"]);
      const sent = mock.requests().filter((r) => r.operationId === "list_source_field");
      expect(sent.at(-1)?.query).toMatchObject({ source_type: "logs" });
    }),
  options,
);

live(
  "live, read-only: data regions, dashboard templates, the fields of an existing source",
  () =>
    Effect.gen(function* () {
      const regions = yield* sdk(BetterStack.Telemetry.dataRegions());
      expect(regions.length).toBeGreaterThan(0);
      expect((yield* sdk(BetterStack.Telemetry.dataRegion(regions[0]!.name!))).id).toEqual(
        regions[0]!.id,
      );
      const templates = yield* sdk(BetterStack.Telemetry.dashboardTemplates());
      expect(templates.length).toBeGreaterThan(0);
      expect(
        (yield* sdk(BetterStack.Telemetry.findDashboardTemplate(templates[0]!.name!))).id,
      ).toEqual(templates[0]!.id);
      // Reading (never changing) a source the team already has.
      const sources = Array.from(yield* sdk(Stream.runCollect(Telemetry.listSource.items({}))));
      const fields =
        sources[0] === undefined
          ? []
          : yield* sdk(BetterStack.Telemetry.sourceFields(sources[0].id));
      const gcp = sources.find((s) => (s as { platform?: string }).platform === "gcp_metrics");
      const metrics =
        gcp === undefined
          ? undefined
          : (yield* sdk(BetterStack.Telemetry.gcpMetrics(gcp.id))).length;
      console.log(
        "REFERENCE-FACTS telemetry",
        JSON.stringify({
          regions: regions.map((r) => `${r.name}:${r.kind}`),
          templates: templates.length,
          sources: sources.length,
          fields: fields.length,
          gcpMetrics: metrics ?? "no gcp source",
        }),
      );
    }),
  options,
);
