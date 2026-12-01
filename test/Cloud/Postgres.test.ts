import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as CredsRedacted from "effect/Redacted";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, isolated, mock, mode, name, providers, sdk } from "../support/index.ts";
import { isolated as credsAccount } from "../support/index.ts";

// Offline, the mock settles a wait after one poll: poll it every few
// milliseconds, and give up after two seconds (the WaitTimeout case).
const waits =
  mode === "offline"
    ? Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } })
    : Layer.empty;
const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });
const adopting = Test.make({ providers: providers().pipe(Layer.provide(waits)), adopt: true });
/** An account of its own for the test that turns `setPolls`: tests in a file run concurrently. */
const slow = isolated("slow");
const slowTest = Test.make({ providers: slow.providers().pipe(Layer.provide(waits)) }).test;
const recover = isolated("recover");
const recoverTest = Test.make({ providers: recover.providers().pipe(Layer.provide(waits)) }).test;

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 3_600_000 : 60_000,
};
// Managed databases bill: live only behind BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(!enabled.cloudBillable);
const offline = test.provider.skipIf(mode !== "offline");

const team = mode === "offline" ? { teamId: "t1" } : {};

/** The instance as the API answers it, or `undefined` once it is gone (404 or `destroyed`). */
const getPostgres = (id: string) =>
  sdk(Cloud.getPostgres({ id })).pipe(
    Effect.map((pg) => (pg.status === "destroyed" ? undefined : pg)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;
/** The attach/detach actions sent for instance `id` since `mark` (offline; `[]` live). */
const actions = (id: string, mark: number) =>
  mode === "offline"
    ? mock
        .requests({ since: mark, writes: true })
        .filter((r) => r.path.startsWith(`/v1/postgres/${id}/`))
        .map((r) => [r.method, r.path, r.body])
    : [];
const calls = (operationId: string) =>
  mode === "offline" ? mock.requests({ operationId }).length : 0;

run(
  "create (waited until running), no-op, update, rescale, upgrade, list, lookup, replace and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const pgName = name("postgres");
      const props = {
        ...team,
        name: pgName,
        type: "PG1",
        engineVersion: "17",
        database: "app",
        statementTimeout: 30_000,
      };

      // Create: the API answers `provisioning`; the deploy returns once it is `running`.
      const created = yield* stack.deploy(BetterStack.Cloud.Postgres("Db", props));
      expect(created.id).toEqual(expect.any(String));
      expect(created.name).toEqual(pgName);
      expect(created.status).toEqual("running");
      expect(created.type).toEqual("PG1");
      // The database the URIs connect to, as the credentials endpoint says.
      expect(created.database).toEqual(
        (yield* sdk(Cloud.credentialsPostgres({ id: created.id }))).database,
      );
      expect(created.host).toEqual(expect.any(String));
      expect(created.port).toEqual(expect.any(Number));
      expect(created.pooledPort).toEqual(expect.any(Number));
      if (mode === "offline") {
        const [create] = mock.requests({ operationId: "create_postgres" });
        expect((create!.body as Record<string, unknown>).database).toEqual("app");
        // The wait polled through the in-progress state.
        expect(calls("get_postgres")).toBeGreaterThanOrEqual(2);
      }
      expect((yield* getPostgres(created.id))?.status).toEqual("running");

      // No-op redeploy: no write reaches the API
      const before = writes();
      yield* stack.deploy(BetterStack.Cloud.Postgres("Db", props));
      expect(writes()).toEqual(before);

      // Update in place
      const updated = yield* stack.deploy(
        BetterStack.Cloud.Postgres("Db", { ...props, statementTimeout: 60_000, replicaCount: 1 }),
      );
      expect(updated.id).toEqual(created.id);
      const live = yield* getPostgres(created.id);
      expect(live?.statementTimeout).toEqual(60_000);
      expect(live?.replicaCount).toEqual(1);
      // The deploy waited until the replica runs (live, it appears minutes after the change).
      expect(
        (updated.members ?? []).filter((m) => m.role === "replica" && m.status === "running"),
      ).toHaveLength(1);
      if (mode === "offline") {
        expect(mock.requests({ operationId: "update_postgres" }).map((r) => r.body)).toContainEqual(
          { replica_count: 1 },
        );
      }

      // Rescale and upgrade in place, each waited on until running with the new value
      const rescaled = yield* stack.deploy(
        BetterStack.Cloud.Postgres("Db", {
          ...props,
          statementTimeout: 60_000,
          replicaCount: 1,
          type: "PG2",
          engineVersion: "18",
        }),
      );
      expect(rescaled.id).toEqual(created.id);
      expect(rescaled.type).toEqual("PG2");
      expect(rescaled.engineVersion).toEqual("18");
      expect(rescaled.status).toEqual("running");
      expect((yield* getPostgres(created.id))?.type).toEqual("PG2");
      if (mode === "offline") {
        expect(mock.requests({ operationId: "rescale_postgres" }).map((r) => r.body)).toEqual([
          { type: "PG2" },
        ]);
        expect(mock.requests({ operationId: "upgrade_postgres" }).map((r) => r.body)).toEqual([
          { engine_version: "18" },
        ]);
      }

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.Postgres);
      expect((yield* provider.list()).map((pg) => pg.id)).toContain(created.id);
      const found = yield* provider.lookup!({ id: created.id });
      expect(found?.type).toEqual("PG2");
      expect(found?.host).toEqual(rescaled.host);

      // Replace via the create-only `database`: new id; the explicit name is freed first
      const replaced = yield* stack.deploy(
        BetterStack.Cloud.Postgres("Db", { ...props, database: "app2" }),
      );
      expect(replaced.id).not.toEqual(created.id);
      if (mode === "offline") {
        const [replacing] = mock.requests({ operationId: "create_postgres" }).slice(-1);
        expect((replacing!.body as Record<string, unknown>).database).toEqual("app2");
      }
      expect(yield* getPostgres(created.id)).toBeUndefined();

      // Delete
      yield* stack.destroy();
      expect(yield* getPostgres(replaced.id)).toBeUndefined();
    }),
  options,
);

run(
  "networks and firewalls are attached and detached in place",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const net = (suffix: string, prefix: string) =>
        sdk(
          Cloud.createNetwork({
            ...team,
            name: name(`postgres-net-${suffix}`),
            ipPrefix: prefix,
            ipPrefixLength: 24,
          } as Cloud.CreateNetworkRequest),
        ).pipe(Effect.map((n) => String(n.id)));
      const fw = (suffix: string) =>
        sdk(Cloud.createFirewall({ ...team, name: name(`postgres-fw-${suffix}`) })).pipe(
          Effect.map((f) => String(f.id)),
        );
      const [netA, netB, fwA, fwB] = [
        yield* net("a", "10.81.0.0"),
        yield* net("b", "10.82.0.0"),
        yield* fw("a"),
        yield* fw("b"),
      ];
      const base = { ...team, name: name("postgres-net"), type: "PG1" };

      // On create the ids go in the create body
      const created = yield* stack.deploy(
        BetterStack.Cloud.Postgres("Db", { ...base, networkIds: [netA], firewallIds: [fwA] }),
      );
      expect(created.networkIds).toEqual([netA]);
      expect(created.firewallIds).toEqual([fwA]);

      // Add a network, swap the firewall (detach first: one firewall at most)
      const mark = mode === "offline" ? mock.mark() : 0;
      const changed = yield* stack.deploy(
        BetterStack.Cloud.Postgres("Db", { ...base, networkIds: [netA, netB], firewallIds: [fwB] }),
      );
      expect(changed.id).toEqual(created.id);
      expect([...(changed.networkIds ?? [])].sort()).toEqual([netA, netB].sort());
      if (mode === "offline")
        expect(actions(created.id, mark)).toEqual([
          ["POST", `/v1/postgres/${created.id}/networks`, { network_id: netB }],
          ["DELETE", `/v1/postgres/${created.id}/firewalls/${fwA}`, undefined],
          ["POST", `/v1/postgres/${created.id}/firewalls`, { firewall_id: fwB }],
        ]);
      expect((yield* getPostgres(created.id))?.firewallIds).toEqual([fwB]);

      // Removing the props keeps what is attached (catalog keptOnRemovalFields)
      const keptMark = mode === "offline" ? mock.mark() : 0;
      const kept = yield* stack.deploy(BetterStack.Cloud.Postgres("Db", base));
      expect([...(kept.networkIds ?? [])].sort()).toEqual([netA, netB].sort());
      if (mode === "offline") expect(actions(created.id, keptMark)).toEqual([]);

      // A shorter list detaches the rest; an empty list detaches all
      const emptyMark = mode === "offline" ? mock.mark() : 0;
      yield* stack.deploy(
        BetterStack.Cloud.Postgres("Db", { ...base, networkIds: [netB], firewallIds: [] }),
      );
      if (mode === "offline")
        expect(actions(created.id, emptyMark)).toEqual([
          ["DELETE", `/v1/postgres/${created.id}/networks/${netA}`, undefined],
          ["DELETE", `/v1/postgres/${created.id}/firewalls/${fwB}`, undefined],
        ]);
      {
        const after = yield* getPostgres(created.id);
        expect(after?.networkIds).toEqual([netB]);
        expect(after?.firewallIds ?? []).toEqual([]);
      }

      yield* stack.destroy();
      expect(yield* getPostgres(created.id)).toBeUndefined();
      for (const id of [netA, netB]) yield* sdk(Cloud.deleteNetwork({ id }));
      for (const id of [fwA, fwB]) yield* sdk(Cloud.deleteFirewall({ id }));
    }),
  options,
);

run(
  "an instance deleted out of band (still answering `destroyed`) is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { ...team, name: name("postgres-oob"), type: "PG1" };
      const first = yield* stack.deploy(BetterStack.Cloud.Postgres("Db", props));
      yield* sdk(Cloud.deletePostgres({ id: first.id }));
      if (mode === "offline") {
        // The API keeps answering the deleted instance, as `destroyed`.
        // The delete is asynchronous (202): a few reads, then it answers `destroyed`.
        const settled = yield* sdk(Cloud.getPostgres({ id: first.id })).pipe(
          Effect.repeat({ until: (db) => db.status === "destroyed", times: 5 }),
        );
        expect(settled.status).toEqual("destroyed");
      }
      // A changed prop makes the deploy reconcile (a no-op diff never reads).
      const again = yield* stack.deploy(
        BetterStack.Cloud.Postgres("Db", { ...props, metadata: { round: "2" } }),
      );
      expect(again.id).not.toEqual(first.id);
      expect(again.status).toEqual("running");
      yield* stack.destroy();
      expect(yield* getPostgres(again.id)).toBeUndefined();
    }),
  options,
);

adopting.test.provider.skipIf(!enabled.cloudBillable)(
  "an existing instance with the same name is adopted and converged",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const pgName = name("postgres-adopt");
      const outside = yield* sdk(
        Cloud.createPostgres({ ...team, name: pgName, type: "PG1" } as Cloud.CreatePostgresRequest),
      );
      const id = String(outside.id);
      const mark = mode === "offline" ? mock.mark() : 0;
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.Postgres("Db", { ...team, name: pgName, type: "PG1", workMemMb: 8 }),
      );
      expect(adopted.id).toEqual(id);
      expect((yield* getPostgres(id))?.workMemMb).toEqual(8);
      // Already on PG1: adopting it rescales nothing.
      if (mode === "offline") {
        expect(mock.requests({ operationId: "rescale_postgres", since: mark })).toEqual([]);
      }
      yield* stack.destroy();
      expect(yield* getPostgres(id)).toBeUndefined();
    }),
  options,
);

run(
  "a rejected create fails with the typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The spec carries no list of types, so offline the mock is told to refuse it.
      if (mode === "offline") mock.failNext({ operationId: "create_postgres" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.Postgres("Bad", { ...team, name: name("postgres-bad"), type: "NOPE" }),
        ),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

offline(
  "a create that ends `failed` fails with WaitFailed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The first poll after create answers `failed`.
      mock.failNext(
        { operationId: "get_postgres" },
        {
          status: 200,
          body: { id: "1", status: "failed", status_message: "no capacity in the zone" },
        },
      );
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.Postgres("Failed", {
            ...team,
            name: name("postgres-failed"),
            type: "PG1",
          }),
        ),
      );
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { phase?: string }).phase).toEqual("create");
      yield* stack.destroy();
    }),
  options,
);

slowTest.provider.skipIf(mode !== "offline")(
  "a create still provisioning after the budget fails with WaitTimeout",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      slow.mock.setPolls({ create_postgres: 1_000_000 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.Postgres("Slow", { ...team, name: name("postgres-slow"), type: "PG1" }),
        ),
      );
      expect(error._tag).toEqual("WaitTimeout");
      expect((error as { last?: { status?: string } }).last?.status).toEqual("provisioning");
      yield* stack.destroy();
    }),
  options,
);

recoverTest.provider.skipIf(mode !== "offline")(
  "a create interrupted by WaitTimeout is found by its marker and converged; nothing is duplicated",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      recover.mock.setPolls({ create_postgres: 1_000_000 });
      // A generated name: the retry generates the same one (same instance), so without the
      // marker it would collide with the object the first attempt created.
      const program = BetterStack.Cloud.Postgres("Interrupted", { ...team, type: "PG1" });
      const error = yield* Effect.flip(stack.deploy(program));
      expect(error._tag).toEqual("WaitTimeout");
      const live = () => recover.mock.all("cloud", "postgres").filter((record) => !record.deleted);
      expect(live()).toHaveLength(1);
      const [orphan] = live();
      // The object carries this resource's marker, though no state row has its id.
      expect(String((orphan!.attributes.metadata as Record<string, unknown>).alchemy)).toContain(
        "/Interrupted#",
      );
      // It finishes provisioning; the next deploy takes it over instead of creating another.
      recover.mock.update("cloud", "postgres", orphan!.id, { status: "running" });
      const converged = yield* stack.deploy(program);
      expect(converged.id).toEqual(orphan!.id);
      expect(converged.status).toEqual("running");
      expect(live()).toHaveLength(1);
      // The marker never shows in the attributes.
      expect(converged.metadata ?? {}).toEqual({});
      yield* stack.destroy();
      expect(live()).toHaveLength(0);
    }),
  options,
);

offline(
  "a rescale that settles on the old type fails with WaitFailed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { ...team, name: name("postgres-rescale-fail"), type: "PG1" };
      const created = yield* stack.deploy(BetterStack.Cloud.Postgres("Db", props));
      // Every read answers `running`, still on PG1: the rescale settled without effect.
      // (Only this instance's reads: answers left over match nothing later.)
      mock.failNext(
        { operationId: "get_postgres", path: new RegExp(`^/v1/postgres/${created.id}$`) },
        { status: 200, body: { id: created.id, status: "running", type: "PG1" }, times: 20 },
      );
      const mark = mock.mark();
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Cloud.Postgres("Db", { ...props, type: "PG2" })),
      );
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { phase?: string }).phase).toEqual("type");
      expect(mock.requests({ operationId: "rescale_postgres", since: mark })).toHaveLength(1);
      // Use up the injected answers left over, so destroy (which waits until the
      // instance is gone) reads the real instance.
      yield* sdk(Cloud.getPostgres({ id: created.id })).pipe(
        Effect.repeat({ until: (db) => db.type === "PG2", times: 25 }),
      );
      yield* stack.destroy();
    }),
  options,
);

offline(
  "the documented examples deploy (instance on a network, database, user, snapshot schedule)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const out = yield* stack.deploy(
        Effect.gen(function* () {
          const network = yield* BetterStack.Cloud.Network("private", {
            ...team,
            ipPrefix: "10.0.0.0",
            ipPrefixLength: 24,
          });
          const pg = yield* BetterStack.Cloud.Postgres("db", {
            ...team,
            type: "PG1",
            database: "app",
            networkIds: [network.id],
          });
          const reports = yield* BetterStack.Cloud.PostgresDatabase("reports", {
            postgresId: pg.id,
            name: "reports",
          });
          // Keyed by the database's output, so the user is created after it exists.
          const reporter = yield* BetterStack.Cloud.PostgresUser("reporter", {
            postgresId: pg.id,
            username: "reporter",
            privileges: Output.map(reports.name, (database) => ({ [database]: "read_write" })),
          });
          yield* BetterStack.Cloud.PostgresScheduledSnapshot("daily", {
            postgresId: pg.id,
            frequency: "daily",
          });
          // The Connecting examples: what a Service's `env` would hold.
          const env = {
            DATABASE_URL: pg.pooledConnectionUri,
            PGHOST: pg.host,
            PGPORT: pg.port,
            PGDATABASE: pg.database,
            PGUSER: pg.user,
            PGPASSWORD: pg.password,
            PGSSLMODE: "verify-full",
            REPORTER_URL: reporter.pooledConnectionUri,
            REPORTER_PASSWORD: reporter.password,
          };
          return { network, pg, reporter, env };
        }),
      );
      expect(out.pg.networkIds).toEqual([out.network.id]);
      // A generated name (from the stack, stage and logical id), within the API's limit.
      expect(out.pg.name).toMatch(/^[A-Za-z0-9][A-Za-z0-9-]{0,62}[A-Za-z0-9]$/);
      expect(out.reporter.postgresId).toEqual(out.pg.id);
      expect(out.reporter.privileges).toEqual({ reports: "read_write" });
      // Secrets reach the env as Redacted values (a Service writes them only to its env file).
      for (const value of [
        out.env.DATABASE_URL,
        out.env.PGPASSWORD,
        out.env.REPORTER_URL,
        out.env.REPORTER_PASSWORD,
      ]) {
        expect(CredsRedacted.isRedacted(value)).toEqual(true);
      }
      expect(out.env.PGUSER).toEqual("admin");
      expect(CredsRedacted.value(out.env.REPORTER_PASSWORD!)).not.toEqual(
        CredsRedacted.value(out.env.PGPASSWORD!),
      );
      yield* stack.destroy();
      expect(yield* getPostgres(out.pg.id)).toBeUndefined();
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
  BetterStack.Cloud.Postgres("Creds", {
    ...team,
    name: name(`postgres-creds-${suffix}`),
    type: "PG1",
    ...extra,
  });

/** The live credentials of `target`, through the SDK. */
const credsOf = (target: any) => sdk(Cloud.credentialsPostgres({ id: target.id }));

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
  ["publicConnectionUri", attrs.publicConnectionUri, live.publicUri ?? undefined],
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
      yield* sdk(Cloud.rotateCredentialsPostgres({ id: created.id }));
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
      const path = `/v1/postgres/${created.id}`;
      const rotations = () =>
        mode === "offline"
          ? credsCalls({ mock }, path, mark).filter((op) => op === "rotate_credentials_postgres")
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
        { operationId: "credentials_postgres" },
        {
          status: 409,
          body: { error: { code: "postgres_busy", message: "Not ready." } },
          times: 2,
        },
      );
      const created = yield* stack.deploy(credsStack("busy"));
      const path = `/v1/postgres/${created.id}`;
      const fetches = () =>
        credsBusy.mock
          .requests({ operationId: "credentials_postgres" })
          .filter((r) => r.path.startsWith(path)).length;
      expect(fetches()).toEqual(3);
      expect(CredsRedacted.isRedacted(credsSecrets(created, {})[0]![1])).toEqual(true);

      // A read while the credentials are refused (an object being destroyed) keeps the previous ones.
      credsBusy.mock.failNext(
        { operationId: "credentials_postgres" },
        { status: 409, body: { error: { code: "postgres_destroyed", message: "Destroyed." } } },
      );
      const provider = yield* Provider.findProvider(BetterStack.Cloud.Postgres);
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
        { operationId: "credentials_postgres" },
        { status: 409, body: { error: { code: "postgres_destroyed", message: "Destroyed." } } },
      );
      const error = yield* Effect.flip(
        stack.deploy(credsStack("busy", { metadata: { round: "2" } })),
      );
      expect(error._tag).toEqual("Conflict");
      expect(fetches()).toEqual(before + 1);
      // Its message carries no secret.
      expect(String((error as { message?: string }).message)).not.toContain(
        String(credsReveal(credsSecrets(created, {})[0]![1])),
      );

      // Destroy needs no credentials: it succeeds while they are refused.
      credsBusy.mock.failNext(
        { operationId: "credentials_postgres" },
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
