/**
 * Shared scaffolding for the Telemetry bindings. NOT exported from
 * `index.ts`: each `<Op>Http.ts` is a thin layer over these.
 *
 * @internal
 */
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import { Bind, envKey, ingestCredentials, type EnvValue } from "../BetterStackBindings.ts";
import type { IngestCredentials } from "../sdk/credentials.ts";
import type { Source } from "./Source.ts";

/** The env keys a source binding writes: the source's own token and ingesting host. */
export const sourceKeys = (source: Pick<Source, "FQN">) => ({
  token: envKey("SOURCE", source, "TOKEN"),
  host: envKey("SOURCE", source, "INGESTING_HOST"),
});

/**
 * Bind a source's ingest token and host into the current host and return
 * the runtime `IngestCredentials` for the SDK's ingest operations. The
 * token is the source's own: it can only write into this source.
 */
export const bindSource = (
  tag: string,
  source: Source,
): Effect.Effect<Effect.Effect<Layer.Layer<IngestCredentials>, never, RuntimeContext>> =>
  Effect.gen(function* () {
    const keys = sourceKeys(source);
    const bind = yield* Bind;
    const env = yield* bind`${tag}(${source})`({
      env: {
        // Cast: at bind time an attribute is its Output, but the resource type declares the resolved value.
        [keys.token]: source.token as unknown as EnvValue,
        [keys.host]: source.ingestingHost as unknown as EnvValue,
      },
    });
    return ingestCredentials(env, keys);
  });
