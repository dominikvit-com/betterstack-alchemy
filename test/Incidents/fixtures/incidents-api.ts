/**
 * The Incidents bindings' host: a `Cloud.Service` that binds a heartbeat
 * (`SendHeartbeat`, `FailHeartbeat`, `ReportHeartbeat`, `heartbeatJob`),
 * the incident operations and the status-page operations, and exercises
 * each over HTTP. Deployed offline by `Bindings.test.ts`, then bundled and
 * run with the local `node`.
 */
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../../src/index.ts";
import { IncidentsBox, IncidentsToken, JobDone, PublicStatus, StatusToken } from "./shared.ts";

export default class IncidentsApi extends BetterStack.Cloud.Service<IncidentsApi>()(
  "IncidentsApi",
  { server: IncidentsBox, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const ping = yield* BetterStack.Incidents.SendHeartbeat(JobDone);
    const fail = yield* BetterStack.Incidents.FailHeartbeat(JobDone);
    const report = yield* BetterStack.Incidents.ReportHeartbeat(JobDone);
    const watched = yield* BetterStack.Incidents.heartbeatJob(JobDone);
    const open = yield* BetterStack.Incidents.CreateIncident(IncidentsToken);
    const acknowledge = yield* BetterStack.Incidents.AcknowledgeIncident(IncidentsToken);
    const resolve = yield* BetterStack.Incidents.ResolveIncident(IncidentsToken);
    const statusReport = yield* BetterStack.Incidents.CreateStatusReport(PublicStatus, StatusToken);
    const statusUpdate = yield* BetterStack.Incidents.CreateStatusUpdate(PublicStatus, StatusToken);
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url, "http://x");
        const param = (name: string) => url.searchParams.get(name) ?? "";
        switch (url.pathname) {
          case "/health":
            return yield* HttpServerResponse.json({ ok: true });
          case "/ping":
            yield* ping();
            return yield* HttpServerResponse.json({ done: "ping" });
          case "/fail":
            yield* fail();
            return yield* HttpServerResponse.json({ done: "fail" });
          case "/report":
            yield* report(2, "disk full");
            return yield* HttpServerResponse.json({ done: "report" });
          case "/job-ok":
            return yield* HttpServerResponse.json({ result: yield* watched(Effect.succeed(42)) });
          case "/job-fail": {
            const outcome = yield* watched(Effect.fail("backup failed")).pipe(Effect.flip);
            return yield* HttpServerResponse.json({ failed: outcome });
          }
          case "/incident": {
            const incident = yield* open({
              summary: "Bindings test incident",
              requesterEmail: "bindings@example.com",
              call: false,
              sms: false,
              email: false,
              push: false,
              criticalAlert: false,
            });
            return yield* HttpServerResponse.json({ id: incident.id });
          }
          case "/acknowledge":
            yield* acknowledge({ id: param("id"), acknowledgedBy: "bindings@example.com" });
            return yield* HttpServerResponse.json({ done: "acknowledge" });
          case "/resolve":
            yield* resolve({ id: param("id"), resolvedBy: "bindings@example.com" });
            return yield* HttpServerResponse.json({ done: "resolve" });
          case "/status-report": {
            const created = yield* statusReport({
              title: "Planned maintenance",
              message: "Database upgrade",
              reportType: "maintenance",
              startsAt: "2030-01-01T00:00:00Z",
              endsAt: "2030-01-01T01:00:00Z",
              // No `notifySubscribers`: the binding defaults it to false.
            });
            return yield* HttpServerResponse.json({ id: created.id });
          }
          case "/status-update": {
            const created = yield* statusUpdate({
              statusReportId: param("report"),
              message: "Still on schedule",
            });
            return yield* HttpServerResponse.json({ id: created.id });
          }
        }
        return HttpServerResponse.text("not found", { status: 404 });
      }).pipe(
        Effect.catch((error) =>
          HttpServerResponse.json(
            { error: (error as { _tag?: string })._tag ?? String(error) },
            { status: 502 },
          ),
        ),
        Effect.orDie,
      ),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        BetterStack.Incidents.SendHeartbeatHttp,
        BetterStack.Incidents.FailHeartbeatHttp,
        BetterStack.Incidents.ReportHeartbeatHttp,
        BetterStack.Incidents.CreateIncidentHttp,
        BetterStack.Incidents.AcknowledgeIncidentHttp,
        BetterStack.Incidents.ResolveIncidentHttp,
        BetterStack.Incidents.CreateStatusReportHttp,
        BetterStack.Incidents.CreateStatusUpdateHttp,
      ),
    ),
  ),
) {}
