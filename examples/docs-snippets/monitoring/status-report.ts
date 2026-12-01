// file: src/api.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Box } from "./shared.ts";

export const PublicStatus = BetterStack.Incidents.StatusPage("PublicStatus", {
  companyName: "Acme Cloud",
  timezone: "UTC",
});

// #region token
const IncidentsToken = BetterStack.apiTokenFromConfig("BETTERSTACK_INCIDENTS_TOKEN");
// #endregion token

export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  { server: Box, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const report = yield* BetterStack.Incidents.CreateStatusReport(PublicStatus, IncidentsToken);
    return {
      fetch: Effect.gen(function* () {
        const created = yield* report({
          title: "Degraded checkout",
          message: "We are looking into slow payments.",
          reportType: "manual",
          affectedResources: [{ statusPageResourceId: "456", status: "degraded" }],
          notifySubscribers: false,
        });
        return yield* HttpServerResponse.json({ id: created.id });
      }).pipe(Effect.orDie),
    };
  }).pipe(Effect.provide(BetterStack.Incidents.CreateStatusReportHttp)),
) {}
