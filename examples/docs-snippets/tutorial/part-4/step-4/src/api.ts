// file: src/api.ts
import * as BetterStack from "betterstack-alchemy";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Box, Data } from "./server.ts";

export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  { server: Box, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const mount = yield* BetterStack.Cloud.MountVolume(Data, { path: "/data" });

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
          yield* fs.writeFileString(file, body);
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
  }).pipe(Effect.provide(BetterStack.Cloud.MountVolumeLive)),
) {}
