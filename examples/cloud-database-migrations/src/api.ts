/**
 * HTTP Service: lists the notes the migrations created, over the database's
 * private `connectionUri` (it arrives in `env` as `DATABASE_URL`).
 */
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Redacted from "effect/Redacted";
import pg from "pg";
import * as BetterStack from "../../../src/index.ts";
import { API_PORT, Box, Db } from "./shared.ts";

export default class Api extends BetterStack.Cloud.Service<Api>()(
  "Api",
  Effect.gen(function* () {
    const db = yield* Db;
    return {
      server: Box,
      main: import.meta.url,
      port: API_PORT,
      env: { DATABASE_URL: db.connectionUri, DATABASE_CA: db.caCertificate },
    };
  }),
  Effect.gen(function* () {
    return {
      fetch: Effect.gen(function* () {
        const url = yield* Config.Redacted("DATABASE_URL");
        const ca = yield* Config.String("DATABASE_CA");
        const notes = yield* Effect.promise(async () => {
          const client = new pg.Client({
            connectionString: Redacted.value(url).replace(/[?&]sslmode=[^&]*/, ""),
            ssl: { ca, rejectUnauthorized: true },
          });
          await client.connect();
          try {
            return (await client.query("SELECT id, body FROM notes ORDER BY id")).rows;
          } finally {
            await client.end();
          }
        });
        return yield* HttpServerResponse.json({ notes });
      }).pipe(Effect.orDie),
    };
  }),
) {}
