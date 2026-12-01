import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";

const waits =
  mode === "offline"
    ? Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } })
    : Layer.empty;
const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 3_600_000 : 60_000,
};
// The parent instance bills: live only behind BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(!enabled.cloudBillable);

const team = mode === "offline" ? { teamId: "t1" } : {};

/** The instance's database names (there is no get for one database); `undefined` once the instance is gone. */
const databasesOf = (postgresId: string) =>
  sdk(Cloud.listPostgresDatabase({ postgresId })).pipe(
    Effect.map((list) => (list.data ?? []).map((db) => ({ id: String(db.id), name: db.name }))),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** A Postgres instance and one database in it, as one stack. */
const stackOf = (suffix: string, databaseName: string, firstDatabase?: string) =>
  Effect.gen(function* () {
    const pg = yield* BetterStack.Cloud.Postgres("Pg", {
      ...team,
      name: name(`pgdb-${suffix}`),
      type: "PG1",
      ...(firstDatabase === undefined ? {} : { database: firstDatabase }),
    });
    const db = yield* BetterStack.Cloud.PostgresDatabase("Reports", {
      postgresId: pg.id,
      name: databaseName,
    });
    return { pg, db };
  });

run(
  "create, no-op, replace (no update endpoint), list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { pg, db } = yield* stack.deploy(stackOf("main", "reports"));
      expect(db.id).toEqual(expect.any(String));
      expect(db.name).toEqual("reports");
      expect(db.postgresId).toEqual(pg.id);
      expect(yield* databasesOf(pg.id)).toContainEqual({ id: db.id, name: "reports" });

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(stackOf("main", "reports"));
      expect(writes()).toEqual(before);

      // list (per instance) and lookup (through the list)
      const provider = yield* Provider.findProvider(BetterStack.Cloud.PostgresDatabase);
      expect((yield* provider.list()).map((item) => item.id)).toContain(db.id);
      const found = yield* provider.lookup!({ postgresId: pg.id, id: db.id });
      expect(found?.name).toEqual("reports");

      // Every change replaces: a new name is a new database, the old one is dropped
      const renamed = yield* stack.deploy(stackOf("main", "reports_v2"));
      expect(renamed.db.id).not.toEqual(db.id);
      expect(renamed.pg.id).toEqual(pg.id);
      const names = (yield* databasesOf(pg.id))?.map((item) => item.name);
      expect(names).toContain("reports_v2");
      expect(names).not.toContain("reports");
      if (mode === "offline") {
        expect(mock.requests({ operationId: "update_postgres_database" })).toEqual([]);
      }

      // Delete
      yield* stack.destroy();
      expect(yield* databasesOf(pg.id)).toBeUndefined();
    }),
  options,
);

run(
  "a database deleted out of band: the next change creates its replacement, the stale delete is a no-op",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { pg, db } = yield* stack.deploy(stackOf("oob", "events"));
      yield* sdk(Cloud.deletePostgresDatabase({ postgresId: pg.id, id: db.id }));
      const provider = yield* Provider.findProvider(BetterStack.Cloud.PostgresDatabase);
      expect(yield* provider.lookup!({ postgresId: pg.id, id: db.id })).toBeUndefined();
      const again = yield* stack.deploy(stackOf("oob", "events_v2"));
      expect(again.db.id).not.toEqual(db.id);
      expect((yield* databasesOf(pg.id))?.map((item) => item.name)).toEqual(["events_v2"]);
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "replacing the instance recreates the database in the new one",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(stackOf("follow", "ledger", "app"));
      // `database` is create-only: the instance is replaced, and its id is unknown while
      // the plan diffs the database, so the provider replaces the database itself.
      const second = yield* stack.deploy(stackOf("follow", "ledger", "app2"));
      expect(second.pg.id).not.toEqual(first.pg.id);
      expect(second.db.id).not.toEqual(first.db.id);
      expect(second.db.postgresId).toEqual(second.pg.id);
      expect((yield* databasesOf(second.pg.id))?.map((item) => item.name)).toContain("ledger");
      yield* stack.destroy();
      expect(yield* databasesOf(second.pg.id)).toBeUndefined();
    }),
  options,
);

run(
  "deleting the instance removes its databases",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { pg, db } = yield* stack.deploy(stackOf("parent", "audit"));
      yield* sdk(Cloud.deletePostgres({ id: pg.id }));
      const provider = yield* Provider.findProvider(BetterStack.Cloud.PostgresDatabase);
      // Gone with its parent: read (through the parent's list) finds nothing.
      expect(yield* provider.lookup!({ postgresId: pg.id, id: db.id })).toBeUndefined();
      expect((yield* provider.list()).map((item) => item.id)).not.toContain(db.id);
      // Destroy succeeds although both are already gone.
      yield* stack.destroy();
    }),
  options,
);

run(
  "a rejected create fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The spec carries no name pattern, so offline the mock is told to refuse it.
      if (mode === "offline") {
        mock.failNext({ operationId: "create_postgres_database" }, { status: 422 });
      }
      const error = yield* Effect.flip(stack.deploy(stackOf("bad", "template0")));
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "a parent in another zone: the child needs the parent's zone passed along (it is not derived)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const zone = "us-east-1a";
      const withZone = yield* stack.deploy(
        Effect.gen(function* () {
          const pg = yield* BetterStack.Cloud.Postgres("Pg", {
            ...team,
            name: name("pgdb-zone"),
            type: "PG1",
            availabilityZone: zone,
          });
          const db = yield* BetterStack.Cloud.PostgresDatabase("Zoned", {
            postgresId: pg.id,
            name: "zoned",
            availabilityZone: pg.availabilityZone,
          });
          return { pg, db };
        }),
      );
      expect(withZone.pg.availabilityZone).toEqual(zone);
      expect(withZone.db.availabilityZone).toEqual(zone);
      // Without it the child looks in the credentials' zone, where the parent doesn't exist.
      const error = yield* Effect.flip(
        stack.deploy(
          Effect.gen(function* () {
            const pg = yield* BetterStack.Cloud.Postgres("Pg", {
              ...team,
              name: name("pgdb-zone"),
              type: "PG1",
              availabilityZone: zone,
            });
            yield* BetterStack.Cloud.PostgresDatabase("Zoned", {
              postgresId: pg.id,
              name: "zoned",
              availabilityZone: pg.availabilityZone,
            });
            return yield* BetterStack.Cloud.PostgresDatabase("Unzoned", {
              postgresId: pg.id,
              name: "unzoned",
            });
          }),
        ),
      );
      expect(error._tag).toEqual("NotFound");
      yield* stack.destroy();
    }),
  options,
);
