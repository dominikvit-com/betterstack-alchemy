import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { noCredentials, withCredentials } from "../BetterStackBindings.ts";
import * as HeartbeatApi from "../sdk/services/heartbeat.ts";
import { bindHeartbeat } from "./BindingHttp.ts";
import type { Heartbeat } from "./Heartbeat.ts";
import { SendHeartbeat, type SendHeartbeatClient } from "./SendHeartbeat.ts";

const TAG = "BetterStack.Incidents.SendHeartbeat";

/**
 * The HTTP implementation of {@link SendHeartbeat} (`GET <heartbeat url>`).
 * Provide it on the host's implementation.
 *
 * @layer
 * @product Incidents
 * @provides BetterStack.Incidents.SendHeartbeat
 */
export const SendHeartbeatHttp = Layer.succeed(
  SendHeartbeat,
  Effect.fn(TAG)(function* (heartbeat: Heartbeat) {
    const url = yield* bindHeartbeat(TAG, heartbeat);
    const send = withCredentials(HeartbeatApi.sendHeartbeat, noCredentials);
    const client: SendHeartbeatClient = () =>
      Effect.flatMap(url, (u) => send({ url: u })).pipe(Effect.asVoid);
    return client;
  }),
);
