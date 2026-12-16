/**
 * ONE live `Cloud.Postgres` (`PG1`), one phase per invocation, resumable: the
 * instance and everything hung on it (a `PostgresDatabase`, a `PostgresUser`,
 * a `PostgresScheduledSnapshot`, a `PostgresSnapshot`, `migrations`, a
 * firewall admitting the deploying machine) live on a DURABLE scratch stack
 * that only `rescale` (which ends by destroying) and `destroy` destroy. Fix
 * the code, re-run the same phase on the same instance.
 *
 * ```sh
 * export BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
 *   BETTERSTACK_TEST_CLOUD=1 BETTERSTACK_TEST_CLOUD_SERVER=1 BETTERSTACK_TEST_CLOUD_BILLABLE=1 \
 *   ALCHEMY_TEST_STAGE=sql DEPLOYER_CIDRS="$(curl -4s https://api.ipify.org)/32"
 * for phase in base noop update drift snapshot rescale; do
 *   BETTERSTACK_TEST_PG_PHASE=$phase bun run test:live test/Cloud/live/Postgres.live.test.ts || break
 * done
 * BETTERSTACK_TEST_PG_PHASE=destroy bun run test:live test/Cloud/live/Postgres.live.test.ts  # after a failure
 * ```
 *
 * Every phase after `base` plans first and refuses a plan that creates,
 * replaces or deletes the instance; `base` refuses after this stage's
 * instance was destroyed (a tombstone in `.alchemy/live/`). Skipped unless
 * live, `BETTERSTACK_TEST_CLOUD_BILLABLE=1` and the phase variable is set.
 */
import { currentFile, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Core from "@alchemy.run/test/Core";
import * as Drift from "alchemy/Drift";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import * as State from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import pg from "pg";
import * as BetterStack from "../../../src/index.ts";
import { WaitBudgets } from "../../../src/internal/budget.ts";
import * as Cloud from "../../../src/sdk/services/cloud.ts";
import { enabled, mode, name, providers, sdk } from "../../support/index.ts";
import {
  actionsOf,
  appendLog,
  deployerCidrs,
  factsFileFor,
  GuardRefused,
  guardPlan,
  isAuthFailure,
  migrationsDirFor,
  readJson,
  dialAddress,
  removeFile,
  statusTimeline,
  tombstoneFor,
  writeJson,
} from "./sql.ts";

const PHASES = [
  "base",
  "noop",
  "update",
  "rotate",
  "drift",
  "snapshot",
  "rescale",
  "replica",
  "replica-check",
  "replica-remove",
  "restore",
  "rollback",
  "destroy",
  "status",
];
type Phase = (typeof PHASES)[number];
const requested = process.env.BETTERSTACK_TEST_PG_PHASE;
const phase = PHASES.find((p) => p === requested) as Phase | undefined;
if (requested !== undefined && requested !== "" && phase === undefined) {
  throw new Error(`BETTERSTACK_TEST_PG_PHASE=${requested} is not one of ${PHASES.join(", ")}`);
}
const active = mode === "live" && enabled.cloudBillable && phase !== undefined;

const TYPE = "BetterStack.Cloud.Postgres";
const options: Core.MakeOptions = {
  providers: providers().pipe(
    Layer.provide(
      Layer.succeed(WaitBudgets, {
        // The one allowed PG2 lives at most 15 minutes, its rescale included.
        [`${TYPE}:type`]: { timeout: "11 minutes", interval: "10 seconds" },
      }),
    ),
  ),
};
const scratch = Core.scratchStack(options, "postgres", currentFile());
const { test } = Test.make({ ...options, state: scratch.state });
const factsFile = factsFileFor("postgres", scratch.stage);

interface Facts {
  postgresId: string;
  name: string;
  firewallId: string;
  createdAt: string;
  createSeconds?: number;
  createTimeline?: unknown;
  rotation?: string;
  /** The instance `restore` created from the snapshot (deleted by `restore`, else by `destroy`). */
  restoredId?: string;
  /** The snapshot `restore` took (kept for `rollback`). */
  snapshotId?: string;
}

// ---------------------------------------------------------------------------
// The stack
// ---------------------------------------------------------------------------

const MIGRATIONS = {
  v1: {
    "0001_notes.sql":
      "CREATE TABLE notes (\n  id serial PRIMARY KEY,\n  body text NOT NULL\n);\nINSERT INTO notes (body) VALUES ('v1');\n",
  },
  v2: {
    "0002_tag.sql":
      "ALTER TABLE notes ADD COLUMN tag text;\nINSERT INTO notes (body, tag) VALUES ('v2', 'new');\n",
  },
};

interface Config {
  readonly version: "v1" | "v2";
  readonly type?: "PG1" | "PG2";
  readonly snapshot?: boolean;
  /** `replicaCount` (0 unless a replica phase asks for one). */
  readonly replicas?: number;
  /** A private network: attached (`true`), declared but detached (`false`), absent (`undefined`). */
  readonly network?: boolean;
}

const settings = {
  v1: { statementTimeout: 30_000, metadata: { suite: "l2sql" } },
  v2: {
    statementTimeout: 60_000,
    workMemMb: 8,
    logMinDurationStatement: 1_000,
    idleInTransactionSessionTimeout: 600_000,
    metadata: { suite: "l2sql", step: "v2" },
  },
} as const;

/** The `rotateCredentials` value of v2: `r1`, bumped by the `rotate` phase (kept in the facts). */
const rotation = () => readJson<Facts>(factsFile)?.rotation ?? "r1";

const pgStack = (config: Config) =>
  Effect.gen(function* () {
    const v2 = config.version === "v2";
    const dir = migrationsDirFor("postgres", scratch.stage, {
      ...MIGRATIONS.v1,
      ...(v2 ? MIGRATIONS.v2 : {}),
    });
    const firewall = yield* BetterStack.Cloud.Firewall("Fw", { name: name("pg-fw") });
    const rule = yield* BetterStack.Cloud.FirewallRule("Deployer", {
      firewallId: firewall.id,
      direction: "inbound",
      protocol: "tcp",
      portFrom: 5432,
      portTo: 6432,
      ipAddresses: deployerCidrs(),
    });
    const net =
      config.network === undefined
        ? undefined
        : yield* BetterStack.Cloud.Network("Net", {
            name: name("pg-net"),
            ipPrefix: "10.77.0.0",
            ipPrefixLength: 24,
          });
    const db = yield* BetterStack.Cloud.Postgres("Pg", {
      name: name("pg"),
      type: config.type ?? "PG1",
      database: "app",
      publicAccess: true,
      firewallIds: [firewall.id],
      migrations: dir,
      ...settings[config.version],
      replicaCount: config.replicas ?? 0,
      ...(net === undefined ? {} : { networkIds: config.network ? [net.id] : [] }),
      ...(v2 ? { rotateCredentials: rotation() } : {}),
    });
    const extra = yield* BetterStack.Cloud.PostgresDatabase("Extra", {
      postgresId: db.id,
      name: "extra_db",
    });
    const reader = yield* BetterStack.Cloud.PostgresUser("Reader", {
      postgresId: db.id,
      username: "alchemy_reader",
      // Through the database's output: the user waits for it (the API refuses unknown databases).
      privileges: Output.map(extra.name, (database) => ({
        [database]: v2 ? ("read_write" as const) : ("read" as const),
      })),
    });
    const schedule = yield* BetterStack.Cloud.PostgresScheduledSnapshot("Schedule", {
      postgresId: db.id,
      frequency: v2 ? "weekly" : "daily",
    });
    const snapshot = config.snapshot
      ? yield* BetterStack.Cloud.PostgresSnapshot("Snap", {
          postgresId: db.id,
          name: name("pg-snap"),
          metadata: { suite: "l2sql" },
        })
      : undefined;
    return { firewall, rule, net, db, extra, reader, schedule, snapshot, dir };
  });

// ---------------------------------------------------------------------------
// Real connections
// ---------------------------------------------------------------------------

/** Public hostname -> an IPv4 of it (from the API), dialed while the name doesn't resolve here. */
const ipHints = new Map<string, string>();
const hintIps = (p: Cloud.Postgres | undefined) => {
  const ip = (p?.endpoint?.publicIps ?? []).find((a) => a.ip && !a.ip.includes(":"))?.ip;
  if (p?.endpoint?.publicHostname && ip) ipHints.set(p.endpoint.publicHostname, ip);
};

/** Connect with `pg` over TLS verified against `ca`, run `use`, always close. */
const withPg = <A>(
  uri: Redacted.Redacted<string> | undefined,
  ca: string | undefined,
  use: (client: pg.Client) => Promise<A>,
  database?: string,
  /** Dial this IP instead of the URI's host (TLS still verified against the host's name). */
  dial?: string,
) =>
  Effect.tryPromise({
    try: async () => {
      if (uri === undefined) throw new Error("no connection URI");
      const url = new URL(Redacted.value(uri));
      url.searchParams.delete("sslmode");
      if (database !== undefined) url.pathname = `/${database}`;
      const servername = url.hostname;
      dial ??= ipHints.has(servername)
        ? await dialAddress(servername, { publicIps: [{ ip: ipHints.get(servername) }] })
        : undefined;
      if (dial !== undefined) url.hostname = dial.includes(":") ? `[${dial}]` : dial;
      const client = new pg.Client({
        connectionString: url.toString(),
        ssl: { ca, rejectUnauthorized: true, servername },
        connectionTimeoutMillis: 15_000,
      });
      await client.connect();
      try {
        return await use(client);
      } finally {
        await client.end();
      }
    },
    catch: (cause) => cause,
  });

const rows = (client: pg.Client, sql: string) => client.query(sql).then((r) => r.rows);

const getPostgres = (id: string) =>
  sdk(Cloud.getPostgres({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** The attributes state holds for `fqn` (secrets revived as `Redacted`). */
const stateAttrs = (fqn: string) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    const row = yield* state.get({ stack: scratch.name, stage: scratch.stage, fqn });
    if (row === undefined || State.isActionState(row)) {
      return yield* Effect.fail(new GuardRefused(`state holds no ${fqn}`));
    }
    return (row as { attr: unknown }).attr;
  }).pipe(Effect.provide(scratch.state));

/** Findings go to `.alchemy/live/sql-postgres-<stage>.log` (the runner swallows stdout). */
const log = (label: string, value: unknown) =>
  Effect.sync(() =>
    appendLog(
      factsFile.replace(/\.json$/, ".log"),
      `[${new Date().toISOString()}] ${label}: ${JSON.stringify(value, null, 2)}`,
    ),
  );

/** `status|role:status,…` of an instance: what the replica phases watch. */
const shape = (p: Cloud.Postgres | undefined) =>
  p === undefined
    ? "absent"
    : `${p.status}|${(p.members ?? []).map((m) => `${m.role}:${m.status}`).join(",")}`;

/**
 * Poll `read` every 10 s until `done` (bounded by `minutes`), recording each
 * change of `label(value)` with the seconds since start.
 */
const pollUntil = <A>(
  read: Effect.Effect<A, unknown>,
  done: (a: A) => boolean,
  label: (a: A) => string,
  minutes: number,
) =>
  Effect.gen(function* () {
    const started = Date.now();
    const timeline: Array<string> = [];
    let last: A | undefined;
    while (Date.now() - started < minutes * 60_000) {
      const value = yield* read;
      last = value;
      const l = label(value);
      if (timeline.at(-1)?.endsWith(` ${l}`) !== true) {
        timeline.push(`+${Math.round((Date.now() - started) / 1000)}s ${l}`);
      }
      if (done(value)) return { ok: true, value, timeline };
      yield* Effect.sleep("10 seconds");
    }
    return { ok: false, value: last, timeline };
  });

/** The attributes without their secrets, for the findings log. */
const withoutSecrets = (db: Partial<BetterStack.Cloud.PostgresAttributes>) => ({
  ...db,
  password: db.password ? "<redacted>" : undefined,
  connectionUri: db.connectionUri ? "<redacted>" : undefined,
  pooledConnectionUri: db.pooledConnectionUri ? "<redacted>" : undefined,
  publicConnectionUri: db.publicConnectionUri ? "<redacted>" : undefined,
  publicPooledConnectionUri: db.publicPooledConnectionUri ? "<redacted>" : undefined,
  caCertificate: db.caCertificate ? "<pem>" : undefined,
});

/** The IP to dial for an instance whose public name may not resolve here yet. */
const dialFor = (db: Partial<BetterStack.Cloud.PostgresAttributes>) =>
  Effect.promise(() =>
    db.publicHost === undefined
      ? Promise.resolve(undefined)
      : dialAddress(db.publicHost, db.endpoint),
  );

/** Delete an instance out of band and wait (bounded) until it reads as gone. */
const deleteInstance = (id: string) =>
  Effect.gen(function* () {
    yield* sdk(Cloud.deletePostgres({ id })).pipe(Effect.catchTag("NotFound", () => Effect.void));
    const gone = yield* pollUntil(
      getPostgres(id),
      (p) => p === undefined || p.status === "destroyed",
      (p) => p?.status ?? "absent",
      15,
    );
    // Snapshots outlive it: delete the ones it has (a restore copies no schedule, but check).
    const snaps = [
      ...(yield* sdk(Stream.runCollect(Cloud.listFlatPostgresSnapshot.items({ postgresId: id })))),
    ].filter((s) => s.status !== "deleting");
    for (const snap of snaps) {
      yield* sdk(Cloud.deleteFlatPostgresSnapshot({ id: String(snap.id) })).pipe(
        Effect.catchTag("NotFound", () => Effect.void),
      );
    }
    return { gone: gone.ok, timeline: gone.timeline, snapshotsDeleted: snaps.map((s) => s.id) };
  });

// ---------------------------------------------------------------------------
// Phases
// ---------------------------------------------------------------------------

const deploy = (label: string, config: Config, allowCreate: boolean) =>
  Effect.gen(function* () {
    const plan = yield* scratch.plan(pgStack(config));
    yield* guardPlan(plan as never, TYPE, label, allowCreate);
    yield* log(
      `${label} plan`,
      actionsOf(plan as never).map((a) => `${a.fqn} ${a.action}`),
    );
    return yield* scratch.deploy(pgStack(config));
  });

const requireFacts = () => {
  const facts = readJson<Facts>(factsFile);
  if (facts === undefined) throw new GuardRefused(`no facts in ${factsFile}: run base first`);
  return facts;
};

/** The admin connection's view: settings, migrations, notes, databases. */
const inspectAdmin = (db: BetterStack.Cloud.PostgresAttributes) =>
  withPg(db.publicConnectionUri, db.caCertificate, async (client) => ({
    whoami: (await rows(client, "SELECT current_user AS u, current_database() AS d"))[0],
    version: (await rows(client, "SHOW server_version"))[0],
    statementTimeout: (await rows(client, "SHOW statement_timeout"))[0],
    workMem: (await rows(client, "SHOW work_mem"))[0],
    notes: await rows(client, "SELECT body FROM notes ORDER BY id"),
    migrations: await rows(client, "SELECT name FROM __alchemy_migrations ORDER BY name"),
    databases: (
      await rows(client, "SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY 1")
    ).map((r) => r.datname),
  }));

/** The reader in `extra_db`: can it read, can it write? */
const inspectReader = (
  reader: BetterStack.Cloud.PostgresUserAttributes,
  db: BetterStack.Cloud.PostgresAttributes,
) =>
  Effect.gen(function* () {
    // The admin owns a table in extra_db (idempotent).
    yield* withPg(
      db.publicConnectionUri,
      db.caCertificate,
      (client) => client.query("CREATE TABLE IF NOT EXISTS probe (x int)"),
      "extra_db",
    );
    const uri = reader.publicConnectionUri ?? reader.connectionUri;
    return yield* withPg(
      uri,
      reader.caCertificate ?? db.caCertificate,
      async (client) => {
        const me = (await rows(client, "SELECT current_user AS u"))[0];
        const read = await client.query("SELECT count(*)::int AS n FROM probe").then(
          (r) => ({ ok: true, n: r.rows[0].n }),
          (e) => ({ ok: false, error: String(e.code ?? e.message) }),
        );
        const write = await client.query("INSERT INTO probe VALUES (1)").then(
          () => ({ ok: true }),
          (e) => ({ ok: false, error: String(e.code ?? e.message) }),
        );
        return { me, read, write };
      },
      "extra_db",
    );
  });

const runPhase = (current: Phase) =>
  Effect.gen(function* () {
    const known = readJson<Facts>(factsFile);
    if (known !== undefined) hintIps(yield* getPostgres(known.postgresId));
    switch (current) {
      case "base": {
        const tombstone = tombstoneFor(factsFile);
        if (readJson(tombstone) !== undefined && process.env.BETTERSTACK_TEST_PG_RECREATE !== "1") {
          return yield* Effect.fail(
            new GuardRefused(
              `base refused: ${tombstone} records this stage's instance as destroyed; another create is billed (set BETTERSTACK_TEST_PG_RECREATE=1 after counting it)`,
            ),
          );
        }
        const pgName = name("pg");
        const poll = Effect.map(
          sdk(Stream.runCollect(Cloud.listPostgres.items({ name: pgName }))),
          (items) => [...items].map((i) => i.status).join(",") || undefined,
        );
        const { result, timeline, seconds } = yield* statusTimeline(
          poll,
          deploy("base", { version: "v1" }, true),
        );
        yield* log("create timeline", { seconds, timeline });
        const { db, extra, reader, schedule, firewall } = result;
        const facts: Facts = {
          postgresId: db.id,
          name: db.name ?? pgName,
          firewallId: String(firewall.id),
          createdAt: new Date().toISOString(),
          createSeconds: seconds,
          createTimeline: timeline,
        };
        writeJson(factsFile, facts);

        // Attributes
        expect(db.status).toEqual("running");
        expect(db.type).toEqual("PG1");
        expect(db.publicAccess).toEqual(true);
        expect(db.firewallIds).toEqual([String(firewall.id)]);
        expect(db.host).toEqual(expect.any(String));
        expect(db.publicHost).toEqual(expect.any(String));
        expect(db.port).toEqual(5432);
        expect(db.pooledPort).toEqual(6432);
        expect(db.database).toEqual("app");
        expect(db.user).toEqual(expect.any(String));
        expect(db.caCertificate).toContain("BEGIN CERTIFICATE");
        expect(Object.keys(db.migrationsHashes)).toEqual(["0001_notes.sql"]);
        yield* log("attributes (no secrets)", {
          ...db,
          password: db.password ? "<redacted>" : undefined,
          connectionUri: db.connectionUri ? "<redacted>" : undefined,
          pooledConnectionUri: db.pooledConnectionUri ? "<redacted>" : undefined,
          publicConnectionUri: db.publicConnectionUri ? "<redacted>" : undefined,
          publicPooledConnectionUri: db.publicPooledConnectionUri ? "<redacted>" : undefined,
          caCertificate: db.caCertificate ? "<pem>" : undefined,
        });
        // SDK out of band
        const live = yield* getPostgres(db.id);
        expect(live?.statementTimeout).toEqual(30_000);
        expect(live?.metadata?.suite).toEqual("l2sql");
        // A real connection: admin, direct and pooled.
        const admin = yield* inspectAdmin(db);
        yield* log("admin connection", admin);
        expect(admin.whoami.d).toEqual("app");
        expect(admin.statementTimeout.statement_timeout).toEqual("30s");
        expect(admin.notes).toEqual([{ body: "v1" }]);
        expect(admin.migrations).toEqual([{ name: "0001_notes.sql" }]);
        expect(admin.databases).toContain("extra_db");
        const pooled = yield* withPg(db.publicPooledConnectionUri, db.caCertificate, (client) =>
          rows(client, "SELECT 1 AS one"),
        );
        expect(pooled).toEqual([{ one: 1 }]);
        // Children through the SDK
        const databases = yield* sdk(Cloud.listPostgresDatabase({ postgresId: db.id }));
        yield* log("databases (SDK)", databases);
        expect(extra.name).toEqual("extra_db");
        const users = yield* sdk(Cloud.listPostgresUser({ postgresId: db.id }));
        yield* log("users (SDK)", users);
        expect(reader.username).toEqual("alchemy_reader");
        const readerView = yield* inspectReader(reader, db);
        yield* log("reader (read)", readerView);
        expect(readerView.me.u).toEqual("alchemy_reader");
        expect(readerView.read.ok).toEqual(true);
        expect(readerView.write.ok).toEqual(false);
        const liveSchedule = yield* sdk(
          Cloud.getPostgresScheduledSnapshot({ postgresId: db.id, id: schedule.id }),
        );
        yield* log("schedule (SDK)", liveSchedule);
        expect(liveSchedule.frequency).toEqual("daily");
        return;
      }
      case "noop": {
        const facts = requireFacts();
        const plan = yield* scratch.plan(pgStack({ version: "v1" }));
        const changing = actionsOf(plan as never).filter((a) => a.action !== "noop");
        expect(changing).toEqual([]);
        const before = yield* getPostgres(facts.postgresId);
        const { db } = yield* scratch.deploy(pgStack({ version: "v1" }));
        const after = yield* getPostgres(facts.postgresId);
        expect(after?.updatedAt).toEqual(before?.updatedAt);
        expect(db.id).toEqual(facts.postgresId);
        return;
      }
      case "update": {
        const facts = requireFacts();
        // The v1 credentials as state holds them (to prove the old password stops working).
        const v1 = (yield* stateAttrs("Pg")) as BetterStack.Cloud.PostgresAttributes;
        const { db, reader, schedule } = yield* deploy("update", { version: "v2" }, false);
        expect(db.id).toEqual(facts.postgresId);
        const live = yield* getPostgres(db.id);
        yield* log("v2 instance (SDK)", live);
        expect(live?.statementTimeout).toEqual(60_000);
        expect(live?.workMemMb).toEqual(8);
        expect(live?.logMinDurationStatement).toEqual(1_000);
        expect(live?.idleInTransactionSessionTimeout).toEqual(600_000);
        expect(live?.metadata?.step).toEqual("v2");
        // Rotation: the new password works, the old one doesn't.
        expect(Redacted.value(db.password!)).not.toEqual(Redacted.value(v1.password!));
        // Observed live: the old password can still open a connection for a few seconds
        // after the rotate call returns; poll (bounded) until it is refused.
        const rotatedAt = Date.now();
        const old = yield* Effect.flip(
          withPg(v1.publicConnectionUri, v1.caCertificate, (c) => rows(c, "SELECT 1")).pipe(
            Effect.repeat({ schedule: Schedule.spaced("2 seconds"), times: 15 }),
          ),
        );
        yield* log("old password", {
          code: (old as { code?: string }).code,
          refusedAfterSeconds: Math.round((Date.now() - rotatedAt) / 1000),
        });
        expect(isAuthFailure(old)).toEqual(true);
        const admin = yield* inspectAdmin(db);
        yield* log("admin connection v2", admin);
        expect(admin.statementTimeout.statement_timeout).toEqual("1min");
        expect(admin.workMem.work_mem).toEqual("8MB");
        // 0002 ran once; 0001 did not run again.
        expect(admin.notes).toEqual([{ body: "v1" }, { body: "v2" }]);
        expect(admin.migrations).toEqual([{ name: "0001_notes.sql" }, { name: "0002_tag.sql" }]);
        expect(Object.keys(db.migrationsHashes).sort()).toEqual(["0001_notes.sql", "0002_tag.sql"]);
        const readerView = yield* inspectReader(reader, db);
        yield* log("reader (read_write)", readerView);
        expect(readerView.write.ok).toEqual(true);
        const users = yield* sdk(Cloud.listPostgresUser({ postgresId: db.id }));
        expect((users.data ?? []).find((u) => u.username === "alchemy_reader")?.privileges).toEqual(
          expect.objectContaining({ extra_db: "read_write" }),
        );
        expect(
          (yield* sdk(Cloud.getPostgresScheduledSnapshot({ postgresId: db.id, id: schedule.id })))
            .frequency,
        ).toEqual("weekly");
        return;
      }
      case "rotate": {
        // A new `rotateCredentials` value rotates the admin password once, in place.
        const facts = requireFacts();
        const before = (yield* stateAttrs("Pg")) as BetterStack.Cloud.PostgresAttributes;
        const next = `r${Number((facts.rotation ?? "r1").slice(1)) + 1}`;
        writeJson(factsFile, { ...facts, rotation: next });
        const { db } = yield* deploy("rotate", { version: "v2" }, false);
        const rotatedAt = Date.now();
        expect(db.id).toEqual(facts.postgresId);
        expect(Redacted.value(db.password!)).not.toEqual(Redacted.value(before.password!));
        const outcomes: Array<string> = [];
        const old = yield* Effect.flip(
          withPg(before.publicConnectionUri, before.caCertificate, (c) => rows(c, "SELECT 1")).pipe(
            Effect.tap(() => Effect.sync(() => outcomes.push("ok"))),
            Effect.repeat({ schedule: Schedule.spaced("2 seconds"), times: 15 }),
          ),
        );
        yield* log("rotate: old password", {
          acceptedBeforeRefusal: outcomes.length,
          refusedAfterSeconds: Math.round((Date.now() - rotatedAt) / 1000),
          code: (old as { code?: string }).code,
        });
        expect(isAuthFailure(old)).toEqual(true);
        const fresh = yield* withPg(db.publicConnectionUri, db.caCertificate, (c) =>
          rows(c, "SELECT current_user AS u"),
        );
        expect(fresh).toEqual([{ u: "admin" }]);
        return;
      }
      case "drift": {
        const facts = requireFacts();
        // An unchanged v2 deploy plans no change (migrations are not re-run).
        const plan = yield* scratch.plan(pgStack({ version: "v2" }));
        expect(actionsOf(plan as never).filter((a) => a.action !== "noop")).toEqual([]);
        // Lookups and list
        const provider = yield* Provider.findProvider(BetterStack.Cloud.Postgres);
        const byId = yield* provider.lookup!({ id: facts.postgresId });
        const byName = yield* provider.lookup!({ name: facts.name });
        expect(byId?.id).toEqual(facts.postgresId);
        expect(byName?.id).toEqual(facts.postgresId);
        expect((yield* provider.list()).map((p) => p.id)).toContain(facts.postgresId);
        // Out-of-band change, invisible to an unchanged deploy, found and repaired by drift.
        yield* sdk(Cloud.updatePostgres({ id: facts.postgresId, statementTimeout: 45_000 }));
        const detected = yield* Drift.detect({ name: scratch.name, stage: scratch.stage }).pipe(
          Effect.provide(scratch.state),
        );
        const summary = Object.fromEntries(
          Object.values(detected.resources).map((r) => [r.logicalId, r.action]),
        );
        yield* log("drift detect", summary);
        expect(summary.Pg).toEqual("drifted");
        const repaired = yield* Drift.repair({ name: scratch.name, stage: scratch.stage }).pipe(
          Effect.provide(scratch.state),
        );
        yield* log(
          "drift repair",
          Object.fromEntries(Object.values(repaired.resources).map((r) => [r.logicalId, r.action])),
        );
        expect((yield* getPostgres(facts.postgresId))?.statementTimeout).toEqual(60_000);
        return;
      }
      case "snapshot": {
        const facts = requireFacts();
        const started = Date.now();
        const { snapshot } = yield* deploy("snapshot", { version: "v2", snapshot: true }, false);
        yield* log("snapshot", { seconds: Math.round((Date.now() - started) / 1000), snapshot });
        expect(snapshot?.status).toEqual("available");
        expect(snapshot?.postgresId).toEqual(facts.postgresId);
        const live = yield* sdk(Cloud.getFlatPostgresSnapshot({ id: snapshot!.id }));
        expect(live.snapshotType).toEqual("manual");
        const listed = yield* sdk(
          Stream.runCollect(Cloud.listFlatPostgresSnapshot.items({ postgresId: facts.postgresId })),
        );
        expect([...listed].map((s) => s.id)).toContain(snapshot!.id);
        // Removed from the stack: deleted.
        yield* deploy("snapshot-removed", { version: "v2" }, false);
        const after = yield* sdk(Cloud.getFlatPostgresSnapshot({ id: snapshot!.id })).pipe(
          Effect.map((s) => s.status),
          Effect.catchTag("NotFound", () => Effect.succeed("not-found")),
        );
        yield* log("snapshot after removal", after);
        expect(["not-found", "deleting"]).toContain(after);
        return;
      }
      case "rescale": {
        const facts = requireFacts();
        const started = Date.now();
        const rescaled = yield* Effect.exit(
          statusTimeline(
            Effect.map(getPostgres(facts.postgresId), (p) => p?.status),
            deploy("rescale", { version: "v2", type: "PG2" }, false),
          ),
        );
        yield* log("rescale", {
          seconds: Math.round((Date.now() - started) / 1000),
          exit: rescaled._tag,
          ...(rescaled._tag === "Success"
            ? {
                timeline: rescaled.value.timeline,
                type: rescaled.value.result.db.type,
                status: rescaled.value.result.db.status,
              }
            : { cause: String(rescaled.cause) }),
        });
        // Whatever happened: the PG2 is destroyed now (budget: at most 15 minutes).
        yield* destroyAll(facts);
        if (rescaled._tag === "Failure") return yield* rescaled;
        expect(rescaled.value.result.db.type).toEqual("PG2");
        expect((yield* getPostgres(facts.postgresId))?.status ?? "gone").not.toEqual("running");
        return;
      }
      case "replica": {
        // One read replica, added in place (`replicaCount` 0 -> 1).
        const facts = requireFacts();
        const started = Date.now();
        const { result, timeline } = yield* statusTimeline(
          Effect.map(getPostgres(facts.postgresId), shape),
          deploy("replica", { version: "v1", replicas: 1 }, false),
        );
        const { db } = result;
        yield* log("replica: deploy returned", {
          seconds: Math.round((Date.now() - started) / 1000),
          timeline,
          replicaCount: db.replicaCount,
          status: db.status,
          members: db.members,
          endpoint: db.endpoint,
        });
        expect(db.id).toEqual(facts.postgresId);
        expect(db.replicaCount).toEqual(1);
        // Until the replica runs (the deploy may return before it does).
        const settled = yield* pollUntil(
          getPostgres(facts.postgresId),
          (p) =>
            p?.status === "running" &&
            (p.members ?? []).length === 2 &&
            (p.members ?? []).every((m) => m.status === "running"),
          shape,
          20,
        );
        yield* log("replica: until running", {
          afterDeploySeconds: Math.round((Date.now() - started) / 1000),
          ok: settled.ok,
          timeline: settled.timeline,
          instance: settled.value,
        });
        expect(settled.ok).toEqual(true);
        return;
      }
      case "replica-check": {
        // The replica as the API reports it, with a private network attached (free) so the
        // members get private addresses; the primary's view of replication over a real
        // connection; and every public address asked whether it is in recovery.
        const facts = requireFacts();
        const { db, net } = yield* deploy(
          "replica-check",
          { version: "v1", replicas: 1, network: true },
          false,
        );
        const live = yield* pollUntil(
          getPostgres(facts.postgresId),
          (p) => (p?.members ?? []).every((m) => (m.privateIps ?? []).length > 0),
          (p) => JSON.stringify((p?.members ?? []).map((m) => [m.role, m.status, m.privateIps])),
          5,
        );
        yield* log("replica-check: instance with the network (SDK)", {
          networkId: net?.id,
          attrsNetworkIds: db.networkIds,
          timeline: live.timeline,
          endpoint: live.value?.endpoint,
          members: live.value?.members,
        });
        const replication = yield* withPg(db.publicConnectionUri, db.caCertificate, (c) =>
          rows(
            c,
            "SELECT application_name, client_addr::text AS addr, state, sync_state, replay_lag::text AS lag FROM pg_stat_replication",
          ),
        );
        yield* log("replica-check: pg_stat_replication on the primary", replication);
        const answers: Array<unknown> = [];
        for (const target of (live.value?.endpoint?.publicIps ?? []).flatMap((p) =>
          p.ip ? [p.ip] : [],
        )) {
          const answer = yield* Effect.result(
            withPg(
              db.publicConnectionUri,
              db.caCertificate,
              async (c) => (await rows(c, "SELECT pg_is_in_recovery() AS r"))[0].r as boolean,
              undefined,
              target,
            ),
          );
          answers.push({
            target,
            ...(answer._tag === "Success"
              ? { inRecovery: answer.success }
              : { error: String((answer.failure as { code?: string }).code ?? answer.failure) }),
          });
        }
        yield* log("replica-check: public addresses (in recovery = a replica)", answers);
        expect(net?.id).toEqual(expect.any(String));
        expect(db.networkIds).toEqual([net!.id]);
        expect(replication.length).toEqual(1);
        expect(replication[0].state).toEqual("streaming");
        const replica = (live.value?.members ?? []).find((m) => m.role === "replica");
        expect(replica?.status).toEqual("running");
        expect((replica?.privateIps ?? []).length).toBeGreaterThan(0);
        return;
      }
      case "replica-remove": {
        const facts = requireFacts();
        const started = Date.now();
        const { db } = yield* deploy(
          "replica-remove",
          { version: "v1", replicas: 0, network: false },
          false,
        );
        expect(db.replicaCount).toEqual(0);
        expect(db.networkIds).toEqual([]);
        const settled = yield* pollUntil(
          getPostgres(facts.postgresId),
          (p) => p?.status === "running" && (p.members ?? []).length === 1,
          shape,
          15,
        );
        yield* log("replica-remove", {
          seconds: Math.round((Date.now() - started) / 1000),
          ok: settled.ok,
          timeline: settled.timeline,
          members: settled.value?.members,
        });
        expect(settled.ok).toEqual(true);
        return;
      }
      case "restore": {
        // Snapshot known data, restore it into a NEW instance, read it back there.
        // Resumable: a restored instance already in the facts is read, never restored again.
        const facts = requireFacts();
        const started = Date.now();
        let restoredId = facts.restoredId;
        if (restoredId === undefined) {
          const admin = (yield* stateAttrs("Pg")) as BetterStack.Cloud.PostgresAttributes;
          yield* withPg(admin.publicConnectionUri, admin.caCertificate, (c) =>
            c.query("INSERT INTO notes (body) VALUES ('before-snapshot')"),
          );
          const { snapshot } = yield* deploy(
            "restore-snapshot",
            { version: "v1", snapshot: true },
            false,
          );
          expect(snapshot?.status).toEqual("available");
          writeJson(factsFile, { ...requireFacts(), snapshotId: snapshot!.id });
          yield* withPg(admin.publicConnectionUri, admin.caCertificate, (c) =>
            c.query("INSERT INTO notes (body) VALUES ('after-snapshot')"),
          );
          const restored = yield* sdk(
            Cloud.restorePostgresSnapshot({
              postgresId: facts.postgresId,
              id: snapshot!.id,
              name: name("pg-restored"),
              replicaCount: 0,
            }),
          );
          restoredId = String(restored.id);
          writeJson(factsFile, { ...requireFacts(), restoredId });
          yield* log("restore: response", restored);
        }
        const ready = yield* pollUntil(
          getPostgres(restoredId),
          (p) => p?.status === "running" || ["failed", "destroyed"].includes(p?.status ?? ""),
          shape,
          30,
        );
        yield* log("restore: until running", {
          seconds: Math.round((Date.now() - started) / 1000),
          timeline: ready.timeline,
          instance: ready.value,
        });
        expect(ready.value?.status).toEqual("running");
        // What carried over: access, firewall, metadata (marker), databases, users.
        let live = ready.value!;
        if (live.publicAccess !== true) {
          yield* sdk(Cloud.updatePostgres({ id: restoredId, publicAccess: true }));
        }
        if (!(live.firewallIds ?? []).includes(facts.firewallId)) {
          for (const fw of live.firewallIds ?? []) {
            yield* sdk(Cloud.detachPostgresFirewall({ id: restoredId, firewallId: fw }));
          }
          yield* sdk(
            Cloud.attachPostgresFirewall({ id: restoredId, firewallId: facts.firewallId }),
          );
        }
        const reachable = yield* pollUntil(
          getPostgres(restoredId),
          (p) =>
            p?.status === "running" &&
            p.publicAccess === true &&
            (p.endpoint?.publicIps ?? []).length > 0 &&
            (p.firewallIds ?? []).includes(facts.firewallId),
          (p) =>
            `${p?.status}|public=${p?.publicAccess}|${p?.endpoint?.publicHostname ?? "-"}|${(p?.endpoint?.publicIps ?? []).length} ips|fw=${(p?.firewallIds ?? []).length}`,
          10,
        );
        yield* log("restore: public access on the restored instance", reachable.timeline);
        live = reachable.value!;
        // The resource's lookup reads it with its credentials (the way a user would take it on).
        const provider = yield* Provider.findProvider(BetterStack.Cloud.Postgres);
        const found = (yield* provider.lookup!({
          id: restoredId,
        })) as BetterStack.Cloud.PostgresAttributes;
        yield* log("restore: lookup attributes (no secrets)", withoutSecrets(found));
        const dial = yield* dialFor(found);
        const read = yield* withPg(
          found.publicConnectionUri,
          found.caCertificate,
          async (c) => ({
            notes: await rows(c, "SELECT body FROM notes ORDER BY id"),
            migrations: await rows(c, "SELECT name FROM __alchemy_migrations ORDER BY name"),
            databases: (
              await rows(c, "SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY 1")
            ).map((r) => r.datname),
            roles: (
              await rows(
                c,
                "SELECT rolname FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' ORDER BY 1",
              )
            ).map((r) => r.rolname),
          }),
          "app",
          dial,
        );
        yield* log("restore: read back on the restored instance", { dial, ...read });
        const reader = yield* sdk(Cloud.listPostgresUser({ postgresId: restoredId }));
        yield* log("restore: users (SDK)", reader);
        // Delete the restored instance now (it bills from creation).
        const deleted = yield* deleteInstance(restoredId);
        yield* log("restore: restored instance deleted", deleted);
        writeJson(factsFile, { ...requireFacts(), restoredId: undefined });
        expect(read.notes).toEqual([{ body: "v1" }, { body: "before-snapshot" }]);
        expect(read.migrations).toEqual([{ name: "0001_notes.sql" }]);
        expect(read.databases).toContain("extra_db");
        expect(deleted.gone).toEqual(true);
        expect(live.status).toEqual("running");
        return;
      }
      case "rollback": {
        // `restore_postgres`: roll the ORIGIN instance back to the snapshot, in place.
        const facts = requireFacts();
        if (facts.snapshotId === undefined) {
          return yield* Effect.fail(new GuardRefused("rollback needs the snapshot restore took"));
        }
        const admin = (yield* stateAttrs("Pg")) as BetterStack.Cloud.PostgresAttributes;
        const started = Date.now();
        const answer = yield* sdk(
          Cloud.restorePostgres({ id: facts.postgresId, snapshotId: facts.snapshotId }),
        );
        yield* log("rollback: response", answer);
        // It may answer `running` before it starts: wait to leave it, then to come back.
        const left = yield* pollUntil(
          getPostgres(facts.postgresId),
          (p) => p?.status !== "running",
          shape,
          2,
        );
        const back = yield* pollUntil(
          getPostgres(facts.postgresId),
          (p) => p?.status === "running" || ["failed", "destroyed"].includes(p?.status ?? ""),
          shape,
          30,
        );
        yield* log("rollback: timeline", {
          seconds: Math.round((Date.now() - started) / 1000),
          left: left.timeline,
          back: back.timeline,
          instance: back.value,
        });
        expect(back.value?.status).toEqual("running");
        const dial = yield* dialFor(admin);
        const notes = yield* withPg(
          admin.publicConnectionUri,
          admin.caCertificate,
          (c) => rows(c, "SELECT body FROM notes ORDER BY id"),
          undefined,
          dial,
        );
        yield* log("rollback: notes after", notes);
        expect(notes).toEqual([{ body: "v1" }, { body: "before-snapshot" }]);
        return;
      }
      case "destroy": {
        yield* destroyAll(readJson<Facts>(factsFile));
        return;
      }
      case "status": {
        yield* log("facts", readJson(factsFile) ?? null);
        yield* log("census", yield* census());
        return;
      }
    }
  });

/** Every Postgres, Postgres snapshot and firewall of this suite still in the account. */
const census = () =>
  Effect.gen(function* () {
    const prefix = name("pg");
    const instances = [...(yield* sdk(Stream.runCollect(Cloud.listPostgres.items({}))))].filter(
      (p) => (p.name ?? "").startsWith(prefix),
    );
    const snapshots = [
      ...(yield* sdk(Stream.runCollect(Cloud.listFlatPostgresSnapshot.items({})))),
    ].filter(
      (s) =>
        (s.name ?? "").startsWith(prefix) ||
        instances.some((p) => String(p.id) === String(s.postgresId)),
    );
    const firewalls = [...(yield* sdk(Stream.runCollect(Cloud.listFirewall.items({}))))].filter(
      (f) => (f.name ?? "").startsWith(prefix),
    );
    return {
      instances: instances.map((p) => ({ id: p.id, name: p.name, status: p.status })),
      snapshots: snapshots.map((s) => ({
        id: s.id,
        name: s.name,
        status: s.status,
        type: s.snapshotType,
      })),
      firewalls: firewalls.map((f) => ({ id: f.id, name: f.name })),
    };
  });

/** Destroy the stack, delete snapshots a schedule took, verify nothing is left. */
const destroyAll = (facts: Facts | undefined) =>
  Effect.gen(function* () {
    if (facts?.restoredId !== undefined) {
      yield* log("restored instance left by restore", yield* deleteInstance(facts.restoredId));
    }
    yield* scratch.destroy();
    if (facts !== undefined) {
      // Snapshots outlive their instance (scheduled ones carry no marker): ours by instance id.
      const leftovers = [
        ...(yield* sdk(
          Stream.runCollect(Cloud.listFlatPostgresSnapshot.items({ postgresId: facts.postgresId })),
        )),
      ].filter((s) => s.status !== "deleting");
      yield* log("snapshots left by the instance", leftovers);
      for (const s of leftovers) {
        yield* sdk(Cloud.deleteFlatPostgresSnapshot({ id: String(s.id) })).pipe(
          Effect.catchTag("NotFound", () => Effect.void),
        );
      }
      const gone = yield* getPostgres(facts.postgresId);
      expect(gone === undefined || gone.status === "destroyed").toEqual(true);
      writeJson(tombstoneFor(factsFile), { ...facts, destroyedAt: new Date().toISOString() });
      removeFile(factsFile);
    }
    const left = yield* census();
    yield* log("census after destroy", left);
    expect(left.instances.filter((p) => p.status !== "destroyed")).toEqual([]);
    expect(left.firewalls).toEqual([]);
  });

const TIMEOUT: Record<Phase, number> = {
  base: 45 * 60_000,
  noop: 10 * 60_000,
  update: 30 * 60_000,
  rotate: 10 * 60_000,
  drift: 15 * 60_000,
  snapshot: 40 * 60_000,
  rescale: 30 * 60_000,
  replica: 30 * 60_000,
  "replica-check": 10 * 60_000,
  "replica-remove": 20 * 60_000,
  restore: 60 * 60_000,
  rollback: 40 * 60_000,
  destroy: 20 * 60_000,
  status: 5 * 60_000,
};

test.skipIf(!active)(
  `postgres live phase: ${phase ?? "(BETTERSTACK_TEST_PG_PHASE unset)"}`,
  Core.withProviders(runPhase(phase ?? "status"), options, scratch.name),
  { tags: ["provider:betterstack:cloud", "live"], timeout: TIMEOUT[phase ?? "status"] },
);
