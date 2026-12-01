import * as crypto from "node:crypto";
import { expect, it } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import { publicEndpointTransport } from "../../src/internal/migrations.ts";
import { isolated, mode, name } from "../support/index.ts";
import {
  fakeDatabase,
  fakeTransport,
  migrationsDir,
  writeMigrations,
} from "./migrations-support.ts";

// Offline only: migrations reach the database over the network, and a managed
// MySQL bills; the transport is a recording fake or an in-process engine.
const offline = mode === "offline";
const options = { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 };
const waits = Layer.succeed(WaitBudgets, {
  "*": { timeout: "2 seconds", interval: "10 millis" },
});
const team = { teamId: "t1" };

/** A test runner on its own mock account whose migrations go through `transport`. */
const suite = (tag: string, transport?: Layer.Layer<never> | Layer.Layer<any>) => {
  const account = isolated(tag);
  const layers = transport === undefined ? waits : Layer.mergeAll(waits, transport);
  return {
    account,
    test: Test.make({
      providers: account.providers().pipe(Layer.provide(layers)),
    }).test.provider.skipIf(!offline),
  };
};

const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

const USERS = "CREATE TABLE users (id serial PRIMARY KEY, email text NOT NULL);";
const POSTS = "CREATE TABLE posts (id serial PRIMARY KEY, user_id integer REFERENCES users(id));";
const TAGS = "CREATE TABLE tags (id serial PRIMARY KEY, label text);";

const db = (tag: string, dir: string, extra: Record<string, unknown> = {}) =>
  BetterStack.Cloud.MySQL("Db", {
    ...team,
    name: name(`mysql-migrations-${tag}`),
    type: "MY1",
    migrations: dir,
    ...extra,
  });

const action = (plan: { resources: unknown }) =>
  (plan.resources as Record<string, { action?: string }>).Db?.action;

const applied = (fake: ReturnType<typeof fakeDatabase>): ReadonlyArray<ReadonlyArray<string>> =>
  fake.committed.filter((batch) => !batch[0]!.startsWith("CREATE TABLE IF NOT EXISTS"));

const lifecycleDb = fakeDatabase("mysql");
const lifecycle = suite("lifecycle", fakeTransport(lifecycleDb));

lifecycle.test(
  "applies the files in name order, each with its bookkeeping row in one transaction; unchanged is a no-op; a new file updates in place",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const dir = migrationsDir("mysql-lifecycle", {
        "0001_users.sql": USERS,
        "0002_posts.sql": POSTS,
      });

      // Create: the instance, its credentials, then the migrations.
      const created = yield* stack.deploy(db("lifecycle", dir));
      expect(created.migrationsDir).toEqual(dir);
      expect(created.migrationsTable).toEqual("__alchemy_migrations");
      expect(created.migrationsHashes).toEqual({
        "0001_users.sql": sha256(USERS),
        "0002_posts.sql": sha256(POSTS),
      });
      // The bookkeeping table first, then one transaction per file: its SQL, then its row.
      expect(lifecycleDb.committed[0]![0]).toMatch(
        /^CREATE TABLE IF NOT EXISTS `__alchemy_migrations`/,
      );
      expect(applied(lifecycleDb).map((batch) => batch.length)).toEqual([2, 2]);
      expect(applied(lifecycleDb).map((batch) => batch[0])).toEqual([USERS, POSTS]);
      expect(applied(lifecycleDb).map((batch) => batch[1])).toEqual([
        expect.stringMatching(/^INSERT INTO `__alchemy_migrations` .*'0001_users\.sql'\);$/),
        expect.stringMatching(/^INSERT INTO `__alchemy_migrations` .*'0002_posts\.sql'\);$/),
      ]);
      expect(lifecycleDb.rows.map((row) => row.name)).toEqual(["0001_users.sql", "0002_posts.sql"]);
      // The transport got the instance's own public URI and CA (credentials attributes).
      expect(lifecycleDb.targets.at(-1)).toEqual({
        dialect: "mysql",
        resourceType: "BetterStack.Cloud.MySQL",
        publicConnectionUri: created.publicConnectionUri,
        caCertificate: created.caCertificate,
      });

      // Unchanged directory: the plan is a no-op and no connection is opened.
      const connections = lifecycleDb.targets.length;
      expect(action(yield* stack.plan(db("lifecycle", dir)))).toEqual("noop");
      yield* stack.deploy(db("lifecycle", dir));
      expect(lifecycleDb.targets.length).toEqual(connections);

      // A new file: an in-place update (same instance) that runs only that file.
      writeMigrations(dir, { "0003_tags.sql": TAGS });
      expect(action(yield* stack.plan(db("lifecycle", dir)))).toEqual("update");
      const before = applied(lifecycleDb).length;
      const updated = yield* stack.deploy(db("lifecycle", dir));
      expect(updated.id).toEqual(created.id);
      expect(
        applied(lifecycleDb)
          .slice(before)
          .map((batch) => batch[0]),
      ).toEqual([TAGS]);
      expect(Object.keys(updated.migrationsHashes)).toEqual([
        "0001_users.sql",
        "0002_posts.sql",
        "0003_tags.sql",
      ]);
      yield* stack.destroy();
    }),
  options,
);

const rewrittenDb = fakeDatabase("mysql");
const rewritten = suite("rewritten", fakeTransport(rewrittenDb));

rewritten.test(
  "an applied file edited afterwards fails the deploy with RewrittenMigrationHistoryError and runs nothing",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const dir = migrationsDir("mysql-rewritten", { "0001_users.sql": USERS });
      const created = yield* stack.deploy(db("rewritten", dir));
      const batches = rewrittenDb.committed.length;

      writeMigrations(dir, { "0001_users.sql": `${USERS}\n-- edited` });
      // The diff sees the changed hash: an update (never a replace)…
      expect(action(yield* stack.plan(db("rewritten", dir)))).toEqual("update");
      // …whose apply refuses to rewrite history.
      const error = yield* Effect.flip(stack.deploy(db("rewritten", dir)));
      expect(error._tag).toEqual("RewrittenMigrationHistoryError");
      expect((error as { changed?: ReadonlyArray<string> }).changed).toEqual(["0001_users.sql"]);
      expect(rewrittenDb.committed.length).toEqual(batches);

      // Restoring the file converges again, on the same instance.
      writeMigrations(dir, { "0001_users.sql": USERS });
      const again = yield* stack.deploy(db("rewritten", dir));
      expect(again.id).toEqual(created.id);
      yield* stack.destroy();
    }),
  options,
);

const failingDb = fakeDatabase("mysql");
const failing = suite("failing", fakeTransport(failingDb));

failing.test(
  "a migration that fails rolls back alone, keeps the earlier ones, and runs again once fixed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const dir = migrationsDir("mysql-failing", { "0001_users.sql": USERS });
      const created = yield* stack.deploy(db("failing", dir));

      writeMigrations(dir, {
        "0002_posts.sql": POSTS,
        "0003_broken.sql": "CREATE TABLE broken (BROKEN);",
      });
      failingDb.failOn = /BROKEN/;
      const error = yield* Effect.flip(stack.deploy(db("failing", dir)));
      expect(error._tag).toEqual("MigrationError");
      // 0002 committed; 0003 (its SQL and its row) rolled back as one unit.
      expect(failingDb.rows.map((row) => row.name)).toEqual(["0001_users.sql", "0002_posts.sql"]);
      expect(failingDb.rolledBack.map((batch) => batch[0])).toEqual([
        "CREATE TABLE broken (BROKEN);",
      ]);

      // Fixed (0003 never applied, so editing it is not rewriting history): applies, once.
      failingDb.failOn = undefined;
      writeMigrations(dir, { "0003_broken.sql": TAGS });
      const fixed = yield* stack.deploy(db("failing", dir));
      expect(fixed.id).toEqual(created.id);
      expect(failingDb.rows.map((row) => row.name)).toEqual([
        "0001_users.sql",
        "0002_posts.sql",
        "0003_broken.sql",
      ]);
      expect(Object.keys(fixed.migrationsHashes)).toHaveLength(3);
      yield* stack.destroy();
    }),
  options,
);

const createFailsDb = fakeDatabase("mysql");
const createFails = suite("create-fails", fakeTransport(createFailsDb));

createFails.test(
  "migrations failing on the first deploy leave one instance, which the next deploy finishes",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const dir = migrationsDir("mysql-create-fails", {
        "0001_broken.sql": "CREATE TABLE broken (BROKEN);",
      });
      createFailsDb.failOn = /BROKEN/;
      const error = yield* Effect.flip(stack.deploy(db("create-fails", dir)));
      expect(error._tag).toEqual("MigrationError");
      createFailsDb.failOn = undefined;
      const fixed = yield* stack.deploy(db("create-fails", dir));
      expect(fixed.migrationsHashes).toEqual({
        "0001_broken.sql": sha256("CREATE TABLE broken (BROKEN);"),
      });
      const live = createFails.account.mock
        .all("cloud", "mysql")
        .filter((record) => !record.deleted);
      expect(live.map((record) => record.id)).toEqual([fixed.id]);
      yield* stack.destroy();
    }),
  options,
);

const noPublic = suite("no-public");

noPublic.test(
  "without a public endpoint the deploy fails with MigrationsUnreachable naming publicAccess and a firewall rule",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const dir = migrationsDir("mysql-no-public", { "0001_users.sql": USERS });
      const error = yield* Effect.flip(stack.deploy(db("no-public", dir)));
      expect(error._tag).toEqual("MigrationsUnreachable");
      expect((error as { reason?: string }).reason).toEqual("no-public-endpoint");
      expect(error.message).toContain("`publicAccess: true`");
      expect(error.message).toContain("`Cloud.Firewall`");
      expect(error.message).toContain("TCP 3306");
      yield* stack.destroy();
    }),
  options,
);

it.live(
  "the public-endpoint transport: a refused connection is MigrationsUnreachable, with no secret in it",
  () =>
    Effect.gen(function* () {
      const password = "s3cret-Pa55word";
      const error = yield* Effect.flip(
        publicEndpointTransport({ retries: 0 }).withExecutor(
          {
            dialect: "mysql",
            resourceType: "BetterStack.Cloud.MySQL",
            publicConnectionUri: Redacted.make(
              `mysql://admin:${password}@127.0.0.1:1/defaultdb?ssl-mode=REQUIRED`,
            ),
            caCertificate: undefined,
          },
          () => Effect.void,
        ),
      );
      expect(error._tag).toEqual("MigrationsUnreachable");
      expect(error.reason).toEqual("connection-failed");
      expect(error.endpoint).toEqual("127.0.0.1:1");
      expect(error.message).not.toContain(password);
      expect(JSON.stringify(error)).not.toContain(password);
    }),
  { tags: ["unit", "provider:betterstack:cloud"], timeout: 30_000 },
);

it.live(
  "the public-endpoint transport retries a timed-out connect (for a while), never a refused login",
  () =>
    Effect.gen(function* () {
      // A driver stub that reports what the transport would retry.
      let retried: Record<string, boolean> = {};
      const importModule = (specifier: string) =>
        Promise.resolve(
          specifier === "@alchemy.run/sql/Migrations"
            ? {
                withMySqlExecutor: (
                  _config: unknown,
                  _apply: unknown,
                  connect: { retryConnect: { while: (cause: unknown) => boolean } },
                ) =>
                  Effect.sync(() => {
                    const retries = (code: string) => connect.retryConnect.while({ code });
                    retried = {
                      // Live: a new instance's endpoint dropped packets after `running`.
                      ETIMEDOUT: retries("ETIMEDOUT"),
                      ECONNREFUSED: retries("ECONNREFUSED"),
                      ENOTFOUND: retries("ENOTFOUND"),
                      ER_ACCESS_DENIED_ERROR: retries("ER_ACCESS_DENIED_ERROR"),
                    };
                  }),
              }
            : {},
        );
      yield* publicEndpointTransport({ importModule }).withExecutor(
        {
          dialect: "mysql",
          resourceType: "BetterStack.Cloud.MySQL",
          publicConnectionUri: Redacted.make("mysql://admin:pw@127.0.0.1:3306/defaultdb"),
          caCertificate: undefined,
        },
        () => Effect.void,
      );
      expect(retried).toEqual({
        ETIMEDOUT: true,
        ECONNREFUSED: true,
        ENOTFOUND: true,
        ER_ACCESS_DENIED_ERROR: false,
      });
    }),
  { tags: ["unit", "provider:betterstack:cloud"], timeout: 30_000 },
);

// No in-process MySQL engine exists: MySQL is covered by the recording fake only.

// The JSDoc "Migrations" example, deployed against the fake transport.
const exampleDb = fakeDatabase("mysql");
const example = suite("example", fakeTransport(exampleDb));

example.test(
  "the documented migrations example deploys",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const dir = migrationsDir("mysql-example", { "0001_users.sql": USERS });
      const out = yield* stack.deploy(
        Effect.gen(function* () {
          const network = yield* BetterStack.Cloud.Network("private", {
            ...team,
            ipPrefix: "10.0.0.0",
            ipPrefixLength: 24,
          });
          const firewall = yield* BetterStack.Cloud.Firewall("db-access", { ...team });
          yield* BetterStack.Cloud.FirewallRule("deployer", {
            firewallId: firewall.id,
            direction: "inbound",
            protocol: "tcp",
            portFrom: 3306,
            ipAddresses: ["203.0.113.7/32"], // the deploying machine
          });
          const db = yield* BetterStack.Cloud.MySQL("db", {
            ...team,
            type: "MY1",
            publicAccess: true,
            firewallIds: [firewall.id],
            networkIds: [network.id],
            migrations: dir,
          });
          // A Cloud.Service on the same network: env: { DATABASE_URL: db.connectionUri }
          return { db, env: { DATABASE_URL: db.connectionUri } };
        }),
      );
      expect(out.db.migrationsHashes).toEqual({ "0001_users.sql": sha256(USERS) });
      expect(Redacted.isRedacted(out.env.DATABASE_URL)).toEqual(true);
      yield* stack.destroy();
    }),
  options,
);
