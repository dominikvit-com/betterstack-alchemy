// file: src/api.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Box } from "./shared.ts";

const IncidentsToken = BetterStack.apiTokenFromConfig("BETTERSTACK_INCIDENTS_TOKEN");

export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  { server: Box, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const openIncident = yield* BetterStack.Incidents.CreateIncident(IncidentsToken);
    return {
      fetch: Effect.gen(function* () {
        const incident = yield* openIncident({
          summary: "Payments are failing",
          requesterEmail: "oncall@example.com",
          email: true,
        });
        return yield* HttpServerResponse.json({ id: incident.id });
      }).pipe(Effect.orDie),
    };
  }).pipe(Effect.provide(BetterStack.Incidents.CreateIncidentHttp)),
) {}
