/**
 * `Test.FakeHost` — the smallest foreign Alchemy host there is, to prove the
 * Better Stack bindings neither name nor need `Cloud.Service`: a Platform
 * with its own `RuntimeContext` (the published `BaseRuntimeContext`
 * contract: `set`/`get`, nothing else) and a provider that records what the
 * bindings put into its env, the way a Cloudflare Worker or a Lambda
 * Function receives it (`Redacted` values kept as secrets, like a Worker's
 * `secret_text`).
 *
 * It never runs code: it only stands for "some host that is not ours".
 */
import * as Output from "alchemy/Output";
import { Platform } from "alchemy/Platform";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import {
  packEnvValueKeepRedacted,
  unpackEnvValue,
  type BaseRuntimeContext,
} from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

export interface FakeHostProps {
  env?: Record<string, unknown>;
}

export interface FakeHostAttributes {
  /** Every env key the host received. */
  envKeys: string[];
  /** The keys whose value arrived as a secret (`Redacted`). */
  secretKeys: string[];
}

export type FakeHost = Resource<"Test.FakeHost", FakeHostProps, FakeHostAttributes>;

/** What the provider received, by host id: the env as the platform would store it. */
export const received = new Map<string, Record<string, unknown>>();

const createRuntimeContext = (id: string): BaseRuntimeContext => {
  const env: Record<string, unknown> = {};
  return {
    Type: "Test.FakeHost",
    id,
    env,
    set: (key: string, output: Output.Output) =>
      Effect.sync(() => {
        env[key] = output.pipe(Output.map(packEnvValueKeepRedacted));
        return key;
      }),
    get: <T>(key: string) => Effect.sync(() => unpackEnvValue<T>(process.env[key]) as T),
  };
};

export const FakeHost: any = Platform<FakeHost>("Test.FakeHost", { createRuntimeContext });

export const FakeHostProvider = () =>
  Provider.effect(
    FakeHost as Resource<"Test.FakeHost", FakeHostProps, FakeHostAttributes> as never,
    Effect.succeed({
      reconcile: Effect.fn(function* ({ id, news }: { id: string; news: FakeHostProps }) {
        const env = news.env ?? {};
        received.set(id, env);
        const keys = Object.keys(env).sort();
        return {
          envKeys: keys,
          secretKeys: keys.filter((key) => Redacted.isRedacted(env[key])),
        } satisfies FakeHostAttributes;
      }),
      delete: Effect.fn(function* ({ id }: { id: string }) {
        received.delete(id);
      }),
    }) as never,
  );
