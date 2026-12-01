/**
 * The data plane against a local stub: log, metric and OTLP ingest into a
 * source with its own token, heartbeat pings to a heartbeat's URL, the
 * documented failures, retries, and the token never printed.
 *
 * Wire facts from https://betterstack.com/docs/logs/ingesting-data/http/logs/,
 * /docs/logs/ingesting-data/http/metrics/, /docs/logs/open-telemetry/ and
 * /docs/uptime/cron-and-heartbeat-monitor/.
 */
import { expect, it } from "@alchemy.run/test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import { fromSource, IngestCredentials } from "../../src/sdk/credentials.ts";
import * as Retry from "../../src/sdk/retry.ts";
import * as Heartbeat from "../../src/sdk/services/heartbeat.ts";
import * as Ingest from "../../src/sdk/services/ingest.ts";
import { json, stub, type Recorded } from "./stub.ts";

const options = { tags: ["unit", "sdk"], timeout: 30_000 };
const TOKEN = "source-token-secret-123";

const ingestLayer = (url: string) =>
  Layer.mergeAll(
    FetchHttpClient.layer,
    fromSource({ token: Redacted.make(TOKEN), ingestingHost: url }),
  );

/** The failure of an effect, or fail the test when it succeeded. */
const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.exit(effect), (exit) =>
    Exit.isFailure(exit)
      ? Effect.succeed(exit.cause.reasons.flatMap((r) => (r._tag === "Fail" ? [r.error] : [])))
      : Effect.die(new Error("expected a failure, got a success")),
  );

const accepted = () => new Response(null, { status: 202 });

it.live(
  "sends log events as a JSON array with the source token, keys as given",
  () =>
    Effect.gen(function* () {
      const { url, requests } = yield* stub((req) =>
        req.method === "POST" && req.path === "/" ? accepted() : undefined,
      );
      const events = [
        { message: "logs is ready", nested: { values: 123 } },
        // camelCase and snake_case keys of an event are the user's: kept as sent.
        { message: "B", dt: 1672490759123, userId: "u1", request_id: "r1" },
      ];
      yield* Ingest.ingestLogs({ events }).pipe(Effect.provide(ingestLayer(url)));
      // One event is a one-element list.
      yield* Ingest.ingestLogs({
        events: [{ message: "single", dt: "2023-08-09 07:03:30+00:00" }],
      }).pipe(Effect.provide(ingestLayer(url)));

      const [batch, single] = requests as [Recorded, Recorded];
      expect(batch.headers.authorization).toEqual(`Bearer ${TOKEN}`);
      expect(batch.headers["content-type"]).toEqual("application/json");
      expect(batch.body).toEqual(events);
      expect(single.body).toEqual([{ message: "single", dt: "2023-08-09 07:03:30+00:00" }]);
      expect(requests.length).toEqual(2);
    }),
  options,
);

it.live(
  "sends metrics to /metrics in the documented shape",
  () =>
    Effect.gen(function* () {
      const { url, requests } = yield* stub((req) =>
        req.method === "POST" && req.path === "/metrics" ? accepted() : undefined,
      );
      yield* Ingest.ingestMetrics({
        metrics: [
          {
            name: "metric_a",
            gauge: { value: 3.14 },
            tags: { host: "server_1", env_name: "prod" },
          },
          { name: "metric_b", counter: { value: 42 } },
          {
            name: "http_request_duration_seconds",
            dt: 1672490759,
            histogram: { count: 140, sum: 75.5, buckets: [{ upperLimit: 0.1, count: 15 }] },
          },
          {
            name: "http_response_size_bytes",
            dt: 1672490759,
            summary: { count: 100, sum: 25000, quantiles: [{ quantile: 0.5, value: 200 }] },
          },
        ],
      }).pipe(Effect.provide(ingestLayer(url)));

      expect(requests[0]!.headers.authorization).toEqual(`Bearer ${TOKEN}`);
      expect(requests[0]!.body).toEqual([
        { name: "metric_a", gauge: { value: 3.14 }, tags: { host: "server_1", env_name: "prod" } },
        { name: "metric_b", counter: { value: 42 } },
        {
          name: "http_request_duration_seconds",
          dt: 1672490759,
          histogram: { count: 140, sum: 75.5, buckets: [{ upper_limit: 0.1, count: 15 }] },
        },
        {
          name: "http_response_size_bytes",
          dt: 1672490759,
          summary: { count: 100, sum: 25000, quantiles: [{ quantile: 0.5, value: 200 }] },
        },
      ]);
    }),
  options,
);

it.live(
  "passes OTLP/JSON through to /v1/logs, /v1/traces and /v1/metrics",
  () =>
    Effect.gen(function* () {
      const { url, requests } = yield* stub((req) =>
        req.method === "POST" && req.path.startsWith("/v1/")
          ? json(200, { partialSuccess: {} })
          : undefined,
      );
      const resourceLogs = [
        {
          resource: { attributes: [{ key: "service.name", value: { stringValue: "api" } }] },
          scopeLogs: [
            { logRecords: [{ timeUnixNano: "1672490759000000000", body: { stringValue: "hi" } }] },
          ],
        },
      ];
      const resourceSpans = [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "5b8efff798038103d269b633813fc60c",
                  spanId: "eee19b7ec3c1b174",
                  name: "GET /",
                },
              ],
            },
          ],
        },
      ];
      const resourceMetrics = [
        { scopeMetrics: [{ metrics: [{ name: "work.counter", sum: { dataPoints: [] } }] }] },
      ];
      const logs = yield* Ingest.exportOtlpLogs({ resourceLogs }).pipe(
        Effect.provide(ingestLayer(url)),
      );
      yield* Ingest.exportOtlpTraces({ resourceSpans }).pipe(Effect.provide(ingestLayer(url)));
      yield* Ingest.exportOtlpMetrics({ resourceMetrics }).pipe(Effect.provide(ingestLayer(url)));

      expect(logs.partialSuccess).toEqual({});
      expect(requests.map((r) => r.path)).toEqual(["/v1/logs", "/v1/traces", "/v1/metrics"]);
      // OTLP/JSON keys (lowerCamelCase, as the OTLP JSON mapping has them) go as given.
      expect(requests[0]!.body).toEqual({ resourceLogs });
      expect(requests[1]!.body).toEqual({ resourceSpans });
      expect(requests[2]!.body).toEqual({ resourceMetrics });
      expect(requests.every((r) => r.headers.authorization === `Bearer ${TOKEN}`)).toEqual(true);
    }),
  options,
);

it.live(
  "types the documented ingest failures",
  () =>
    Effect.gen(function* () {
      const byPath: Record<string, Response> = {
        "/forbidden": new Response("Unauthorized", { status: 403 }),
        "/quota": new Response("Quota exceeded", { status: 402 }),
        "/parse": new Response("Couldn't parse JSON content.", { status: 406 }),
        "/large": new Response("payload reached size limit", { status: 413 }),
        "/unauthorized": new Response("Unauthorized", { status: 401 }),
      };
      const { url } = yield* stub((req) => byPath[req.path.replace(/\/$/, "")]);
      const failWith = (path: string) =>
        Effect.map(
          failureOf(
            Ingest.ingestLogs({ events: [{ message: "x" }] }).pipe(
              Retry.none,
              Effect.provide(ingestLayer(`${url}${path}`)),
            ),
          ),
          ([e]) => e as { _tag: string; message: string },
        );

      const forbidden = yield* failWith("/forbidden");
      expect(forbidden._tag).toEqual("Forbidden");
      expect(forbidden.message).toEqual("Unauthorized");
      expect((yield* failWith("/quota"))._tag).toEqual("QuotaExceeded");
      expect((yield* failWith("/parse"))._tag).toEqual("NotAcceptable");
      const large = yield* failWith("/large");
      expect(large._tag).toEqual("PayloadTooLarge");
      expect(large.message).toEqual("payload reached size limit");
      expect((yield* failWith("/unauthorized"))._tag).toEqual("Unauthorized");
    }),
  options,
);

it.live(
  "retries 429 and 5xx under a retry policy",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const { url } = yield* stub(() => {
        calls++;
        if (calls === 1)
          return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
        if (calls === 2) return new Response("oops", { status: 503 });
        return accepted();
      });
      yield* Ingest.ingestLogs({ events: [{ message: "x" }] }).pipe(
        Retry.policy({
          while: (e) =>
            ["TooManyRequests", "ServiceUnavailable"].includes((e as { _tag: string })._tag),
          schedule: Schedule.recurs(3),
        }),
        Effect.provide(ingestLayer(url)),
      );
      expect(calls).toEqual(3);

      calls = 0;
      const [throttled] = (yield* failureOf(
        Ingest.ingestLogs({ events: [{ message: "x" }] }).pipe(
          Retry.none,
          Effect.provide(ingestLayer(url)),
        ),
      )) as any[];
      expect(throttled._tag).toEqual("TooManyRequests");
      expect(calls).toEqual(1);
    }),
  options,
);

it.live(
  "never prints the source token",
  () =>
    Effect.gen(function* () {
      const config = yield* Effect.flatten(IngestCredentials).pipe(
        Effect.provide(
          fromSource({ token: Redacted.make(TOKEN), ingestingHost: "s1.example.com" }),
        ),
      );
      expect(config.endpoint).toEqual("https://s1.example.com");
      expect(JSON.stringify(config).includes(TOKEN)).toEqual(false);
      expect(String(config.token).includes(TOKEN)).toEqual(false);
      // A failure carries no token either.
      const { url } = yield* stub(() => new Response("Unauthorized", { status: 403 }));
      const [error] = yield* failureOf(
        Ingest.ingestLogs({ events: [{ message: "x" }] }).pipe(
          Retry.none,
          Effect.provide(ingestLayer(url)),
        ),
      );
      expect(JSON.stringify(error).includes(TOKEN)).toEqual(false);
      expect(String(error).includes(TOKEN)).toEqual(false);
    }),
  options,
);

// ---------------------------------------------------------------------------
// Heartbeats
// ---------------------------------------------------------------------------

it.live(
  "pings a heartbeat at its own URL, reports failure and exit codes",
  () =>
    Effect.gen(function* () {
      const { url, requests } = yield* stub((req) =>
        req.path.startsWith("/api/v1/heartbeat/hb-secret")
          ? new Response("OK", { status: 200 })
          : undefined,
      );
      const heartbeat = Redacted.make(`${url}/api/v1/heartbeat/hb-secret`);
      const layer = FetchHttpClient.layer;

      yield* Heartbeat.sendHeartbeat({ url: heartbeat }).pipe(Effect.provide(layer));
      yield* Heartbeat.failHeartbeat({ url: heartbeat }).pipe(Effect.provide(layer));
      yield* Heartbeat.reportHeartbeat({
        url: heartbeat,
        exitCode: 3,
        output: "backup failed: disk full",
      }).pipe(Effect.provide(layer));
      // A plain string URL works too.
      yield* Heartbeat.sendHeartbeat({ url: `${url}/api/v1/heartbeat/hb-secret` }).pipe(
        Effect.provide(layer),
      );

      expect(requests.map((r) => [r.method, r.path])).toEqual([
        ["GET", "/api/v1/heartbeat/hb-secret"],
        ["GET", "/api/v1/heartbeat/hb-secret/fail"],
        ["POST", "/api/v1/heartbeat/hb-secret/3"],
        ["GET", "/api/v1/heartbeat/hb-secret"],
      ]);
      // The URL is the request, never a parameter; the output is the raw body.
      expect(requests.every((r) => !r.url.includes("?"))).toEqual(true);
      expect(requests[2]!.text).toEqual("backup failed: disk full");
      expect(requests[2]!.headers["content-type"]).toEqual("text/plain; charset=utf-8");
      // No API token: a heartbeat ping needs none.
      expect(requests.every((r) => r.headers.authorization === undefined)).toEqual(true);
    }),
  options,
);

it.live(
  "types a refused heartbeat and refuses a URL that is not one",
  () =>
    Effect.gen(function* () {
      const { url } = yield* stub(() => new Response("Not found", { status: 404 }));
      const [missing] = (yield* failureOf(
        Heartbeat.sendHeartbeat({ url: `${url}/api/v1/heartbeat/nope` }).pipe(
          Retry.none,
          Effect.provide(FetchHttpClient.layer),
        ),
      )) as any[];
      expect(missing._tag).toEqual("NotFound");

      const [invalid] = (yield* failureOf(
        Heartbeat.sendHeartbeat({ url: Redacted.make("not a url secret-xyz") }).pipe(
          Effect.provide(FetchHttpClient.layer),
        ),
      )) as any[];
      expect(invalid._tag).toEqual("InvalidInput");
      expect(String(invalid.message).includes("secret-xyz")).toEqual(false);
    }),
  options,
);

it.live(
  "a heartbeat that cannot be reached fails without its secret URL in the error",
  () =>
    Effect.gen(function* () {
      // Nothing listens on port 9: the connection is refused (a transport error).
      const secret = "SECRETTOKEN123";
      const exit = yield* Effect.exit(
        Heartbeat.sendHeartbeat({ url: `http://127.0.0.1:9/api/v1/heartbeat/${secret}` }).pipe(
          Retry.none,
          Effect.provide(FetchHttpClient.layer),
        ),
      );
      expect(Exit.isFailure(exit)).toEqual(true);
      if (!Exit.isFailure(exit)) return;
      const [error] = exit.cause.reasons.flatMap((r) => (r._tag === "Fail" ? [r.error] : []));
      expect((error as { _tag?: string })._tag).toEqual("HttpClientError");
      // What a log line or an exported trace would carry: message, JSON and the pretty cause.
      for (const text of [
        String((error as Error).message),
        JSON.stringify(error),
        Cause.pretty(exit.cause),
      ]) {
        expect(text.includes(secret)).toEqual(false);
      }
      // Still says where it went: the host, not the path.
      expect(String((error as Error).message)).toContain("127.0.0.1:9");
    }),
  options,
);
