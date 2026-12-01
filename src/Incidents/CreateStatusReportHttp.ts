import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ApiToken } from "../BetterStackBindings.ts";
import * as Incidents from "../sdk/services/incidents.ts";
import { bindIncidentsOperation, bindStatusPageId } from "./BindingHttp.ts";
import { CreateStatusReport, type CreateStatusReportClient } from "./CreateStatusReport.ts";
import type { StatusPage } from "./StatusPage.ts";

const TAG = "BetterStack.Incidents.CreateStatusReport";

/**
 * The HTTP implementation of {@link CreateStatusReport} (`Incidents.createStatusReport` with the API
 * token you pass). Provide it on the host's implementation.
 *
 * @layer
 * @product Incidents
 * @provides BetterStack.Incidents.CreateStatusReport
 */
export const CreateStatusReportHttp = Layer.succeed(
  CreateStatusReport,
  Effect.fn(TAG)(function* (statusPage: StatusPage, token: ApiToken) {
    const operation = yield* bindIncidentsOperation(TAG, Incidents.createStatusReport, token);
    const statusPageId = yield* bindStatusPageId(TAG, statusPage);
    const client: CreateStatusReportClient = (request) =>
      Effect.flatMap(statusPageId, (id) =>
        // Subscribers are notified only on request (the API's own default is to notify).
        operation({
          ...request,
          notifySubscribers: request.notifySubscribers ?? false,
          statusPageId: id,
        }),
      );
    return client;
  }),
);
