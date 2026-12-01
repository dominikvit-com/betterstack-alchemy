/**
 * Shared scaffolding for the Incidents bindings. NOT exported from
 * `index.ts`: each `<Op>Http.ts` is a thin layer over these.
 *
 * @internal
 */
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import {
  Bind,
  bindApiToken,
  bindId,
  envKey,
  withCredentials,
  type ApiToken,
  type EnvValue,
} from "../BetterStackBindings.ts";
import type { BetterStackOpContext } from "../sdk/protocol.ts";
import type { Heartbeat } from "./Heartbeat.ts";
import type { StatusPage } from "./StatusPage.ts";

/** The env key a heartbeat binding writes: the heartbeat's secret URL. */
export const heartbeatKey = (heartbeat: Pick<Heartbeat, "FQN">) =>
  envKey("HEARTBEAT", heartbeat, "URL");

/**
 * Bind a heartbeat's secret URL into the current host and return its
 * runtime reader. The URL is the heartbeat's whole credential and can only
 * ping that heartbeat.
 */
export const bindHeartbeat = (
  tag: string,
  heartbeat: Heartbeat,
): Effect.Effect<Effect.Effect<string, never, RuntimeContext>> =>
  Effect.gen(function* () {
    const key = heartbeatKey(heartbeat);
    const bind = yield* Bind;
    const env = yield* bind`${tag}(${heartbeat})`({
      // Cast: at bind time an attribute is its Output, but the resource type declares the
      // resolved value (alchemy's `Resource` attribute types don't model the Output).
      env: { [key]: heartbeat.url as unknown as EnvValue },
    });
    return env.string(key);
  });

/**
 * Bind the explicit API token for an Incidents management operation and
 * return the operation, resolved with that token at call time.
 */
export const bindIncidentsOperation = <I, A, E>(
  tag: string,
  operation: (input: I) => Effect.Effect<A, E, BetterStackOpContext>,
  token: ApiToken,
): Effect.Effect<(input: I) => Effect.Effect<A, E, RuntimeContext>> =>
  Effect.map(bindApiToken(tag, "incidents", token), (credentials) =>
    withCredentials(operation, credentials),
  );

/** Bind a status page's id (not a secret) and return its runtime reader. */
// Cast: the attribute is an Output at bind time (see `bindHeartbeat`).
export const bindStatusPageId = (tag: string, statusPage: StatusPage) =>
  bindId(tag, envKey("STATUS_PAGE", statusPage, "ID"), statusPage.id as unknown as EnvValue);
