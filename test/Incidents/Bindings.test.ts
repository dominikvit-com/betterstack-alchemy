/**
 * The Incidents bindings (`SendHeartbeat`, `FailHeartbeat`,
 * `ReportHeartbeat`, `heartbeatJob`, `CreateIncident`,
 * `AcknowledgeIncident`, `ResolveIncident`, `CreateStatusReport`,
 * `CreateStatusUpdate`), tested from a host:
 *
 * 1. deploy — bound inside a `Cloud.Service` (fake SSH): the env file holds
 *    the heartbeat's URL, the two explicitly passed API tokens under their
 *    own names and the status page's id, never the deployer's token, no
 *    secret in attributes or SSH commands; a no-op redeploy is a no-op;
 * 2. runtime — the fixture bundled and RUN with the local `node` on the env
 *    the deploy produced: pings arrive at the heartbeat URL (send, fail,
 *    report with exit code and output, the job helper both ways); incidents
 *    are opened, acknowledged and resolved, and a status report and update
 *    posted, all with the bound token, in that token's account.
 *
 * Offline only: live, these would notify people.
 */
import { join } from "node:path";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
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
import IncidentsApi from "./fixtures/incidents-api.ts";
import { IncidentsBox, JobDone, PublicStatus } from "./fixtures/shared.ts";

const ssh = makeFakeSsh();
const { test } = Test.make({ providers: hostProviders(providers(), ssh) });
const run = test.provider.skipIf(mode !== "offline");
const options = { tags: ["provider:betterstack:incidents", "unit"], timeout: 120_000 };

const here = forFile(import.meta.path);
/** The account the explicit tokens belong to: not the deployer's. */
const runtimeAccount = forFile(join(import.meta.dir, "runtime-account"));
const RUNTIME_TOKEN = "mock-test-Incidents-runtime-account";
const DEPLOYER_TOKEN = "mock-test-Incidents-Bindings-test-ts";

const reveal = (value: unknown): string =>
  Redacted.isRedacted(value) ? String(Redacted.value(value)) : String(value);

const deploy = () =>
  withAddresses(here.mock)(
    Effect.gen(function* () {
      const server = yield* IncidentsBox;
      const api = yield* IncidentsApi;
      const heartbeat = yield* JobDone;
      const page = yield* PublicStatus;
      return { server, api, heartbeat, page };
    }),
  );

const setTokens = () => {
  process.env.BINDINGS_TEST_INCIDENTS_TOKEN = RUNTIME_TOKEN;
  process.env.BINDINGS_TEST_STATUS_TOKEN = RUNTIME_TOKEN;
  runtimeAccount.mock.reset();
};

run(
  "deploy: the env file holds the heartbeat URL, the explicit tokens and the page id, nothing else",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      setTokens();
      const out = yield* stack.deploy(deploy());
      const host = out.server.sshHost;
      const text = ssh.envFile(host, out.api.unitName)!;
      const env = parseEnvFile(text);
      const heartbeatUrl = reveal(out.heartbeat.url);
      expect(heartbeatUrl).toMatch(/^https?:\/\//);

      expect(Object.keys(env).sort()).toEqual(
        [
          "ALCHEMY_PHASE",
          "ALCHEMY_STACK_NAME",
          "ALCHEMY_STAGE",
          "BETTERSTACK_HEARTBEAT_JOBDONE_URL",
          "BETTERSTACK_INCIDENTS_URL",
          "BETTERSTACK_STATUS_PAGE_PUBLICSTATUS_ID",
          "BINDINGS_TEST_INCIDENTS_TOKEN",
          "BINDINGS_TEST_STATUS_TOKEN",
          "HOST",
          "PORT",
        ].sort(),
      );
      // The heartbeat's URL is its whole credential, and a secret.
      expect(env.BETTERSTACK_HEARTBEAT_JOBDONE_URL).toEqual(
        JSON.stringify({ _tag: "Redacted", value: heartbeatUrl }),
      );
      expect(unpacked(env.BINDINGS_TEST_INCIDENTS_TOKEN)).toEqual(RUNTIME_TOKEN);
      expect(unpacked(env.BINDINGS_TEST_STATUS_TOKEN)).toEqual(RUNTIME_TOKEN);
      expect(unpacked(env.BETTERSTACK_STATUS_PAGE_PUBLICSTATUS_ID)).toEqual(String(out.page.id));
      expect(env.BETTERSTACK_INCIDENTS_URL).toEqual(here.mock.endpoints().incidents);
      expect(text).not.toContain(DEPLOYER_TOKEN);

      for (const secret of [heartbeatUrl, RUNTIME_TOKEN]) {
        expect(ssh.ops.some((op) => (op.command ?? op.remote ?? "").includes(secret))).toBe(false);
        expect(JSON.stringify(out.api)).not.toContain(secret);
      }
      // Binding at deploy pinged nothing and opened nothing.
      expect(runtimeAccount.mock.requests()).toEqual([]);
      expect(
        mock
          .requests()
          .filter((r) => /incident|status_report|status_update/.test(r.operationId ?? "")),
      ).toEqual([]);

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
  "runtime: heartbeats, incidents and status reports from a node-run host, with the bound credentials",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      setTokens();
      const out = yield* stack.deploy(deploy());
      const deployed = parseEnvFile(ssh.envFile(out.server.sshHost, out.api.unitName)!);
      // The token's team sees the same status page (one team, two tokens).
      const page = here.mock.get("incidents", "status_page", String(out.page.id))!;
      runtimeAccount.mock.seed("incidents", "status_page", page.attributes, {
        id: String(out.page.id),
      });

      // Exactly the deployed env: the heartbeat URL points at the mock's data plane.
      const env = deployed;
      const port = yield* freePort();
      const program = yield* bundleInto(join(import.meta.dir, "fixtures", "incidents-api.ts"));
      const { output } = yield* runUnit(program.appDir, program.entryRel, {
        ...env,
        PORT: String(port),
        HOST: "127.0.0.1",
      });
      const base = `http://127.0.0.1:${port}`;
      yield* untilAnswers(`${base}/health`, output);

      // Heartbeats: GET <url>, GET <url>/fail, POST <url>/<exit code> with the output.
      expect(yield* call(`${base}/ping`)).toEqual({ status: 200, body: '{"done":"ping"}' });
      expect(yield* call(`${base}/fail`)).toEqual({ status: 200, body: '{"done":"fail"}' });
      expect(yield* call(`${base}/report`)).toEqual({ status: 200, body: '{"done":"report"}' });
      expect(yield* call(`${base}/job-ok`)).toEqual({ status: 200, body: '{"result":42}' });
      expect(yield* call(`${base}/job-fail`)).toEqual({
        status: 200,
        body: '{"failed":"backup failed"}',
      });
      const pings = here.mock.heartbeatPings(String(out.heartbeat.id));
      expect(pings.map((p) => [p.kind, p.exitCode ?? null])).toEqual([
        ["success", null],
        ["fail", null],
        ["exit", 2],
        ["success", null],
        ["exit", 1],
      ]);
      expect(pings[2]!.output).toEqual("disk full");
      expect(pings[4]!.output).toContain("backup failed");

      // Incidents, with the bound token, in its account.
      const opened = yield* call(`${base}/incident`);
      expect(opened.status).toEqual(200);
      const id = (JSON.parse(opened.body) as { id: string }).id;
      expect(id).toEqual(expect.any(String));
      expect((yield* call(`${base}/acknowledge?id=${id}`)).status).toEqual(200);
      expect((yield* call(`${base}/resolve?id=${id}`)).status).toEqual(200);

      // Status page: a report, then an update on it.
      const report = yield* call(`${base}/status-report`);
      expect(report.status).toEqual(200);
      const reportId = (JSON.parse(report.body) as { id: string }).id;
      const update = yield* call(`${base}/status-update?report=${reportId}`);
      expect(update.status).toEqual(200);

      const ops = runtimeAccount.mock
        .requests()
        .filter((r) => r.method !== "GET")
        .map((r) => r.operationId);
      expect(ops).toEqual([
        "create_incident",
        "acknowledge_incident",
        "resolve_incident",
        "create_status_report",
        "create_status_update",
      ]);
      // Subscribers are notified only on request: the binding sends `false` when the call
      // leaves it out (the API's own default is to notify).
      for (const operationId of ["create_status_report", "create_status_update"]) {
        const sent = runtimeAccount.mock.requests({ operationId })[0]!.body;
        expect((sent as Record<string, unknown>).notify_subscribers).toEqual(false);
      }
      const created = runtimeAccount.mock
        .requests()
        .find((r) => r.operationId === "create_incident")!;
      expect(created.body).toMatchObject({
        summary: "Bindings test incident",
        requester_email: "bindings@example.com",
        email: false,
      });
      // Nothing reached the deployer's account at runtime.
      expect(
        mock
          .requests()
          .filter((r) => /incident|status_report|status_update/.test(r.operationId ?? "")),
      ).toEqual([]);
      yield* stack.destroy();
    }).pipe(Effect.scoped),
  options,
);
