import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ApiToken } from "../BetterStackBindings.ts";
import * as Incidents from "../sdk/services/incidents.ts";
import { bindIncidentsOperation } from "./BindingHttp.ts";
import { CreateIncident, type CreateIncidentClient } from "./CreateIncident.ts";

const TAG = "BetterStack.Incidents.CreateIncident";

/**
 * The HTTP implementation of {@link CreateIncident} (`Incidents.createIncident` with the API
 * token you pass). Provide it on the host's implementation.
 *
 * @layer
 * @product Incidents
 * @provides BetterStack.Incidents.CreateIncident
 */
export const CreateIncidentHttp = Layer.succeed(
  CreateIncident,
  Effect.fn(TAG)(function* (token: ApiToken) {
    const client: CreateIncidentClient = yield* bindIncidentsOperation(
      TAG,
      Incidents.createIncident,
      token,
    );
    return client;
  }),
);
