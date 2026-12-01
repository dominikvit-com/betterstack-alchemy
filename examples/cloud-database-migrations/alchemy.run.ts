/**
 * A Postgres whose schema is a directory of migrations, and a Service that
 * queries it:
 *
 * - `Db` — a `PG1` instance on the private network `Net`; `migrations`
 *   applies `./migrations` on every deploy (`src/shared.ts`)
 * - `Api` — an HTTP Service on `Box` that reads the `notes` table over the
 *   private `connectionUri` (`src/api.ts`)
 *
 *   DEPLOYER_CIDR=$(curl -s https://ifconfig.me)/32 \
 *   BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
 *     bunx alchemy deploy examples/cloud-database-migrations/alchemy.run.ts
 */
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as BetterStack from "../../src/index.ts";
import Api from "./src/api.ts";
import { BoxOnNet, Db, DbAccessRules, WallRules } from "./src/shared.ts";

export default Alchemy.Stack(
  "BetterStackDatabaseMigrations",
  { providers: BetterStack.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    yield* DbAccessRules;
    yield* WallRules;
    yield* BoxOnNet;
    const db = yield* Db;
    const api = yield* Api;
    return {
      notesUrl: Output.interpolate`${api.url}/`,
      migrations: db.migrationsHashes,
      databaseHost: db.host,
    };
  }),
);
