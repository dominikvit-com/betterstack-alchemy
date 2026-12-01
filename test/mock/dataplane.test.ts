/**
 * The data plane through the real SDK operations: a source's ingesting host
 * (`ingestLogs`, `ingestMetrics`, `exportOtlp*`) and a heartbeat's URL
 * (`sendHeartbeat`, `failHeartbeat`, `reportHeartbeat`).
 */
import { expect, it } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { fromSource } from "../../src/sdk/credentials.ts";
import * as Heartbeat from "../../src/sdk/services/heartbeat.ts";
import * as Incidents from "../../src/sdk/services/incidents.ts";
import * as Ingest from "../../src/sdk/services/ingest.ts";
import * as Telemetry from "../../src/sdk/services/telemetry.ts";
import { failureOf, freshTenant } from "./harness.ts";

const options = { tags: ["unit", "provider:betterstack:mock"], timeout: 30_000 };

it.live(
  "a source's ingesting host takes logs, metrics and OTLP with the source's token",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("ingest");
      const source = yield* run(Telemetry.createSource({ name: "app", platform: "http" }));
      const host = String(source.ingestingHost);
      expect(host.startsWith("http://127.0.0.1:")).toEqual(true);
      const token = source.token as Redacted.Redacted<string>;
      const layer = (t: Redacted.Redacted<string>) =>
        Layer.mergeAll(FetchHttpClient.layer, fromSource({ token: t, ingestingHost: host }));
      const ingest = <A, E>(e: Effect.Effect<A, E, any>, t = token) =>
        e.pipe(Effect.provide(layer(t))) as Effect.Effect<A, E>;

      yield* ingest(
        Ingest.ingestLogs({ events: [{ message: "hello", dt: 1 }, { message: "two" }] }),
      );
      yield* ingest(
        Ingest.ingestMetrics({ metrics: [{ name: "up", gauge: { value: 1 } } as any] }),
      );
      yield* ingest(Ingest.exportOtlpLogs({ resourceLogs: [{ scopeLogs: [] } as any] }));
      yield* ingest(Ingest.exportOtlpTraces({ resourceSpans: [] } as any));
      yield* ingest(Ingest.exportOtlpMetrics({ resourceMetrics: [] } as any));
      const got = tenant.ingested(source.id);
      expect(got.logs).toEqual([{ message: "hello", dt: 1 }, { message: "two" }]);
      expect(got.metrics.length).toEqual(1);
      expect(got.otlp.logs.length).toEqual(1);
      expect(got.otlp.traces.length).toEqual(1);
      expect(got.otlp.metrics.length).toEqual(1);

      // A wrong token is a 403 `Unauthorized` (not 401).
      const [denied] = yield* failureOf(
        ingest(Ingest.ingestLogs({ events: [{ message: "x" }] }), Redacted.make("nope")),
      );
      expect(denied._tag).toEqual("Forbidden");
      expect(tenant.ingested(source.id).logs.length).toEqual(2);

      // A log-only platform refuses metrics with 403.
      const logs = yield* run(Telemetry.createSource({ name: "syslog", platform: "rsyslog" }));
      const [refused] = yield* failureOf(
        Ingest.ingestMetrics({ metrics: [{ name: "up" } as any] }).pipe(
          Effect.provide(
            Layer.mergeAll(
              FetchHttpClient.layer,
              fromSource({
                token: logs.token as Redacted.Redacted<string>,
                ingestingHost: String(logs.ingestingHost),
              }),
            ),
          ),
        ),
      );
      expect(refused._tag).toEqual("Forbidden");
    }),
  options,
);

it("the ingesting host answers bad JSON 406 and oversize 413 in plain text", async () => {
  const { tenant, server, token } = freshTenant("ingest-raw");
  void token;
  const id = tenant.seed("telemetry", "source", { name: "raw", platform: "http" }).id;
  const source = tenant.get("telemetry", "source", id)!;
  const host = String(source.attributes.ingesting_host);
  const auth = { authorization: `Bearer ${String(source.attributes.token)}` };
  const bad = await fetch(host, { method: "POST", headers: auth, body: "{nope" });
  expect([bad.status, await bad.text()]).toEqual([406, "Couldn't parse JSON content."]);
  const big = await fetch(host, {
    method: "POST",
    headers: auth,
    body: "x".repeat(10 * 1024 * 1024 + 1),
  });
  expect([big.status, await big.text()]).toEqual([413, "payload reached size limit"]);
  const missing = await fetch(host, { method: "POST", body: "{}" });
  expect([missing.status, await missing.text()]).toEqual([403, "Unauthorized"]);
  const ok = await fetch(host, { method: "POST", headers: auth, body: '{"message":"m"}' });
  expect([ok.status, await ok.text()]).toEqual([202, ""]);
  void server;
});

it.live(
  "a heartbeat's URL records pings and moves its status: pending, up, down",
  () =>
    Effect.gen(function* () {
      const { run, tenant } = freshTenant("heartbeat");
      const hb = yield* run(Incidents.createHeartbeat({ name: "cron", period: 60, grace: 0 }));
      expect(hb.status).toEqual("pending");
      const url = hb.url as Redacted.Redacted<string>;
      const ping = <A, E>(e: Effect.Effect<A, E, any>) =>
        e.pipe(Effect.provide(FetchHttpClient.layer)) as Effect.Effect<A, E>;
      yield* ping(Heartbeat.sendHeartbeat({ url }));
      expect((yield* run(Incidents.getHeartbeat({ id: hb.id }))).status).toEqual("up");
      yield* ping(Heartbeat.failHeartbeat({ url }));
      expect((yield* run(Incidents.getHeartbeat({ id: hb.id }))).status).toEqual("down");
      yield* ping(Heartbeat.reportHeartbeat({ url, exitCode: 3, output: "disk full" }));
      yield* ping(Heartbeat.reportHeartbeat({ url, exitCode: 0 }));
      expect((yield* run(Incidents.getHeartbeat({ id: hb.id }))).status).toEqual("validating");
      expect(tenant.heartbeatPings(hb.id).map((p) => [p.kind, p.exitCode, p.output])).toEqual([
        ["success", undefined, undefined],
        ["fail", undefined, undefined],
        ["exit", 3, "disk full"],
        // FIXME(sdk): `reportHeartbeat` without `output` sends the body `{}`, which the
        // API records as the job's output.
        ["exit", 0, "{}"],
      ]);
      const unknown = String(Redacted.value(url)).replace(/hb_[0-9a-f]+/, "hb_unknown");
      const [missing] = yield* failureOf(ping(Heartbeat.sendHeartbeat({ url: unknown })));
      expect(missing._tag).toEqual("NotFound");
    }),
  options,
);
