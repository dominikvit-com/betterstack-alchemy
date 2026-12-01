import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ApiToken } from "../BetterStackBindings.ts";
import * as Incidents from "../sdk/services/incidents.ts";
import { AcknowledgeIncident, type AcknowledgeIncidentClient } from "./AcknowledgeIncident.ts";
import { bindIncidentsOperation } from "./BindingHttp.ts";

const TAG = "BetterStack.Incidents.AcknowledgeIncident";

/**
 * The HTTP implementation of {@link AcknowledgeIncident} (`Incidents.acknowledgeIncident` with the API
 * token you pass). Provide it on the host's implementation.
 *
 * @layer
 * @product Incidents
 * @provides BetterStack.Incidents.AcknowledgeIncident
 */
export const AcknowledgeIncidentHttp = Layer.succeed(
  AcknowledgeIncident,
  Effect.fn(TAG)(function* (token: ApiToken) {
    const client: AcknowledgeIncidentClient = yield* bindIncidentsOperation(
      TAG,
      Incidents.acknowledgeIncident,
      token,
    );
    return client;
  }),
);
