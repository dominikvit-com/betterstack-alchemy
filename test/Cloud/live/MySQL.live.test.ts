import * as net from "node:net";
/**
 * ONE live `Cloud.MySQL` (`MY1`), one phase per invocation, resumable: the
 * instance and everything hung on it (a `MySQLScheduledSnapshot`, a
 * `MySQLSnapshot`, `migrations`, a firewall admitting the deploying machine)
 * live on a DURABLE scratch stack that only `destroy` destroys. Fix the code,
 * re-run the same phase on the same instance.
 *
 * ```sh
 * export BETTERSTACK_API_TOKEN=… BETTERSTACK_AVAILABILITY_ZONE=us-west-2a \
 *   BETTERSTACK_TEST_CLOUD=1 BETTERSTACK_TEST_CLOUD_SERVER=1 BETTERSTACK_TEST_CLOUD_BILLABLE=1 \
 *   ALCHEMY_TEST_STAGE=sql DEPLOYER_CIDRS="$(curl -4s https://api.ipify.org)/32"
 * for phase in base noop update drift snapshot destroy; do
 *   BETTERSTACK_TEST_MYSQL_PHASE=$phase bun run test:live test/Cloud/live/MySQL.live.test.ts || break
 * done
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
import * as Provider from "alchemy/Provider";
import * as State from "alchemy/State";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import mysql from "mysql2/promise";
import * as BetterStack from "../../../src/index.ts";
import * as Cloud from "../../../src/sdk/services/cloud.ts";
import { enabled, mode, name, providers, sdk } from "../../support/index.ts";
import {
  actionsOf,
  appendLog,
  deployerCidrs,
  dialAddress,
  factsFileFor,
  GuardRefused,
  guardPlan,
  isAuthFailure,
  migrationsDirFor,
  readJson,
  removeFile,
  statusTimeline,
  tombstoneFor,
  writeJson,
} from "./sql.ts";

const PHASES = ["base", "noop", "update", "drift", "snapshot", "destroy", "status"];
type Phase = (typeof PHASES)[number];
const requested = process.env.BETTERSTACK_TEST_MYSQL_PHASE;
const phase = PHASES.find((p) => p === requested) as Phase | undefined;
if (requested !== undefined && requested !== "" && phase === undefined) {
  throw new Error(`BETTERSTACK_TEST_MYSQL_PHASE=${requested} is not one of ${PHASES.join(", ")}`);
}
const active = mode === "live" && enabled.cloudBillable && phase !== undefined;

const TYPE = "BetterStack.Cloud.MySQL";
const options: Core.MakeOptions = { providers: providers() };
const scratch = Core.scratchStack(options, "mysql", currentFile());
const { test } = Test.make({ ...options, state: scratch.state });
const factsFile = factsFileFor("mysql", scratch.stage);

interface Facts {
  mysqlId: string;
  name: string;
  firewallId: string;
  createdAt: string;
  createSeconds?: number;
  createTimeline?: unknown;
}

// ---------------------------------------------------------------------------
// The stack
// ---------------------------------------------------------------------------

const MIGRATIONS = {
  v1: {
    "0001_notes.sql":
      "CREATE TABLE notes (\n  id int AUTO_INCREMENT PRIMARY KEY,\n  body varchar(255) NOT NULL\n);\nINSERT INTO notes (body) VALUES ('v1');\n",
  },
  v2: {
    "0002_tag.sql":
      "ALTER TABLE notes ADD COLUMN tag varchar(32);\nINSERT INTO notes (body, tag) VALUES ('v2', 'new');\n",
  },
};

interface Config {
  readonly version: "v1" | "v2";
  readonly snapshot?: boolean;
}

const settings = {
  v1: { maxAllowedPacket: 67_108_864, metadata: { suite: "l2sql" } },
  v2: {
    maxAllowedPacket: 134_217_728,
    defaultTimeZone: "UTC",
    sqlMode: "STRICT_TRANS_TABLES,NO_ZERO_DATE",
    sqlRequirePrimaryKey: true,
    metadata: { suite: "l2sql", step: "v2" },
    rotateCredentials: "r1",
  },
} as const;

const mysqlStack = (config: Config) =>
  Effect.gen(function* () {
    const v2 = config.version === "v2";
    const dir = migrationsDirFor("mysql", scratch.stage, {
      ...MIGRATIONS.v1,
      ...(v2 ? MIGRATIONS.v2 : {}),
    });
    const firewall = yield* BetterStack.Cloud.Firewall("Fw", { name: name("my-fw") });
    const rule = yield* BetterStack.Cloud.FirewallRule("Deployer", {
      firewallId: firewall.id,
      direction: "inbound",
      protocol: "tcp",
      portFrom: 3306,
      ipAddresses: deployerCidrs(),
    });
    const db = yield* BetterStack.Cloud.MySQL("My", {
      name: name("my"),
      type: "MY1",
      publicAccess: true,
      firewallIds: [firewall.id],
      migrations: dir,
      ...settings[config.version],
    });
    const schedule = yield* BetterStack.Cloud.MySQLScheduledSnapshot("Schedule", {
      mysqlId: db.id,
      frequency: v2 ? "weekly" : "daily",
    });
    const snapshot = config.snapshot
      ? yield* BetterStack.Cloud.MySQLSnapshot("Snap", {
          mysqlId: db.id,
          name: name("my-snap"),
          metadata: { suite: "l2sql" },
        })
      : undefined;
    return { firewall, rule, db, schedule, snapshot, dir };
  });

// ---------------------------------------------------------------------------
// Real connections
// ---------------------------------------------------------------------------

/** Connect with `mysql2` over TLS verified against `ca`, run `use`, always close. */
const withMy = <A>(
  uri: Redacted.Redacted<string> | undefined,
  ca: string | undefined,
  use: (conn: mysql.Connection) => Promise<A>,
  endpoint?: BetterStack.Cloud.MySQLAttributes["endpoint"],
) =>
  Effect.tryPromise({
    try: async () => {
      if (uri === undefined) throw new Error("no connection URI");
      const url = new URL(Redacted.value(uri));
      const ip = await dialAddress(url.hostname, endpoint);
      const conn = await mysql.createConnection({
        ...(ip === undefined ? {} : { stream: () => net.connect(Number(url.port || 3306), ip) }),
        host: url.hostname,
        port: Number(url.port || 3306),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        database: decodeURIComponent(url.pathname.replace(/^\//, "")) || undefined,
        ssl: { ca, rejectUnauthorized: true },
        connectTimeout: 15_000,
      });
      try {
        return await use(conn);
      } finally {
        await conn.end();
      }
    },
    catch: (cause) => cause,
  });

const rows = (conn: mysql.Connection, sql: string) =>
  conn.query(sql).then(([r]) => r as Array<Record<string, unknown>>);

const getMysql = (id: string) =>
  sdk(Cloud.getMysql({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** The attributes state holds for `fqn`. */
const stateAttrs = (fqn: string) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    const row = yield* state.get({ stack: scratch.name, stage: scratch.stage, fqn });
    if (row === undefined || State.isActionState(row)) {
      return yield* Effect.fail(new GuardRefused(`state holds no ${fqn}`));
    }
    return (row as { attr: unknown }).attr;
  }).pipe(Effect.provide(scratch.state));

/** Findings go to `.alchemy/live/sql-mysql-<stage>.log` (the runner swallows stdout). */
const log = (label: string, value: unknown) =>
  Effect.sync(() =>
    appendLog(
      factsFile.replace(/\.json$/, ".log"),
      `[${new Date().toISOString()}] ${label}: ${JSON.stringify(value, null, 2)}`,
    ),
  );

// ---------------------------------------------------------------------------
// Phases
// ---------------------------------------------------------------------------

const deploy = (label: string, config: Config, allowCreate: boolean) =>
  Effect.gen(function* () {
    const plan = yield* scratch.plan(mysqlStack(config));
    yield* guardPlan(plan as never, TYPE, label, allowCreate);
    yield* log(
      `${label} plan`,
      actionsOf(plan as never).map((a) => `${a.fqn} ${a.action}`),
    );
    return yield* scratch.deploy(mysqlStack(config));
  });

const requireFacts = () => {
  const facts = readJson<Facts>(factsFile);
  if (facts === undefined) throw new GuardRefused(`no facts in ${factsFile}: run base first`);
  return facts;
};

const inspectAdmin = (db: BetterStack.Cloud.MySQLAttributes) =>
  withMy(
    db.publicConnectionUri,
    db.caCertificate,
    async (conn) => ({
      whoami: (await rows(conn, "SELECT CURRENT_USER() AS u, DATABASE() AS d, VERSION() AS v"))[0],
      vars: await rows(
        conn,
        "SELECT @@max_allowed_packet AS maxAllowedPacket, @@global.time_zone AS timeZone, @@global.sql_mode AS sqlMode, @@sql_require_primary_key AS requirePk, @@require_secure_transport AS secure",
      ),
      tls: await rows(conn, "SHOW STATUS LIKE 'Ssl_version'"),
      notes: await rows(conn, "SELECT body FROM notes ORDER BY id"),
      migrations: await rows(conn, "SELECT name FROM __alchemy_migrations ORDER BY name"),
    }),
    db.endpoint,
  );

const runPhase = (current: Phase) =>
  Effect.gen(function* () {
    switch (current) {
      case "base": {
        const tombstone = tombstoneFor(factsFile);
        if (
          readJson(tombstone) !== undefined &&
          process.env.BETTERSTACK_TEST_MYSQL_RECREATE !== "1"
        ) {
          return yield* Effect.fail(
            new GuardRefused(
              `base refused: ${tombstone} records this stage's instance as destroyed; another create is billed (set BETTERSTACK_TEST_MYSQL_RECREATE=1 after counting it)`,
            ),
          );
        }
        const myName = name("my");
        const poll = Effect.map(
          sdk(Stream.runCollect(Cloud.listMysql.items({ name: myName }))),
          (items) => [...items].map((i) => i.status).join(",") || undefined,
        );
        const { result, timeline, seconds } = yield* statusTimeline(
          poll,
          deploy("base", { version: "v1" }, true),
        );
        yield* log("create timeline", { seconds, timeline });
        const { db, schedule, firewall } = result;
        writeJson(factsFile, {
          mysqlId: db.id,
          name: db.name ?? myName,
          firewallId: String(firewall.id),
          createdAt: new Date().toISOString(),
          createSeconds: seconds,
          createTimeline: timeline,
        } satisfies Facts);
        yield* log("attributes (no secrets)", {
          ...db,
          password: db.password ? "<redacted>" : undefined,
          connectionUri: db.connectionUri ? "<redacted>" : undefined,
          publicConnectionUri: db.publicConnectionUri ? "<redacted>" : undefined,
          caCertificate: db.caCertificate ? "<pem>" : undefined,
        });
        expect(db.status).toEqual("running");
        expect(db.type).toEqual("MY1");
        expect(db.publicAccess).toEqual(true);
        expect(db.firewallIds).toEqual([String(firewall.id)]);
        expect(db.host).toEqual(expect.any(String));
        expect(db.publicHost).toEqual(expect.any(String));
        expect(db.port).toEqual(3306);
        expect(db.user).toEqual(expect.any(String));
        expect(db.caCertificate).toContain("BEGIN CERTIFICATE");
        expect(Object.keys(db.migrationsHashes)).toEqual(["0001_notes.sql"]);
        const live = yield* getMysql(db.id);
        expect(live?.maxAllowedPacket).toEqual(67_108_864);
        expect(live?.metadata?.suite).toEqual("l2sql");
        const admin = yield* inspectAdmin(db);
        yield* log("admin connection", admin);
        expect(admin.whoami.d).toEqual(db.database);
        expect(Number(admin.vars[0]!.maxAllowedPacket)).toEqual(67_108_864);
        expect(admin.notes).toEqual([{ body: "v1" }]);
        expect(admin.migrations).toEqual([{ name: "0001_notes.sql" }]);
        const liveSchedule = yield* sdk(
          Cloud.getMysqlScheduledSnapshot({ mysqlId: db.id, id: schedule.id }),
        );
        yield* log("schedule (SDK)", liveSchedule);
        expect(liveSchedule.frequency).toEqual("daily");
        return;
      }
      case "noop": {
        const facts = requireFacts();
        const plan = yield* scratch.plan(mysqlStack({ version: "v1" }));
        expect(actionsOf(plan as never).filter((a) => a.action !== "noop")).toEqual([]);
        const before = yield* getMysql(facts.mysqlId);
        const { db } = yield* scratch.deploy(mysqlStack({ version: "v1" }));
        const after = yield* getMysql(facts.mysqlId);
        expect(after?.updatedAt).toEqual(before?.updatedAt);
        expect(db.id).toEqual(facts.mysqlId);
        return;
      }
      case "update": {
        const facts = requireFacts();
        const v1 = (yield* stateAttrs("My")) as BetterStack.Cloud.MySQLAttributes;
        const { db, schedule } = yield* deploy("update", { version: "v2" }, false);
        expect(db.id).toEqual(facts.mysqlId);
        const live = yield* getMysql(db.id);
        yield* log("v2 instance (SDK)", live);
        expect(live?.maxAllowedPacket).toEqual(134_217_728);
        expect(live?.defaultTimeZone).toEqual("UTC");
        expect(live?.sqlMode).toEqual("STRICT_TRANS_TABLES,NO_ZERO_DATE");
        expect(live?.sqlRequirePrimaryKey).toEqual(true);
        expect(live?.metadata?.step).toEqual("v2");
        // Rotation: a new password; the old one keeps working until `rotatingUntil`.
        expect(Redacted.value(db.password!)).not.toEqual(Redacted.value(v1.password!));
        yield* log("rotatingUntil", db.rotatingUntil ?? null);
        const old = yield* Effect.exit(
          withMy(
            v1.publicConnectionUri,
            v1.caCertificate,
            (c) => rows(c, "SELECT 1 AS one"),
            v1.endpoint,
          ),
        );
        yield* log("old password", {
          exit: old._tag,
          authFailure: old._tag === "Failure" ? isAuthFailure(Cause.squash(old.cause)) : false,
        });
        const admin = yield* inspectAdmin(db);
        yield* log("admin connection v2", admin);
        expect(Number(admin.vars[0]!.maxAllowedPacket)).toEqual(134_217_728);
        expect(admin.notes).toEqual([{ body: "v1" }, { body: "v2" }]);
        expect(admin.migrations).toEqual([{ name: "0001_notes.sql" }, { name: "0002_tag.sql" }]);
        expect(Object.keys(db.migrationsHashes).sort()).toEqual(["0001_notes.sql", "0002_tag.sql"]);
        expect(
          (yield* sdk(Cloud.getMysqlScheduledSnapshot({ mysqlId: db.id, id: schedule.id })))
            .frequency,
        ).toEqual("weekly");
        return;
      }
      case "drift": {
        const facts = requireFacts();
        const plan = yield* scratch.plan(mysqlStack({ version: "v2" }));
        expect(actionsOf(plan as never).filter((a) => a.action !== "noop")).toEqual([]);
        const provider = yield* Provider.findProvider(BetterStack.Cloud.MySQL);
        expect((yield* provider.lookup!({ id: facts.mysqlId }))?.id).toEqual(facts.mysqlId);
        expect((yield* provider.lookup!({ name: facts.name }))?.id).toEqual(facts.mysqlId);
        expect((yield* provider.list()).map((p) => p.id)).toContain(facts.mysqlId);
        yield* sdk(Cloud.updateMysql({ id: facts.mysqlId, maxAllowedPacket: 33_554_432 }));
        const detected = yield* Drift.detect({ name: scratch.name, stage: scratch.stage }).pipe(
          Effect.provide(scratch.state),
        );
        const summary = Object.fromEntries(
          Object.values(detected.resources).map((r) => [r.logicalId, r.action]),
        );
        yield* log("drift detect", summary);
        expect(summary.My).toEqual("drifted");
        const repaired = yield* Drift.repair({ name: scratch.name, stage: scratch.stage }).pipe(
          Effect.provide(scratch.state),
        );
        yield* log(
          "drift repair",
          Object.fromEntries(Object.values(repaired.resources).map((r) => [r.logicalId, r.action])),
        );
        expect((yield* getMysql(facts.mysqlId))?.maxAllowedPacket).toEqual(134_217_728);
        return;
      }
      case "snapshot": {
        const facts = requireFacts();
        const started = Date.now();
        const { snapshot } = yield* deploy("snapshot", { version: "v2", snapshot: true }, false);
        yield* log("snapshot", { seconds: Math.round((Date.now() - started) / 1000), snapshot });
        expect(snapshot?.status).toEqual("available");
        expect(snapshot?.mysqlId).toEqual(facts.mysqlId);
        const live = yield* sdk(Cloud.getFlatMysqlSnapshot({ id: snapshot!.id }));
        expect(live.snapshotType).toEqual("manual");
        const listed = yield* sdk(
          Stream.runCollect(Cloud.listFlatMysqlSnapshot.items({ mysqlId: facts.mysqlId })),
        );
        expect([...listed].map((s) => s.id)).toContain(snapshot!.id);
        yield* deploy("snapshot-removed", { version: "v2" }, false);
        const after = yield* sdk(Cloud.getFlatMysqlSnapshot({ id: snapshot!.id })).pipe(
          Effect.map((s) => s.status),
          Effect.catchTag("NotFound", () => Effect.succeed("not-found")),
        );
        yield* log("snapshot after removal", after);
        expect(["not-found", "deleting"]).toContain(after);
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

const census = () =>
  Effect.gen(function* () {
    const prefix = name("my");
    const instances = [...(yield* sdk(Stream.runCollect(Cloud.listMysql.items({}))))].filter((p) =>
      (p.name ?? "").startsWith(prefix),
    );
    const snapshots = [
      ...(yield* sdk(Stream.runCollect(Cloud.listFlatMysqlSnapshot.items({})))),
    ].filter(
      (s) =>
        (s.name ?? "").startsWith(prefix) ||
        instances.some((p) => String(p.id) === String(s.mysqlId)),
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

const destroyAll = (facts: Facts | undefined) =>
  Effect.gen(function* () {
    yield* scratch.destroy();
    if (facts !== undefined) {
      const leftovers = [
        ...(yield* sdk(
          Stream.runCollect(Cloud.listFlatMysqlSnapshot.items({ mysqlId: facts.mysqlId })),
        )),
      ].filter((s) => s.status !== "deleting");
      yield* log("snapshots left by the instance", leftovers);
      for (const s of leftovers) {
        yield* sdk(Cloud.deleteFlatMysqlSnapshot({ id: String(s.id) })).pipe(
          Effect.catchTag("NotFound", () => Effect.void),
        );
      }
      const gone = yield* getMysql(facts.mysqlId);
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
  drift: 15 * 60_000,
  snapshot: 40 * 60_000,
  destroy: 20 * 60_000,
  status: 5 * 60_000,
};

test.skipIf(!active)(
  `mysql live phase: ${phase ?? "(BETTERSTACK_TEST_MYSQL_PHASE unset)"}`,
  Core.withProviders(runPhase(phase ?? "status"), options, scratch.name),
  { tags: ["provider:betterstack:cloud", "live"], timeout: TIMEOUT[phase ?? "status"] },
);
