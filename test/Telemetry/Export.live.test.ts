/**
 * `Telemetry.Export` (and `IngestLogs`) against a REAL Better Stack source.
 *
 * Better Stack's docs don't say which OTLP encoding the ingesting host
 * accepts, and the runtime exporter sends traces and logs as OTLP/JSON and
 * metrics as OTLP/protobuf. This test settles it once:
 *
 * 1. creates its OWN throwaway `Telemetry.Source` (`name("export-live")`, an
 *    OpenTelemetry source) in the live team, and binds the export layer and
 *    `IngestLogs` on `Test.FakeHost` to get the exact env a host receives;
 * 2. runs the `export-live.ts` fixture with the local `node` on that env,
 *    pointed through a local recording proxy that forwards every request
 *    unchanged to the source's real ingesting host and records the
 *    response status and body (never a request header);
 * 3. asserts the endpoint ACCEPTED traces, logs and metrics (2xx) and the
 *    plain ingest (202);
 * 4. tries (bounded) to read the data back through the Query API, and
 *    reports what it found without failing on ingestion latency;
 * 5. destroys the source and checks no source with the test's name is left.
 *
 * Skipped unless BETTERSTACK_TEST_MODE=live, BETTERSTACK_TEST_LIVE_APIS
 * contains `telemetry` and BETTERSTACK_TEST_EXPORT=1. It notifies nobody.
 */
import { join } from "node:path";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { ingestEndpoint } from "../../src/sdk/credentials.ts";
import * as TelemetryApi from "../../src/sdk/services/telemetry.ts";
import { FakeHost, FakeHostProvider, received } from "../Errors/fixtures/fake-host.ts";
import { enabled, mode, name, providers, sdk } from "../support/index.ts";
import { LiveOtel, liveBindings } from "./fixtures/export-live.ts";
import {
  bundleInto,
  call,
  eventually,
  freePort,
  runUnit,
  stopGracefully,
  untilAnswers,
} from "./fixtures/host.ts";

const run = mode === "live" && enabled.telemetry && process.env.BETTERSTACK_TEST_EXPORT === "1";
const { test } = Test.make({ providers: Layer.mergeAll(providers(), FakeHostProvider()) });
const options = { tags: ["provider:betterstack:telemetry", "live"], timeout: 120_000 };

const SOURCE_NAME = name("export-live");
const MARKER = `${SOURCE_NAME}-marker`;

interface Exchange {
  readonly method: string;
  readonly path: string;
  readonly contentType: string;
  readonly status: number;
  readonly response: string;
}

/** A local proxy forwarding everything to `upstream`, recording each exchange (no request headers). */
const recordingProxy = (upstream: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const exchanges: Array<Exchange> = [];
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (request) => {
          const url = new URL(request.url);
          const headers = new Headers(request.headers);
          headers.delete("host");
          const body = request.method === "GET" ? undefined : await request.arrayBuffer();
          const response = await fetch(`${upstream}${url.pathname}${url.search}`, {
            method: request.method,
            headers,
            body,
            signal: AbortSignal.timeout(20_000),
          });
          const text = await response.text();
          exchanges.push({
            method: request.method,
            path: url.pathname,
            contentType: request.headers.get("content-type") ?? "",
            status: response.status,
            response: text.slice(0, 300),
          });
          const back = new Headers(response.headers);
          back.delete("content-encoding");
          back.delete("content-length");
          return new Response(text, { status: response.status, headers: back });
        },
      });
      return { exchanges, url: `http://127.0.0.1:${server.port}`, server };
    }),
    ({ server }) => Effect.promise(() => server.stop(true)),
  );

/** A bound env value as the host's process receives it (a secret's packed marker unwrapped once). */
const asProcessEnv = (env: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(env).map(([key, value]) => [
      key,
      Redacted.isRedacted(value) ? String(Redacted.value(value)) : String(value),
    ]),
  );

test.provider.skipIf(!run)(
  "Export against a real source: traces, logs and metrics accepted; IngestLogs accepted; read back if ingested in time",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      process.env.EXPORT_LIVE_SOURCE_NAME = SOURCE_NAME;
      process.env.EXPORT_LIVE_MARKER = MARKER;
      const out = yield* stack.deploy(
        Effect.gen(function* () {
          const source = yield* LiveOtel;
          const edge = yield* FakeHost("LiveEdge", {}, liveBindings) as Effect.Effect<{
            envKeys: string[];
          }>;
          return { source, edge };
        }),
      );
      expect(out.source.name).toEqual(SOURCE_NAME);
      const upstream = ingestEndpoint(out.source.ingestingHost!);
      const proxy = yield* recordingProxy(upstream);

      // The host's env exactly as bound, with the ingesting host swapped for the proxy.
      const bound = asProcessEnv(received.get("LiveEdge")!);
      const exporters = JSON.parse(bound.ALCHEMY_OTEL_EXPORTERS!) as { value: string };
      const destinations = JSON.parse(exporters.value) as Array<
        Record<string, { url: string } | undefined>
      >;
      for (const destination of destinations) {
        for (const signal of Object.values(destination)) {
          if (signal !== undefined) signal.url = signal.url.replace(upstream, proxy.url);
        }
      }
      const env: Record<string, string> = {
        ...bound,
        ALCHEMY_OTEL_EXPORTERS: JSON.stringify({
          _tag: "Redacted",
          value: JSON.stringify(destinations),
        }),
        BETTERSTACK_SOURCE_LIVEOTEL_INGESTING_HOST: proxy.url,
        EXPORT_LIVE_MARKER: MARKER,
        // What Cloud.Service adds to every unit's env itself.
        ALCHEMY_STACK_NAME: "export-live",
        ALCHEMY_STAGE: "live",
        ALCHEMY_PHASE: "runtime",
        HOST: "127.0.0.1",
      };
      const port = yield* freePort();
      env.PORT = String(port);
      const program = yield* bundleInto(join(import.meta.dir, "fixtures", "export-live.ts"));
      const { child, output } = yield* runUnit(program.appDir, program.entryRel, env);
      const base = `http://127.0.0.1:${port}`;
      yield* untilAnswers(`${base}/health`, output);
      // The FIRST request right after the deploy: the source's create only
      // returned once its ingesting host accepted the new token, so this event
      // is accepted at once (before that wait, it got a 401 for 1-4 s).
      expect(yield* call(`${base}/log`)).toEqual({ status: 200, body: '{"sent":1}' });
      for (const id of ["o-1", "o-2", "o-3"]) {
        expect((yield* call(`${base}/orders?id=${id}`)).status).toEqual(200);
      }

      const seen = (path: string) => proxy.exchanges.some((e) => e.path === path);
      yield* eventually(() => seen("/v1/traces") && seen("/v1/logs") && seen("/v1/metrics"));
      yield* stopGracefully(child);

      // What the real endpoint answered, per path and content type (no secrets in here).
      const summary = proxy.exchanges.map(
        (e) => `${e.method} ${e.path} [${e.contentType}] -> ${e.status} ${e.response}`,
      );
      console.log(`export-live exchanges:\n${summary.join("\n")}`);
      const exporterWarnings = output.join("").includes("Disabling exporter");
      console.log(`export-live exporter disabled itself: ${exporterWarnings}`);

      const statusOf = (path: string) =>
        proxy.exchanges.filter((e) => e.path === path).map((e) => e.status);
      expect(statusOf("/v1/traces").length).toBeGreaterThan(0);
      expect(statusOf("/v1/logs").length).toBeGreaterThan(0);
      expect(statusOf("/v1/metrics").length).toBeGreaterThan(0);
      expect(statusOf("/").length).toEqual(1);
      expect({
        traces: statusOf("/v1/traces").every((s) => s >= 200 && s < 300),
        logs: statusOf("/v1/logs").every((s) => s >= 200 && s < 300),
        metrics: statusOf("/v1/metrics").every((s) => s >= 200 && s < 300),
        ingest: statusOf("/").every((s) => s === 202),
      }).toEqual({ traces: true, logs: true, metrics: true, ingest: true });
      expect(exporterWarnings).toBe(false);

      // Read back (bounded; ingestion-to-query latency decides, so report, don't fail).
      const sourceId = String(out.source.id);
      const rowsOf = (sourceType: "logs" | "spans") =>
        sdk(
          TelemetryApi.query({
            sourceId,
            sourceType,
            query: `SELECT dt, raw FROM {{source}} WHERE raw LIKE '%${MARKER}%' LIMIT 20`,
            startTime: "now-30m",
          }),
        ).pipe(
          Effect.map((r) => r.data?.attributes?.rows?.length ?? 0),
          Effect.catch((error) => Effect.succeed(`error ${(error as { _tag?: string })._tag}`)),
        );
      // Poll with a bounded schedule (at most 8 more tries, 6 s apart) until both show rows.
      const both = Effect.all({ logs: rowsOf("logs"), spans: rowsOf("spans") });
      const { logs, spans } = yield* both.pipe(
        Effect.repeat({
          schedule: Schedule.spaced("6 seconds"),
          times: 8,
          until: (r) =>
            typeof r.logs === "number" && r.logs > 0 && typeof r.spans === "number" && r.spans > 0,
        }),
      );
      console.log(`export-live query back: logs rows=${logs}, spans rows=${spans}`);

      yield* stack.destroy();
      // Leftovers: no source with this test's name remains.
      const sources = Array.from(yield* sdk(Stream.runCollect(TelemetryApi.listSource.items({}))));
      expect(sources.filter((source) => source.name === SOURCE_NAME)).toEqual([]);
      console.log(`export-live sources left in the team: ${sources.length}`);
    }).pipe(Effect.scoped),
  options,
);
