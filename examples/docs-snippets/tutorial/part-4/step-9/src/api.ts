// file: src/api.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Metric from "effect/Metric";
import { Errors, Otel } from "./monitoring.ts";
import { Box, Data } from "./server.ts";

const filesWritten = Metric.counter("files_written", {
  description: "Files stored on the volume",
  incremental: true,
});
const fileSize = Metric.histogram("file_size_bytes", {
  description: "Size of the stored files",
  boundaries: [1_000, 10_000, 100_000, 1_000_000],
});

/** Store one file: a span named `writeFile`, its path and size on the span, two metrics, a log line. */
const writeFile = Effect.fn("writeFile")(function* (file: string, body: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(file, body);
  const bytes = new TextEncoder().encode(body).byteLength;
  yield* Effect.annotateCurrentSpan({ "file.path": file, "file.bytes": bytes });
  yield* Metric.update(filesWritten, 1);
  yield* Metric.update(fileSize, bytes);
  yield* Effect.logInfo("file written").pipe(Effect.annotateLogs({ file, bytes }));
});

export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  { server: Box, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const mount = yield* BetterStack.Cloud.MountVolume(Data, { path: "/data" });
    yield* BetterStack.Errors.Dsn(Errors);

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url, "http://service");
        if (url.pathname === "/health") {
          return yield* HttpServerResponse.json({ ok: true });
        }
        const fs = yield* FileSystem.FileSystem;
        const file = `${mount.path}${url.pathname}`;

        if (request.method === "PUT") {
          const body = yield* request.text;
          yield* writeFile(file, body);
          return HttpServerResponse.empty({ status: 204 });
        }

        if (request.method === "GET") {
          const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
          if (text === undefined) {
            return HttpServerResponse.text("Not found", { status: 404 });
          }
          return HttpServerResponse.text(text);
        }

        return HttpServerResponse.text("Hello from Better Stack Cloud!");
      }).pipe(Effect.orDie),
    };
  }).pipe(
    Effect.provide(BetterStack.Cloud.MountVolumeLive),
    Effect.provide(BetterStack.Telemetry.Export({ source: Otel, serviceName: "api" })),
    Effect.provide(BetterStack.Errors.DsnLive),
  ),
) {}
