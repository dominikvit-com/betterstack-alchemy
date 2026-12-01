import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { noCredentials, withCredentials } from "../BetterStackBindings.ts";
import * as HeartbeatApi from "../sdk/services/heartbeat.ts";
import { bindHeartbeat } from "./BindingHttp.ts";
import { FailHeartbeat, type FailHeartbeatClient } from "./FailHeartbeat.ts";
import type { Heartbeat } from "./Heartbeat.ts";

const TAG = "BetterStack.Incidents.FailHeartbeat";

/**
 * The HTTP implementation of {@link FailHeartbeat} (`GET <heartbeat url>/fail`).
 * Provide it on the host's implementation.
 *
 * @layer
 * @product Incidents
 * @provides BetterStack.Incidents.FailHeartbeat
 */
export const FailHeartbeatHttp = Layer.succeed(
  FailHeartbeat,
  Effect.fn(TAG)(function* (heartbeat: Heartbeat) {
    const url = yield* bindHeartbeat(TAG, heartbeat);
    const fail = withCredentials(HeartbeatApi.failHeartbeat, noCredentials);
    const client: FailHeartbeatClient = () =>
      Effect.flatMap(url, (u) => fail({ url: u })).pipe(Effect.asVoid);
    return client;
  }),
);
