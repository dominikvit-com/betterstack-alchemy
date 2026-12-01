/**
 * HTTP Service: serves `/health`, the greeting from `Config`, and the file
 * the {@link Worker} writes to the shared volume. Its logs go to the
 * Better Stack source whose token arrives in `env`.
 */
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../../src/index.ts";
import { API_PORT, Box, Data, Errors, Logs, MARKER_FILE, VOLUME_PATH } from "./shared.ts";

/** Send one log line to the Better Stack source (HTTP ingestion). */
const shipLog = (message: string) =>
  Effect.gen(function* () {
    const token = yield* Config.Redacted("BETTERSTACK_SOURCE_TOKEN");
    const host = yield* Config.String("BETTERSTACK_INGESTING_HOST");
    yield* Effect.tryPromise(() =>
      fetch(`https://${host}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${Redacted.value(token)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ message, dt: new Date().toISOString() }),
      }),
    );
  }).pipe(Effect.ignore);

export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  // The props are an Effect so they can carry the secrets of other resources.
  Effect.gen(function* () {
    const logs = yield* Logs;
    const errors = yield* Errors;
    return {
      server: Box,
      main: import.meta.url,
      port: API_PORT,
      env: {
        GREETING: "hello from Better Stack Cloud",
        BETTERSTACK_SOURCE_TOKEN: logs.token,
        BETTERSTACK_INGESTING_HOST: logs.ingestingHost,
        SENTRY_DSN: errors.dsn,
      },
    };
  }),
  Effect.gen(function* () {
    const volume = yield* Data;
    const mount = yield* BetterStack.Cloud.MountVolume(volume, { path: VOLUME_PATH });

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url, "http://service");
        if (url.pathname === "/health") {
          return yield* HttpServerResponse.json({ ok: true });
        }
        const greeting = yield* Config.String("GREETING");
        const fs = yield* FileSystem.FileSystem;
        const marker = yield* fs.readFileString(MARKER_FILE).pipe(Effect.orElseSucceed(() => ""));
        yield* shipLog(`GET ${url.pathname}`);
        return yield* HttpServerResponse.json({ greeting, mount: mount.path, marker });
      }).pipe(Effect.orDie),
    };
  }).pipe(Effect.provide(BetterStack.Cloud.MountVolumeLive)),
) {}
