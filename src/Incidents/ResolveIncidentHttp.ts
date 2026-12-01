import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ApiToken } from "../BetterStackBindings.ts";
import * as Incidents from "../sdk/services/incidents.ts";
import { bindIncidentsOperation } from "./BindingHttp.ts";
import { ResolveIncident, type ResolveIncidentClient } from "./ResolveIncident.ts";

const TAG = "BetterStack.Incidents.ResolveIncident";

/**
 * The HTTP implementation of {@link ResolveIncident} (`Incidents.resolveIncident` with the API
 * token you pass). Provide it on the host's implementation.
 *
 * @layer
 * @product Incidents
 * @provides BetterStack.Incidents.ResolveIncident
 */
export const ResolveIncidentHttp = Layer.succeed(
  ResolveIncident,
  Effect.fn(TAG)(function* (token: ApiToken) {
    const client: ResolveIncidentClient = yield* bindIncidentsOperation(
      TAG,
      Incidents.resolveIncident,
      token,
    );
    return client;
  }),
);
