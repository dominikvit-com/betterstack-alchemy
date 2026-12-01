/**
 * The Errors bindings' host: a `Cloud.Service` that binds an application's
 * DSN (`Dsn`) and release registration (`RegisterRelease`) and exercises
 * both over HTTP. Deployed offline by `Bindings.test.ts`, then bundled and
 * run with the local `node`.
 */
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../../src/index.ts";

const team = process.env.BETTERSTACK_TEST_MODE === "live" ? {} : { teamId: "t1" };

export const ErrorsBox = BetterStack.Cloud.Server("ErrorsBox", {
  serverType: "AM1",
  image: "ubuntu-26-04",
  ...team,
});

export const ErrorsApp = BetterStack.Errors.Application("ErrorsApp", { platform: "node_errors" });

/** The explicit token `RegisterRelease` binds (an Errors API token in real use). */
export const ErrorsToken = BetterStack.apiTokenFromConfig("BINDINGS_TEST_ERRORS_TOKEN");

export default class ErrorsApi extends BetterStack.Cloud.Service<ErrorsApi>()(
  "ErrorsApi",
  { server: ErrorsBox, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const dsn = yield* BetterStack.Errors.Dsn(ErrorsApp);
    const register = yield* BetterStack.Errors.RegisterRelease(ErrorsApp, ErrorsToken);
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const path = new URL(request.url, "http://x").pathname;
        if (path === "/health") return yield* HttpServerResponse.json({ ok: true });
        if (path === "/dsn") {
          const plain = Redacted.value(yield* dsn);
          const value = new URL(plain);
          return yield* HttpServerResponse.json({
            host: value.host,
            project: value.pathname,
            keyLength: value.username.length,
            // What a Sentry SDK reads by itself: the same plain DSN.
            sentryEnvIsTheDsn: process.env.SENTRY_DSN === plain,
          });
        }
        if (path === "/release") {
          const result = yield* register({ version: "1.2.3", environment: ["production"] });
          return yield* HttpServerResponse.json({ version: result.version ?? null });
        }
        return HttpServerResponse.text("not found", { status: 404 });
      }).pipe(
        Effect.catch((error) =>
          HttpServerResponse.json(
            { error: (error as { _tag?: string })._tag ?? "unknown" },
            { status: 502 },
          ),
        ),
        Effect.orDie,
      ),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(BetterStack.Errors.DsnLive, BetterStack.Errors.RegisterReleaseHttp),
    ),
  ),
) {}
