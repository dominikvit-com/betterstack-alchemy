/**
 * The deployer's endpoint overrides a management binding passes to its host:
 * credentials that cannot be resolved mean the default endpoints; any other
 * failure while resolving them is reported, never swallowed.
 */
import { expect, it } from "@alchemy.run/test";
import { CredentialsUnavailable } from "alchemy/Auth/Resolve";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { endpointOverride } from "../../src/BetterStackBindings.ts";
import { Credentials, DEFAULT_ENDPOINTS } from "../../src/sdk/credentials.ts";

const options = { tags: ["unit"], timeout: 10_000 };

const withCredentials = (config: Effect.Effect<any>) =>
  Effect.provide(endpointOverride("incidents"), Layer.succeed(Credentials, config));

it.live(
  "a deploy pointed at another endpoint passes it on; the defaults pass nothing",
  () =>
    Effect.gen(function* () {
      const config = (incidents: string) =>
        Effect.succeed({
          apiToken: Redacted.make("t"),
          teamId: undefined,
          endpoints: { ...DEFAULT_ENDPOINTS, incidents },
        });
      expect(yield* withCredentials(config("http://127.0.0.1:1/incidents"))).toEqual({
        BETTERSTACK_INCIDENTS_URL: "http://127.0.0.1:1/incidents",
      });
      expect(yield* withCredentials(config(DEFAULT_ENDPOINTS.incidents))).toEqual({});
      expect(yield* endpointOverride("incidents")).toEqual({});
    }),
  options,
);

it.live(
  "credentials that cannot be resolved mean the defaults; any other failure is reported",
  () =>
    Effect.gen(function* () {
      const unavailable = Effect.die(
        CredentialsUnavailable.make({ provider: "BetterStack", message: "no profile" }),
      );
      expect(yield* withCredentials(unavailable)).toEqual({});

      const broken = Effect.die(new Error("profile file is corrupt"));
      const exit = yield* Effect.exit(withCredentials(broken));
      expect(Exit.isFailure(exit)).toEqual(true);
    }),
  options,
);
