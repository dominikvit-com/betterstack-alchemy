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
import * as Errors from "../sdk/services/errors.ts";
import type { Application } from "./Application.ts";
import { RegisterRelease, type RegisterReleaseClient } from "./RegisterRelease.ts";

const TAG = "BetterStack.Errors.RegisterRelease";

/**
 * The HTTP implementation of {@link RegisterRelease} (`Errors.createRelease`
 * with the API token you pass, on the bound application only). Provide it on
 * the host's implementation.
 *
 * @layer
 * @product Errors
 * @provides BetterStack.Errors.RegisterRelease
 */
export const RegisterReleaseHttp = Layer.succeed(
  RegisterRelease,
  Effect.fn(TAG)(function* (application: Application, token: ApiToken) {
    const credentials = yield* bindApiToken(TAG, "errors", token);
    const applicationId = yield* bindId(
      TAG,
      envKey("ERRORS_APPLICATION", application, "ID"),
      // Cast: at bind time an attribute is its Output, but the resource type declares the resolved value.
      application.id as unknown as EnvValue,
    );
    const create = withCredentials(Errors.createRelease, credentials);
    const client: RegisterReleaseClient = (request) =>
      Effect.flatMap(applicationId, (id) =>
        create({
          version: request.version,
          applications: [Number(id)],
          ...(request.environment !== undefined ? { environment: [...request.environment] } : {}),
        }),
      );
    return client;
  }),
);
