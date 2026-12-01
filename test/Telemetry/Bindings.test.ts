/**
 * The Telemetry bindings (`IngestLogs`, `IngestMetrics`, `Query`), tested
 * from a host:
 *
 * 1. deploy — bound inside a `Cloud.Service` (fake SSH): the env file the
 *    server receives holds exactly what each binding needs (the sources' own
 *    tokens, the explicit query token, never the deployer's), no secret in
 *    attributes or SSH commands; a no-op redeploy is a no-op; removing a
 *    binding removes its env;
 * 2. runtime — the same fixture bundled and RUN with the local `node` on the
 *    env the deploy produced, driven over HTTP: the log line and the metric
 *    arrive at the mock's ingesting host of their source (which takes only
 *    that source's token: `mock.ingested`); the query
 *    reaches the Telemetry API with the bound token, in the bound token's
 *    account, not the deployer's.
 *
 * Offline only. Live: nothing here writes to the real account.
 */
import { join } from "node:path";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { otlpUrl } from "../../src/Telemetry/OtelHeaders.ts";
import { stub } from "../sdk/stub.ts";
import { forFile, mock, mode, providers } from "../support/index.ts";
import {
  bundleInto,
  call,
  eventually,
  freePort,
  hostProviders,
  makeFakeSsh,
  parseEnvFile,
  runUnit,
  stopGracefully,
  unpacked,
  untilAnswers,
  withAddresses,
} from "./fixtures/host.ts";
import OtelApi, { Otel } from "./fixtures/otel-api.ts";
import { AppLogs, AppMetrics, TelemetryBox } from "./fixtures/shared.ts";
import TelemetryApiV2 from "./fixtures/telemetry-api-v2.ts";
import TelemetryApi from "./fixtures/telemetry-api.ts";

const ssh = makeFakeSsh();
const { test } = Test.make({ providers: hostProviders(providers(), ssh) });
const run = test.provider.skipIf(mode !== "offline");
const options = { tags: ["provider:betterstack:telemetry", "unit"], timeout: 120_000 };

const here = forFile(import.meta.path);
/**
 * The account the explicit query token belongs to: a different mock tenant
 * than the deployer's, so a request landing there was sent with the bound
 * token and nothing else.
 */
const runtimeAccount = forFile(join(import.meta.dir, "runtime-account"));
const RUNTIME_TOKEN = "mock-test-Telemetry-runtime-account";

const fixture = (name: string) => join(import.meta.dir, "fixtures", name);

const deploy = (effect = TelemetryApi) =>
  withAddresses(here.mock)(
    Effect.gen(function* () {
      const server = yield* TelemetryBox;
      const api = yield* effect;
      const logs = yield* AppLogs;
      const metrics = yield* AppMetrics;
      return { server, api, logs, metrics };
    }),
  );

/** A secret attribute's value (the SDK types it `string | Redacted`). */
const reveal = (value: unknown): string =>
  Redacted.isRedacted(value) ? String(Redacted.value(value)) : String(value);

run(
  "deploy: the env file holds the sources' own tokens and the explicit query token, nothing else",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      process.env.BINDINGS_TEST_QUERY_TOKEN = RUNTIME_TOKEN;
      runtimeAccount.mock.reset();
      const out = yield* stack.deploy(deploy());
      const host = out.server.sshHost;
      const text = ssh.envFile(host, out.api.unitName);
      expect(text).toBeDefined();
      const env = parseEnvFile(text!);

      const logsToken = reveal(out.logs.token);
      const metricsToken = reveal(out.metrics.token);
      expect(logsToken.length).toBeGreaterThan(0);

      // Exactly the bound keys, plus Alchemy's own and PORT.
      expect(Object.keys(env).sort()).toEqual(
        [
          "ALCHEMY_PHASE",
          "ALCHEMY_STACK_NAME",
          "ALCHEMY_STAGE",
          "BETTERSTACK_SOURCE_APPLOGS_ID",
          "BETTERSTACK_SOURCE_APPLOGS_INGESTING_HOST",
          "BETTERSTACK_SOURCE_APPLOGS_TOKEN",
          "BETTERSTACK_SOURCE_APPMETRICS_INGESTING_HOST",
          "BETTERSTACK_SOURCE_APPMETRICS_TOKEN",
          "BETTERSTACK_TELEMETRY_URL",
          "BINDINGS_TEST_QUERY_TOKEN",
          "HOST",
          "PORT",
        ].sort(),
      );
      // Each source's OWN token, as a secret marker the runtime unpacks.
      expect(env.BETTERSTACK_SOURCE_APPLOGS_TOKEN).toEqual(
        JSON.stringify({ _tag: "Redacted", value: logsToken }),
      );
      expect(unpacked(env.BETTERSTACK_SOURCE_APPMETRICS_TOKEN)).toEqual(metricsToken);
      expect(env.BETTERSTACK_SOURCE_APPLOGS_INGESTING_HOST).toEqual(out.logs.ingestingHost);
      expect(unpacked(env.BETTERSTACK_SOURCE_APPLOGS_ID)).toEqual(String(out.logs.id));
      // The query binding's token is the explicit one, not the deployer's.
      expect(unpacked(env.BINDINGS_TEST_QUERY_TOKEN)).toEqual(RUNTIME_TOKEN);
      expect(text).not.toContain("mock-test-Telemetry-Bindings-test-ts");
      // Pointed at the same Telemetry API as the deploy (the mock).
      expect(env.BETTERSTACK_TELEMETRY_URL).toEqual(here.mock.endpoints().telemetry);

      // Secrets nowhere else: not in SSH commands, not in the Service's attributes.
      for (const secret of [logsToken, metricsToken, RUNTIME_TOKEN]) {
        expect(ssh.ops.some((op) => (op.command ?? op.remote ?? "").includes(secret))).toBe(false);
        expect(JSON.stringify(out.api)).not.toContain(secret);
      }
      // Binding at deploy made no data-plane or management call.
      expect(runtimeAccount.mock.requests()).toEqual([]);

      // A no-op redeploy: no SSH at all, no API write.
      const before = ssh.ops.filter((op) => op.host === host).length;
      const writes = mock.requests().filter((r) => r.method !== "GET").length;
      yield* stack.deploy(deploy());
      expect(ssh.ops.filter((op) => op.host === host).length).toEqual(before);
      expect(mock.requests().filter((r) => r.method !== "GET").length).toEqual(writes);

      // Removing the metrics and query bindings removes their env.
      const v2 = yield* stack.deploy(deploy(TelemetryApiV2 as unknown as typeof TelemetryApi));
      const after = parseEnvFile(ssh.envFile(host, v2.api.unitName)!);
      expect(
        Object.keys(after)
          .filter((k) => k.startsWith("BETTERSTACK_"))
          .sort(),
      ).toEqual(["BETTERSTACK_SOURCE_APPLOGS_INGESTING_HOST", "BETTERSTACK_SOURCE_APPLOGS_TOKEN"]);
      yield* stack.destroy();
    }),
  options,
);

run(
  "runtime: the deployed env, run with node, ingests a log line and a metric and runs a query",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      process.env.BINDINGS_TEST_QUERY_TOKEN = RUNTIME_TOKEN;
      runtimeAccount.mock.reset();
      const out = yield* stack.deploy(deploy());
      const deployed = parseEnvFile(ssh.envFile(out.server.sshHost, out.api.unitName)!);

      // Run exactly what the deploy wrote: the mock serves each source's data plane.
      const env = deployed;
      const port = yield* freePort();
      const program = yield* bundleInto(fixture("telemetry-api.ts"));
      const { output } = yield* runUnit(program.appDir, program.entryRel, {
        ...env,
        PORT: String(port),
        HOST: "127.0.0.1",
      });
      const base = `http://127.0.0.1:${port}`;
      yield* untilAnswers(`${base}/health`, output);

      // The mock's ingesting host accepts a source's data only with that
      // source's own token (403 otherwise), so arriving there proves the token.
      const log = yield* call(`${base}/log`);
      expect(log).toEqual({ status: 200, body: JSON.stringify({ sent: 1 }) });
      expect(here.mock.ingested(String(out.logs.id)).logs).toContainEqual({
        message: "order placed",
        orderId: "o-1",
      });

      const metric = yield* call(`${base}/metric`);
      expect(metric).toEqual({ status: 200, body: JSON.stringify({ sent: 1 }) });
      expect(here.mock.ingested(String(out.metrics.id)).metrics).toEqual([
        { name: "orders_total", counter: { value: 1 }, tags: { region: "eu" } },
      ]);
      // The background loop (ServerHost.run + withHostRuntime) logged too.
      expect(
        yield* eventually(() =>
          here.mock
            .ingested(String(out.logs.id))
            .logs.some((e) => (e as { message?: string }).message === "background started"),
        ),
      ).toBe(true);
      // Each source got only its own data.
      expect(here.mock.ingested(String(out.logs.id)).metrics).toEqual([]);

      // ShipLogs: Effect's own logs, batched every 200 ms into AppLogs.
      expect(yield* call(`${base}/ship`)).toEqual({ status: 200, body: '{"logged":1}' });
      const shippedLine = () =>
        here.mock
          .ingested(String(out.logs.id))
          .logs.find((e) => (e as { message?: string }).message === "shipped line");
      expect(yield* eventually(() => shippedLine() !== undefined)).toBe(true);
      expect(shippedLine()).toMatchObject({
        message: "shipped line",
        level: "Info",
        orderId: "o-1",
      });

      const query = yield* call(`${base}/query`);
      const queries = runtimeAccount.mock.requests().filter((r) => r.operationId === "query");
      expect({ status: query.status, count: queries.length }).toEqual({ status: 200, count: 1 });
      expect(queries[0]!.body).toMatchObject({
        source_id: String(out.logs.id),
        query: "SELECT dt, raw FROM {{source}}",
      });
      // Nothing reached the deployer's account at runtime.
      expect(mock.requests().filter((r) => r.operationId === "query")).toEqual([]);
      yield* stack.destroy();
    }).pipe(Effect.scoped),
  options,
);

// ---------------------------------------------------------------------------
// Telemetry export (Telemetry.Export on a host, otlpLayer in-process)
// ---------------------------------------------------------------------------

const deployOtel = () =>
  withAddresses(here.mock)(
    Effect.gen(function* () {
      const server = yield* TelemetryBox;
      const api = yield* OtelApi;
      const otel = yield* Otel;
      return { server, api, otel };
    }),
  );

run(
  "export on a host: OTLP destinations bound as a secret; the host's spans, logs and metrics reach the source",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const out = yield* stack.deploy(deployOtel());
      const deployed = parseEnvFile(ssh.envFile(out.server.sshHost, out.api.unitName)!);
      const otelToken = reveal(out.otel.token);

      expect(
        Object.keys(deployed)
          .filter(
            (k) => !k.startsWith("ALCHEMY_STACK") && k !== "ALCHEMY_STAGE" && k !== "ALCHEMY_PHASE",
          )
          .sort(),
      ).toEqual(["ALCHEMY_OTEL_EXPORTERS", "HOST", "OTEL_SERVICE_NAME", "PORT"]);
      // The destinations: the Otel source's /v1/* with its own bearer, as a secret.
      expect(JSON.parse(deployed.ALCHEMY_OTEL_EXPORTERS!)._tag).toEqual("Redacted");
      const destinations = JSON.parse(unpacked(deployed.ALCHEMY_OTEL_EXPORTERS)!);
      expect(destinations).toEqual([
        {
          traces: {
            url: otlpUrl(out.otel.ingestingHost!, "traces"),
            headers: { Authorization: `Bearer ${otelToken}` },
          },
          logs: {
            url: otlpUrl(out.otel.ingestingHost!, "logs"),
            headers: { Authorization: `Bearer ${otelToken}` },
          },
          metrics: {
            url: otlpUrl(out.otel.ingestingHost!, "metrics"),
            headers: { Authorization: `Bearer ${otelToken}` },
          },
        },
      ]);
      expect(unpacked(deployed.OTEL_SERVICE_NAME)).toEqual("otel-api");
      for (const secret of [otelToken]) {
        expect(ssh.ops.some((op) => (op.command ?? op.remote ?? "").includes(secret))).toBe(false);
        expect(JSON.stringify(out.api)).not.toContain(secret);
      }

      // Runtime: exactly the deployed env; the mock serves both sources' data plane.
      const env: Record<string, string> = { ...deployed, HOST: "127.0.0.1" };
      const port = yield* freePort();
      env.PORT = String(port);
      const program = yield* bundleInto(fixture("otel-api.ts"));
      const { child, output } = yield* runUnit(program.appDir, program.entryRel, env);
      const base = `http://127.0.0.1:${port}`;
      yield* untilAnswers(`${base}/health`, output);
      expect(yield* call(`${base}/orders?id=o-7`)).toEqual({
        status: 200,
        body: '{"orderId":"o-7"}',
      });

      // The OTLP exporters of a process host batch on Effect's periodic
      // interval (5 s): wait (bounded) for the batch to reach the Otel source,
      // whose ingesting host takes only that source's token.
      // NOTE: a stop does not flush them: Cloud/Bootstrap.ts runs the process
      // without SIGTERM handling, so the root scope never closes on `systemctl stop`.
      const exported = () => here.mock.ingested(String(out.otel.id)).otlp;
      yield* eventually(
        () =>
          exported().traces.length > 0 &&
          exported().logs.length > 0 &&
          exported().metrics.length > 0,
      );
      yield* stopGracefully(child);
      const otlp = exported();
      expect({
        traces: otlp.traces.length > 0,
        logs: otlp.logs.length > 0,
        metrics: otlp.metrics.length > 0,
      }).toEqual({ traces: true, logs: true, metrics: true });
      // Traces and logs: OTLP/JSON (stored parsed). The named span, its attributes.
      const traces = JSON.stringify(otlp.traces);
      expect(traces).toContain('"name":"orders.place"');
      expect(traces).toContain('"key":"order.id"');
      expect(traces).toContain('"stringValue":"o-7"');
      expect(traces).toContain("otel-api");
      const logs = JSON.stringify(otlp.logs);
      expect(logs).toContain("order placed");
      expect(logs).toContain('"key":"orderId"');
      // Metrics: OTLP/protobuf, recorded undecoded; protobuf strings are raw
      // UTF-8, so the metric names are visible in the bytes.
      const metrics = otlp.metrics as Array<{
        contentType: string;
        size: number;
        bytes: Uint8Array;
      }>;
      expect(metrics.every((m) => m.contentType === "application/x-protobuf" && m.size > 0)).toBe(
        true,
      );
      const metricBytes = metrics.map((m) => new TextDecoder().decode(m.bytes)).join("");
      expect(metricBytes).toContain("orders_placed");
      expect(metricBytes).toContain("order_value_eur");
      // No token inside any exported payload; never printed by the process.
      expect(traces.includes(otelToken) || logs.includes(otelToken)).toBe(false);
      expect(metricBytes.includes(otelToken)).toBe(false);
      expect(output.join("").includes(otelToken)).toBe(false);
      yield* stack.destroy();
    }).pipe(Effect.scoped),
  options,
);

run(
  "otlpLayer (the stack's own telemetry): spans and logs reach the source's /v1/* with the bearer; the token is in no payload",
  () =>
    Effect.gen(function* () {
      const otlp = yield* stub((request) =>
        request.method === "POST" ? new Response(null, { status: 200 }) : undefined,
      );
      const token = "deploy-traces-token-value";
      yield* Effect.logInfo("deploying").pipe(
        Effect.withSpan("deploy-step"),
        Effect.provide(
          BetterStack.Telemetry.otlpLayer({
            token: Redacted.make(token),
            ingestingHost: otlp.url,
            serviceName: "deploys",
          }),
        ),
      );
      // The layer's scope closed above: everything was flushed.
      const paths = new Set(otlp.requests.map((r) => r.path));
      expect([paths.has("/v1/logs"), paths.has("/v1/traces")]).toEqual([true, true]);
      expect([...paths].every((p) => /^\/v1\/(logs|traces|metrics)$/.test(p))).toBe(true);
      expect(otlp.requests.every((r) => r.headers.authorization === `Bearer ${token}`)).toBe(true);
      expect(otlp.requests.find((r) => r.path === "/v1/traces")!.text).toContain("deploy-step");
      expect(otlp.requests.find((r) => r.path === "/v1/logs")!.text).toContain("deploying");
      expect(otlp.requests.some((r) => r.text.includes(token))).toBe(false);
      // The verified wire format: JSON traces/logs, protobuf metrics.
      const typeOf = (path: string) => [
        ...new Set(
          otlp.requests.filter((r) => r.path === path).map((r) => r.headers["content-type"]),
        ),
      ];
      expect(typeOf("/v1/traces")).toEqual(["application/json"]);
      expect(typeOf("/v1/logs")).toEqual(["application/json"]);
      // The headers helper, for exporters that are not Effect's.
      expect(
        Redacted.value(
          BetterStack.Telemetry.otlpEnv({ token, ingestingHost: "s1.example.com" })
            .OTEL_EXPORTER_OTLP_HEADERS,
        ),
      ).toEqual(`Authorization=Bearer%20${token}`);
    }).pipe(Effect.scoped),
  options,
);
