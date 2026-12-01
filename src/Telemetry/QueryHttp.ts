import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  bindApiToken,
  bindId,
  envKey,
  withCredentials,
  type ApiToken,
  type EnvValue,
} from "../BetterStackBindings.ts";
import * as Telemetry from "../sdk/services/telemetry.ts";
import { Query, type QueryClient } from "./Query.ts";
import type { Source } from "./Source.ts";

const TAG = "BetterStack.Telemetry.Query";

/**
 * The HTTP implementation of {@link Query} (`Telemetry.query` with the API
 * token you pass). Provide it on the host's implementation.
 *
 * @layer
 * @product Telemetry
 * @provides BetterStack.Telemetry.Query
 */
export const QueryHttp = Layer.succeed(
  Query,
  Effect.fn(TAG)(function* (source: Source, token: ApiToken) {
    const credentials = yield* bindApiToken(TAG, "telemetry", token);
    const sourceId = yield* bindId(
      TAG,
      envKey("SOURCE", source, "ID"),
      // Cast: at bind time an attribute is its Output, but the resource type declares the resolved value.
      source.id as unknown as EnvValue,
    );
    const query = withCredentials(Telemetry.query, credentials);
    const client: QueryClient = (request) =>
      Effect.flatMap(sourceId, (id) => query({ ...request, sourceId: id }));
    return client;
  }),
);
