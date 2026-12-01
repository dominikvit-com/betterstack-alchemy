import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as CredsRedacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, mock, mode, name, providers, sdk } from "../support/index.ts";
import { isolated as credsAccount } from "../support/index.ts";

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

/** The user as the instance lists it (there is no get), `undefined` when gone. */
const getUser = (postgresId: string, id: string) =>
  sdk(Cloud.listPostgresUser({ postgresId })).pipe(
    Effect.map((list) => (list.data ?? []).find((user) => String(user.id) === id)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** A Postgres instance with a database and a user, as one stack. */
const stackOf = (
  suffix: string,
  user: { username: string; privileges?: Record<string, string> },
  parent = "Pg",
) =>
  Effect.gen(function* () {
    const pg = yield* BetterStack.Cloud.Postgres(parent, {
      ...team,
      name: name(`pguser-${suffix}-${parent.toLowerCase()}`),
      type: "PG1",
      database: "app",
    });
    const pgUser = yield* BetterStack.Cloud.PostgresUser("User", { postgresId: pg.id, ...user });
    return {
      pg,
      user: pgUser,
      // What an application gets: the instance's endpoint and this user's name.
      env: { PGHOST: pg.host, PGPORT: pg.port, PGUSER: pgUser.username, PGDATABASE: "app" },
    };
  });

run(
  "create, no-op, update privileges in place, replace via username, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { pg, user, env } = yield* stack.deploy(
        stackOf("main", { username: "reader", privileges: { app: "read" } }),
      );
      expect(user.id).toEqual(expect.any(String));
      expect(user.username).toEqual("reader");
      expect(user.postgresId).toEqual(pg.id);
      expect(user.privileges).toEqual({ app: "read" });
      expect(env).toEqual({
        PGHOST: pg.host,
        PGPORT: pg.port,
        PGUSER: "reader",
        PGDATABASE: "app",
      });
      expect((yield* getUser(pg.id, user.id))?.username).toEqual("reader");

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(stackOf("main", { username: "reader", privileges: { app: "read" } }));
      expect(writes()).toEqual(before);

      // Update in place: the whole map is replaced
      const updated = yield* stack.deploy(
        stackOf("main", { username: "reader", privileges: { app: "read_write" } }),
      );
      expect(updated.user.id).toEqual(user.id);
      expect((yield* getUser(pg.id, user.id))?.privileges).toEqual({ app: "read_write" });

      // Removing `privileges` keeps the current access (catalog keptOnRemovalFields)
      const kept = writes();
      yield* stack.deploy(stackOf("main", { username: "reader" }));
      expect(writes()).toEqual(kept);
      expect((yield* getUser(pg.id, user.id))?.privileges).toEqual({ app: "read_write" });

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.PostgresUser);
      expect((yield* provider.list()).map((item) => item.id)).toContain(user.id);
      expect((yield* provider.lookup!({ postgresId: pg.id, id: user.id }))?.username).toEqual(
        "reader",
      );

      // Replace via the create-only username
      const replaced = yield* stack.deploy(
        stackOf("main", { username: "writer", privileges: { app: "all" } }),
      );
      expect(replaced.user.id).not.toEqual(user.id);
      expect(yield* getUser(pg.id, user.id)).toBeUndefined();
      expect((yield* getUser(pg.id, replaced.user.id))?.privileges).toEqual({ app: "all" });

      // Delete
      yield* stack.destroy();
      expect(yield* getUser(pg.id, replaced.user.id)).toBeUndefined();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "moving the user to another instance replaces it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const first = yield* stack.deploy(stackOf("move", { username: "mover" }, "Pg"));
      const second = yield* stack.deploy(stackOf("move", { username: "mover" }, "Other"));
      expect(second.user.id).not.toEqual(first.user.id);
      expect(second.user.postgresId).toEqual(second.pg.id);
      expect((yield* getUser(second.pg.id, second.user.id))?.username).toEqual("mover");
      yield* stack.destroy();
    }),
  options,
);

run(
  "a user deleted out of band is created again on the next change",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { pg, user } = yield* stack.deploy(
        stackOf("oob", { username: "batch", privileges: { app: "read" } }),
      );
      yield* sdk(Cloud.deletePostgresUser({ postgresId: pg.id, id: user.id }));
      const again = yield* stack.deploy(
        stackOf("oob", { username: "batch", privileges: { app: "read_write" } }),
      );
      expect(again.user.id).not.toEqual(user.id);
      expect((yield* getUser(pg.id, again.user.id))?.privileges).toEqual({ app: "read_write" });
      yield* stack.destroy();
    }),
  options,
);

run(
  "deleting the instance removes its users",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { pg, user } = yield* stack.deploy(stackOf("parent", { username: "gone" }));
      yield* sdk(Cloud.deletePostgres({ id: pg.id }));
      const provider = yield* Provider.findProvider(BetterStack.Cloud.PostgresUser);
      expect(yield* provider.lookup!({ postgresId: pg.id, id: user.id })).toBeUndefined();
      expect((yield* provider.list()).map((item) => item.id)).not.toContain(user.id);
      yield* stack.destroy();
    }),
  options,
);

run(
  "a rejected create fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The spec carries no username pattern, so offline the mock is told to refuse it.
      if (mode === "offline")
        mock.failNext({ operationId: "create_postgres_user" }, { status: 422 });
      const error = yield* Effect.flip(stack.deploy(stackOf("bad", { username: "pg_reserved" })));
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

// ---------------------------------------------------------------------------
// Credentials: the connection attributes from the credentials endpoint
// ---------------------------------------------------------------------------

/** A secret as the SDK answers it (`Redacted` or a string), in clear, for comparison only. */
const credsReveal = (value: unknown): unknown =>
  CredsRedacted.isRedacted(value) ? CredsRedacted.value(value) : value;

/** A stack holding the resource under test, logical id `Creds` (with its parent, if any). */
const credsStack = (suffix: string, extra: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const pg = yield* BetterStack.Cloud.Postgres("CredsPg", {
      ...team,
      name: name(`pguser-creds-${suffix}`),
      type: "PG1",
    });
    return yield* BetterStack.Cloud.PostgresUser("Creds", {
      postgresId: pg.id,
      username: "creds_user",
      ...extra,
    });
  });

/** The live credentials of `target`, through the SDK. */
const credsOf = (target: any) =>
  sdk(Cloud.credentialsPostgresUser({ postgresId: target.postgresId, id: target.id }));

/** The secret attributes and the credentials member each one carries. */
const credsSecrets = (attrs: any, live: any): ReadonlyArray<[string, unknown, unknown]> => [
  ["password", attrs.password, live.password],
  ["connectionUri", attrs.connectionUri, live.uri],
  ["pooledConnectionUri", attrs.pooledConnectionUri, live.pooledUri],
];

/** The plain attributes and the credentials member each one carries. */
const credsPlain = (attrs: any, live: any): ReadonlyArray<[string, unknown, unknown]> => [
  ["user", attrs.user, live.user],
  ["database", attrs.database, live.database],
  ["caCertificate", attrs.caCertificate, live.caCertificate],
];

/** Write requests against the object since `mark` (offline only). */
const credsCalls = (account: { mock: typeof mock }, path: string, mark: number) =>
  account.mock
    .requests({ since: mark, writes: true })
    .filter((r) => r.path === path || r.path.startsWith(`${path}/`))
    .map((r) => r.operationId);

run(
  "credentials: attributes match the API after create, secrets Redacted and never serialized",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(credsStack("attrs"));
      const live = yield* credsOf(created);
      const json = JSON.stringify(created);
      for (const [key, attr, value] of credsSecrets(created, live)) {
        // Present, Redacted, the API's value, and nowhere in the serialized attributes.
        expect([key, CredsRedacted.isRedacted(attr)]).toEqual([key, true]);
        expect([key, credsReveal(attr)]).toEqual([key, credsReveal(value)]);
        expect(String(credsReveal(value)).length).toBeGreaterThan(0);
        expect(json).not.toContain(String(credsReveal(value)));
        expect(String(attr)).not.toContain(String(credsReveal(value)));
      }
      for (const [key, attr, value] of credsPlain(created, live)) {
        expect([key, attr]).toEqual([key, value]);
      }
      // A redeploy with the same props makes no write and plans nothing.
      const mark = mode === "offline" ? mock.mark() : 0;
      const again = yield* stack.deploy(credsStack("attrs"));
      if (mode === "offline") {
        expect(mock.requests({ since: mark, writes: true })).toEqual([]);
      }
      // The secrets survive the state round trip still Redacted.
      for (const [key, attr] of credsSecrets(again, live)) {
        expect([key, CredsRedacted.isRedacted(attr)]).toEqual([key, true]);
      }
      const plan = yield* stack.plan(credsStack("attrs"));
      expect((plan.resources as Record<string, { action?: string }>).Creds?.action).toEqual("noop");
      yield* stack.destroy();
    }),
  options,
);

run(
  "credentials: a rotation made elsewhere is read on the next deploy, without a replace",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const created = yield* stack.deploy(credsStack("elsewhere"));
      const before = credsReveal(credsSecrets(created, {})[0]![1]);
      // Rotated in the console / CLI: the props didn't change.
      yield* sdk(
        Cloud.resetPasswordPostgresUser({ postgresId: created.postgresId, id: created.id }),
      );
      const plan = yield* stack.plan(credsStack("elsewhere"));
      expect((plan.resources as Record<string, { action?: string }>).Creds?.action).toEqual(
        "update",
      );
      const mark = mode === "offline" ? mock.mark() : 0;
      const after = yield* stack.deploy(credsStack("elsewhere"));
      expect(after.id).toEqual(created.id);
      const live = yield* credsOf(after);
      const [, attr, value] = credsSecrets(after, live)[0]!;
      expect(credsReveal(attr)).toEqual(credsReveal(value));
      expect(credsReveal(attr)).not.toEqual(before);
      if (mode === "offline") {
        // Only reads: nothing created, deleted or rotated by the deploy.
        expect(mock.requests({ since: mark, writes: true })).toEqual([]);
      }
      expect(
        (
          (yield* stack.plan(credsStack("elsewhere"))).resources as Record<
            string,
            { action?: string }
          >
        ).Creds?.action,
      ).toEqual("noop");
      yield* stack.destroy();
    }),
  options,
);

run(
  "credentials: rotateCredentials rotates once per new value, never on create",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const mark = mode === "offline" ? mock.mark() : 0;
      const created = yield* stack.deploy(credsStack("keeper", { rotateCredentials: "v1" }));
      const path = `/v1/postgres/${created.postgresId}/users/${created.id}`;
      const rotations = () =>
        mode === "offline"
          ? credsCalls({ mock }, path, mark).filter((op) => op === "reset_password_postgres_user")
              .length
          : undefined;
      if (mode === "offline") expect(rotations()).toEqual(0);
      const first = credsReveal(credsSecrets(created, {})[0]![1]);
      const rotated = yield* stack.deploy(credsStack("keeper", { rotateCredentials: "v2" }));
      if (mode === "offline") expect(rotations()).toEqual(1);
      expect(rotated.id).toEqual(created.id);
      const live = yield* credsOf(rotated);
      const [, attr, value] = credsSecrets(rotated, live)[0]!;
      expect(credsReveal(attr)).toEqual(credsReveal(value));
      expect(credsReveal(attr)).not.toEqual(first);
      // Same value again, then the prop left out: no further rotation.
      yield* stack.deploy(credsStack("keeper", { rotateCredentials: "v2" }));
      yield* stack.deploy(credsStack("keeper"));
      if (mode === "offline") expect(rotations()).toEqual(1);
      yield* stack.destroy();
    }),
  options,
);

const credsBusy = credsAccount("creds-busy");
const credsBusyTest = Test.make({
  providers: credsBusy.providers().pipe(Layer.provide(waits)),
}).test;

credsBusyTest.provider.skipIf(mode !== "offline")(
  "credentials: a typed not-ready 409 is retried; a destroyed one is not; a read keeps the previous ones",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Not ready twice (`postgres_busy`), then served: the deploy succeeds.
      credsBusy.mock.failNext(
        { operationId: "credentials_postgres_user" },
        {
          status: 409,
          body: { error: { code: "postgres_busy", message: "Not ready." } },
          times: 2,
        },
      );
      const created = yield* stack.deploy(credsStack("busy"));
      const path = `/v1/postgres/${created.postgresId}/users/${created.id}`;
      const fetches = () =>
        credsBusy.mock
          .requests({ operationId: "credentials_postgres_user" })
          .filter((r) => r.path.startsWith(path)).length;
      expect(fetches()).toEqual(3);
      expect(CredsRedacted.isRedacted(credsSecrets(created, {})[0]![1])).toEqual(true);

      // A read while the credentials are refused (an object being destroyed) keeps the previous ones.
      credsBusy.mock.failNext(
        { operationId: "credentials_postgres_user" },
        { status: 409, body: { error: { code: "postgres_destroyed", message: "Destroyed." } } },
      );
      const provider = yield* Provider.findProvider(BetterStack.Cloud.PostgresUser);
      const read = (yield* provider.read!({
        id: "Creds",
        instanceId: "creds",
        olds: {},
        output: created,
      } as any)) as any;
      expect(read?.id).toEqual(created.id);
      expect(credsReveal(credsSecrets(read, {})[0]![1])).toEqual(
        credsReveal(credsSecrets(created, {})[0]![1]),
      );

      // A deploy that needs them fails on `postgres_destroyed` at once (not retried).
      const before = fetches();
      credsBusy.mock.failNext(
        { operationId: "credentials_postgres_user" },
        { status: 409, body: { error: { code: "postgres_destroyed", message: "Destroyed." } } },
      );
      const error = yield* Effect.flip(stack.deploy(credsStack("busy", { privileges: {} })));
      expect(error._tag).toEqual("Conflict");
      expect(fetches()).toEqual(before + 1);
      // Its message carries no secret.
      expect(String((error as { message?: string }).message)).not.toContain(
        String(credsReveal(credsSecrets(created, {})[0]![1])),
      );

      // Destroy needs no credentials: it succeeds while they are refused.
      credsBusy.mock.failNext(
        { operationId: "credentials_postgres_user" },
        {
          status: 409,
          body: { error: { code: "postgres_destroyed", message: "Destroyed." } },
          times: 5,
        },
      );
      yield* stack.destroy();
    }),
  options,
);
