/**
 * Helpers for the mock's own tests: an SDK layer pointed at a fresh tenant
 * of the process-wide mock (strict response validation on, so every answer
 * must decode through the generated schemas), and a failure probe.
 */
import * as ResponseValidation from "@distilled.cloud/core/response-validation";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { fromApiToken } from "../../src/sdk/credentials.ts";
import * as Retry from "../../src/sdk/retry.ts";
import { mockServer, type Tenant } from "./index.ts";

let tenants = 0;

/** A fresh, isolated mock account and the SDK layer that talks to it. */
export const freshTenant = (label: string, options: { readonly token?: string } = {}) => {
  const server = mockServer();
  const token = options.token ?? `mock-self-test-${label}-${++tenants}-${Date.now()}`;
  const tenant: Tenant = server.tenant(token);
  const layer = (overrides: { readonly token?: string } = {}) =>
    Layer.mergeAll(
      FetchHttpClient.layer,
      fromApiToken({
        apiToken: Redacted.make(overrides.token ?? token),
        endpoints: server.endpoints(),
        availabilityZone: server.defaultZone,
      }),
      ResponseValidation.strict,
    );
  /** Run an SDK effect against this tenant, strict, without retries. */
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Retry.none, Effect.provide(layer())) as Effect.Effect<A, E, never>;
  return { server, tenant, token, layer, run };
};

/** The typed failure of an effect, or a defect when it succeeded. */
export const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.exit(effect), (exit) =>
    Exit.isFailure(exit)
      ? Effect.succeed(
          exit.cause.reasons.flatMap((r) => (r._tag === "Fail" ? [r.error] : [])) as any[],
        )
      : Effect.die(new Error(`expected a failure, got ${JSON.stringify(exit.value)}`)),
  );
