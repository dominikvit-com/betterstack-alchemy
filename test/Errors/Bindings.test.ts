/**
 * The Errors bindings (`Dsn`, `RegisterRelease`) tested from a host, and
 * every kind of Better Stack binding on a FOREIGN host:
 *
 * 1. deploy — bound inside a `Cloud.Service` (fake SSH): the env file holds
 *    the DSN as `SENTRY_DSN`, the explicit Errors token and the application
 *    id, never the deployer's token; a no-op redeploy is a no-op;
 * 2. runtime — the fixture bundled and RUN with the local `node` on the env
 *    the deploy produced: the DSN reads back (and `SENTRY_DSN` holds it plain
 *    for a Sentry SDK), and a release is registered with the bound token, in
 *    that token's account, on the bound application only;
 * 3. foreign host — `Test.FakeHost`, a Platform that is not `Cloud.Service`
 *    and implements only the published `RuntimeContext` contract, receives
 *    the same env from a source, heartbeat, incident, DSN and release
 *    binding, with every secret still `Redacted`.
 *
 * Offline only.
 */
import { join } from "node:path";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { forFile, mock, mode, providers } from "../support/index.ts";
import {
  bundleInto,
  call,
  freePort,
  hostProviders,
  makeFakeSsh,
  parseEnvFile,
  runUnit,
  unpacked,
  untilAnswers,
  withAddresses,
} from "../Telemetry/fixtures/host.ts";
import ErrorsApi, { ErrorsApp, ErrorsBox } from "./fixtures/errors-api.ts";
import { FakeHost, FakeHostProvider, received } from "./fixtures/fake-host.ts";

const ssh = makeFakeSsh();
const { test } = Test.make({
  providers: Layer.mergeAll(hostProviders(providers(), ssh), FakeHostProvider()),
});
const run = test.provider.skipIf(mode !== "offline");
const options = { tags: ["provider:betterstack:errors", "unit"], timeout: 120_000 };

const here = forFile(import.meta.path);
const runtimeAccount = forFile(join(import.meta.dir, "runtime-account"));
const RUNTIME_TOKEN = "mock-test-Errors-runtime-account";
const DEPLOYER_TOKEN = "mock-test-Errors-Bindings-test-ts";

const reveal = (value: unknown): string =>
  Redacted.isRedacted(value) ? String(Redacted.value(value)) : String(value);

const deploy = () =>
  withAddresses(here.mock)(
    Effect.gen(function* () {
      const server = yield* ErrorsBox;
      const api = yield* ErrorsApi;
      const app = yield* ErrorsApp;
      return { server, api, app };
    }),
  );

run(
  "deploy: SENTRY_DSN, the explicit Errors token and the application id, nothing else",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      process.env.BINDINGS_TEST_ERRORS_TOKEN = RUNTIME_TOKEN;
      runtimeAccount.mock.reset();
      const out = yield* stack.deploy(deploy());
      const host = out.server.sshHost;
      const text = ssh.envFile(host, out.api.unitName)!;
      const env = parseEnvFile(text);
      const dsn = reveal(out.app.dsn);
      expect(dsn).toMatch(/^https:\/\/.+@.+\/.+$/);

      expect(Object.keys(env).sort()).toEqual(
        [
          "ALCHEMY_PHASE",
          "ALCHEMY_STACK_NAME",
          "ALCHEMY_STAGE",
          "BETTERSTACK_ERRORS_APPLICATION_ERRORSAPP_ID",
          "BETTERSTACK_ERRORS_URL",
          "BINDINGS_TEST_ERRORS_TOKEN",
          "HOST",
          "PORT",
          "SENTRY_DSN",
        ].sort(),
      );
      expect(env.SENTRY_DSN).toEqual(JSON.stringify({ _tag: "Redacted", value: dsn }));
      expect(unpacked(env.BINDINGS_TEST_ERRORS_TOKEN)).toEqual(RUNTIME_TOKEN);
      expect(unpacked(env.BETTERSTACK_ERRORS_APPLICATION_ERRORSAPP_ID)).toEqual(String(out.app.id));
      expect(env.BETTERSTACK_ERRORS_URL).toEqual(here.mock.endpoints().errors);
      expect(text).not.toContain(DEPLOYER_TOKEN);
      for (const secret of [dsn, RUNTIME_TOKEN]) {
        expect(ssh.ops.some((op) => (op.command ?? op.remote ?? "").includes(secret))).toBe(false);
        expect(JSON.stringify(out.api)).not.toContain(secret);
      }
      expect(runtimeAccount.mock.requests()).toEqual([]);

      const before = ssh.ops.filter((op) => op.host === host).length;
      const writes = mock.requests().filter((r) => r.method !== "GET").length;
      yield* stack.deploy(deploy());
      expect(ssh.ops.filter((op) => op.host === host).length).toEqual(before);
      expect(mock.requests().filter((r) => r.method !== "GET").length).toEqual(writes);
      yield* stack.destroy();
    }),
  options,
);

run(
  "runtime: the DSN reads back (and SENTRY_DSN is plain for Sentry); a release is registered with the bound token",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      process.env.BINDINGS_TEST_ERRORS_TOKEN = RUNTIME_TOKEN;
      runtimeAccount.mock.reset();
      const out = yield* stack.deploy(deploy());
      const deployed = parseEnvFile(ssh.envFile(out.server.sshHost, out.api.unitName)!);
      // The token's team sees the same application (one team, two tokens).
      const app = here.mock.get("errors", "application", String(out.app.id))!;
      runtimeAccount.mock.seed("errors", "application", app.attributes, { id: String(out.app.id) });

      const port = yield* freePort();
      const program = yield* bundleInto(join(import.meta.dir, "fixtures", "errors-api.ts"));
      const { output } = yield* runUnit(program.appDir, program.entryRel, {
        ...deployed,
        PORT: String(port),
        HOST: "127.0.0.1",
      });
      const base = `http://127.0.0.1:${port}`;
      yield* untilAnswers(`${base}/health`, output);

      const dsn = new URL(reveal(out.app.dsn));
      const read = yield* call(`${base}/dsn`);
      expect(read.status).toEqual(200);
      expect(JSON.parse(read.body)).toEqual({
        host: dsn.host,
        project: dsn.pathname,
        keyLength: dsn.username.length,
        sentryEnvIsTheDsn: true,
      });

      const release = yield* call(`${base}/release`);
      expect(release.status).toEqual(200);
      const sent = runtimeAccount.mock.requests().filter((r) => r.operationId === "create_release");
      expect(sent.length).toEqual(1);
      expect(sent[0]!.body).toMatchObject({
        version: "1.2.3",
        applications: [Number(out.app.id)],
        environment: ["production"],
      });
      expect(mock.requests().filter((r) => r.operationId === "create_release")).toEqual([]);
      yield* stack.destroy();
    }).pipe(Effect.scoped),
  options,
);

run(
  "a foreign host (not Cloud.Service) receives exactly the bindings' env, secrets still Redacted",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      process.env.BINDINGS_TEST_ERRORS_TOKEN = RUNTIME_TOKEN;
      const Logs = BetterStack.Telemetry.Source("EdgeLogs", { platform: "http" });
      const Alive = BetterStack.Incidents.Heartbeat("EdgeAlive", {
        period: 60,
        grace: 60,
        paused: true,
      });
      const program = Effect.gen(function* () {
        yield* BetterStack.Telemetry.IngestLogs(Logs);
        yield* BetterStack.Incidents.SendHeartbeat(Alive);
        yield* BetterStack.Incidents.CreateIncident(
          BetterStack.apiTokenFromConfig("BINDINGS_TEST_ERRORS_TOKEN"),
        );
        yield* BetterStack.Errors.Dsn(ErrorsApp);
        yield* BetterStack.Errors.RegisterRelease(
          ErrorsApp,
          BetterStack.apiTokenFromConfig("BINDINGS_TEST_ERRORS_TOKEN"),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            BetterStack.Telemetry.IngestLogsHttp,
            BetterStack.Incidents.SendHeartbeatHttp,
            BetterStack.Incidents.CreateIncidentHttp,
            BetterStack.Errors.DsnLive,
            BetterStack.Errors.RegisterReleaseHttp,
          ),
        ),
      );
      const out = yield* stack.deploy(
        Effect.gen(function* () {
          const edge = yield* FakeHost("Edge", {}, program) as Effect.Effect<{
            envKeys: string[];
            secretKeys: string[];
          }>;
          return { edge, logs: yield* Logs, alive: yield* Alive, app: yield* ErrorsApp };
        }),
      );
      expect(out.edge.envKeys).toEqual(
        [
          "BETTERSTACK_ERRORS_APPLICATION_ERRORSAPP_ID",
          "BETTERSTACK_ERRORS_URL",
          "BETTERSTACK_HEARTBEAT_EDGEALIVE_URL",
          "BETTERSTACK_INCIDENTS_URL",
          "BETTERSTACK_SOURCE_EDGELOGS_INGESTING_HOST",
          "BETTERSTACK_SOURCE_EDGELOGS_TOKEN",
          "BINDINGS_TEST_ERRORS_TOKEN",
          "SENTRY_DSN",
        ].sort(),
      );
      // Every credential arrives as a secret; ids and hosts as plain values.
      expect(out.edge.secretKeys).toEqual(
        [
          "BETTERSTACK_HEARTBEAT_EDGEALIVE_URL",
          "BETTERSTACK_SOURCE_EDGELOGS_TOKEN",
          "BINDINGS_TEST_ERRORS_TOKEN",
          "SENTRY_DSN",
        ].sort(),
      );
      // The secret the host received is the source's own token (packed in Alchemy's marker).
      const env = received.get("Edge")!;
      expect(JSON.parse(reveal(env.BETTERSTACK_SOURCE_EDGELOGS_TOKEN))).toEqual({
        _tag: "Redacted",
        value: reveal(out.logs.token),
      });
      expect(JSON.stringify(out.edge)).not.toContain(reveal(out.logs.token));
      yield* stack.destroy();
    }),
  options,
);
