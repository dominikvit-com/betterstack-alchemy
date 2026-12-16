import { createHash } from "node:crypto";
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
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import mysql from "mysql2/promise";
import * as BetterStack from "../../../src/index.ts";
import { WaitBudgets } from "../../../src/internal/budget.ts";
import { redacted } from "../../../src/internal/connection.ts";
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

const PHASES = [
  "base",
  "noop",
  "update",
  "drift",
  "snapshot",
  "rotate",
  "first-rotation",
  "rotate-settings",
  "update-then-rotate",
  "restore",
  "rescale",
  "destroy",
  "status",
];
type Phase = (typeof PHASES)[number];
const requested = process.env.BETTERSTACK_TEST_MYSQL_PHASE;
const phase = PHASES.find((p) => p === requested) as Phase | undefined;
if (requested !== undefined && requested !== "" && phase === undefined) {
  throw new Error(`BETTERSTACK_TEST_MYSQL_PHASE=${requested} is not one of ${PHASES.join(", ")}`);
}
const active = mode === "live" && enabled.cloudBillable && phase !== undefined;

const TYPE = "BetterStack.Cloud.MySQL";
const options: Core.MakeOptions = {
  providers: providers().pipe(
    Layer.provide(
      Layer.succeed(WaitBudgets, {
        // The one allowed MY2 lives at most 10 minutes, its rescale included.
        [`${TYPE}:type`]: { timeout: "8 minutes", interval: "10 seconds" },
      }),
    ),
  ),
};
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
  /** The `rotateCredentials` value (`rotate` bumps it; v2 defaults to `r1`). */
  rotation?: string;
  /** The instance `restore` created (deleted by `restore`, else by `destroy`). */
  restoredId?: string;
  /** The snapshot `restore` took. */
  snapshotId?: string;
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
  readonly type?: "MY1" | "MY2";
  /** Settings changed on top of v2 (with a rotation: the case the server undid). */
  readonly tweak?: boolean;
}

const settings = {
  v1: { maxAllowedPacket: 67_108_864, metadata: { suite: "l2sql" } },
  v2: {
    maxAllowedPacket: 134_217_728,
    defaultTimeZone: "UTC",
    sqlMode: "STRICT_TRANS_TABLES,NO_ZERO_DATE",
    sqlRequirePrimaryKey: true,
    metadata: { suite: "l2sql", step: "v2" },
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
      type: config.type ?? "MY1",
      publicAccess: true,
      firewallIds: [firewall.id],
      migrations: dir,
      ...settings[config.version],
      ...(v2 ? { rotateCredentials: readJson<Facts>(factsFile)?.rotation ?? "r1" } : {}),
      ...(config.tweak
        ? {
            maxAllowedPacket: 67_108_864,
            sqlMode: "STRICT_TRANS_TABLES",
            metadata: { suite: "l2sql", step: "v3" },
          }
        : {}),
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

/** A short fingerprint of a secret, for the findings log (never the secret). */
const fingerprint = (secret: Redacted.Redacted<string> | string | undefined | null) =>
  secret === undefined || secret === null
    ? null
    : createHash("sha256")
        .update(Redacted.isRedacted(secret) ? Redacted.value(secret) : secret)
        .digest("hex")
        .slice(0, 10);

const errorCodeOf = (error: unknown) => {
  const e = error as { code?: unknown; errno?: unknown; message?: unknown };
  return String(e?.code ?? e?.errno ?? e?.message ?? error);
};

/** Poll `read` every 10 s until `done` (bounded), recording each change of `label`. */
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

/**
 * One credentials rotation, measured: the deploy (its exit and the status
 * timeline), what the credentials endpoint answers right after (fingerprints
 * only), then a real connection with that password every 3 s (bounded) until
 * the server accepts it, and one with the password from before.
 */
const measureRotation = (label: string, config: Config) =>
  Effect.gen(function* () {
    const facts = requireFacts();
    const before = (yield* stateAttrs("My")) as BetterStack.Cloud.MySQLAttributes;
    const started = Date.now();
    const since = () => Math.round((Date.now() - started) / 100) / 10;
    const exit = yield* Effect.exit(
      statusTimeline(
        Effect.map(getMysql(facts.mysqlId), (m) => m?.status),
        deploy(label, config, false),
      ),
    );
    const deployedAt = since();
    const stateDb =
      exit._tag === "Success"
        ? exit.value.result.db
        : (undefined as BetterStack.Cloud.MySQLAttributes | undefined);
    const series: Array<unknown> = [];
    let creds: Cloud.CredentialsMysqlResponse | undefined;
    for (let i = 0; i < 4; i++) {
      creds = yield* sdk(Cloud.credentialsMysql({ id: facts.mysqlId }));
      series.push({
        t: since(),
        password: fingerprint(creds.password),
        rotatingUntil: creds.rotatingUntil,
      });
      if (i < 3) yield* Effect.sleep("2 seconds");
    }
    const live = yield* getMysql(facts.mysqlId);
    const attempts: Array<{ t: number; ok: boolean; code?: string; status?: string }> = [];
    let accepted = false;
    while (!accepted && since() < deployedAt + 240) {
      const attempt = yield* Effect.result(
        withMy(
          redacted(creds!.publicUri),
          creds!.caCertificate,
          (c) => rows(c, "SELECT CURRENT_USER() AS u"),
          live?.endpoint,
        ),
      );
      accepted = attempt._tag === "Success";
      const status = (yield* getMysql(facts.mysqlId))?.status;
      attempts.push(
        attempt._tag === "Success"
          ? { t: since(), ok: true, status }
          : { t: since(), ok: false, code: errorCodeOf(attempt.failure), status },
      );
      if (!accepted) yield* Effect.sleep("3 seconds");
    }
    const old = yield* Effect.result(
      withMy(
        before.publicConnectionUri,
        before.caCertificate,
        (c) => rows(c, "SELECT 1 AS one"),
        live?.endpoint,
      ),
    );
    const record = {
      label,
      rotation: readJson<Facts>(factsFile)?.rotation,
      deploy:
        exit._tag === "Success"
          ? { exit: "Success", seconds: deployedAt, timeline: exit.value.timeline }
          : { exit: "Failure", seconds: deployedAt, cause: String(Cause.squash(exit.cause)) },
      passwords: {
        before: fingerprint(before.password),
        state: fingerprint(stateDb?.password),
        endpointSeries: series,
      },
      newPassword: {
        accepted,
        firstAcceptedAt: attempts.find((a) => a.ok)?.t,
        attempts: attempts.length,
        firstFailures: attempts.filter((a) => !a.ok).slice(0, 5),
        lastFailure: attempts.filter((a) => !a.ok).at(-1),
      },
      oldPassword: old._tag === "Success" ? "accepted" : errorCodeOf(old.failure),
    };
    yield* log(`rotate: ${label}`, record);
    return record;
  });

/** Delete an instance out of band and wait (bounded) until it reads as gone, with its snapshots. */
const deleteInstance = (id: string) =>
  Effect.gen(function* () {
    yield* sdk(Cloud.deleteMysql({ id })).pipe(Effect.catchTag("NotFound", () => Effect.void));
    const gone = yield* pollUntil(
      getMysql(id),
      (m) => m === undefined || m.status === "destroyed",
      (m) => m?.status ?? "absent",
      15,
    );
    const snaps = [
      ...(yield* sdk(Stream.runCollect(Cloud.listFlatMysqlSnapshot.items({ mysqlId: id })))),
    ].filter((s) => s.status !== "deleting");
    for (const snap of snaps) {
      yield* sdk(Cloud.deleteFlatMysqlSnapshot({ id: String(snap.id) })).pipe(
        Effect.catchTag("NotFound", () => Effect.void),
      );
    }
    return { gone: gone.ok, timeline: gone.timeline, snapshotsDeleted: snaps.map((s) => s.id) };
  });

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
      case "rotate": {
        // 1: the first round's failing step again (settings + migration + first rotation in
        // one deploy); 2-4: three plain rotations in a row. A real connection after each.
        const records: Array<{ newPassword: { accepted: boolean } }> = [];
        for (const round of [1, 2, 3, 4]) {
          const facts = requireFacts();
          const rotation = round === 1 ? "r1" : `r${Number((facts.rotation ?? "r1").slice(1)) + 1}`;
          writeJson(factsFile, { ...facts, rotation });
          records.push(yield* measureRotation(`round ${round} (${rotation})`, { version: "v2" }));
        }
        // Round 1 is the instance's first rotation: live (2026-12-01) its password worked for
        // seconds and then never (an API fault, also seen on a restored instance); recorded, not
        // asserted. The plain rotations after it must all work.
        expect(records.slice(1).map((r) => r.newPassword.accepted)).toEqual([true, true, true]);
        return;
      }
      case "first-rotation": {
        // Run right after `base`, on an instance that has never rotated. On 2026-12-01 the first
        // rotation's password worked for seconds and then never again, so one success proves
        // nothing: both passwords are tried for five minutes.
        const facts = requireFacts();
        const before = (yield* stateAttrs("My")) as BetterStack.Cloud.MySQLAttributes;
        expect(before.rotatingUntil).toBeUndefined();
        writeJson(factsFile, { ...facts, rotation: "r1" });
        const { db } = yield* deploy("first-rotation", { version: "v2" }, false);
        expect(Redacted.value(db.password!)).not.toEqual(Redacted.value(before.password!));
        const started = Date.now();
        const since = () => Math.round((Date.now() - started) / 1000);
        const attempt = (of: BetterStack.Cloud.MySQLAttributes) =>
          Effect.result(
            withMy(
              of.publicConnectionUri,
              of.caCertificate,
              (c) => rows(c, "SELECT 1 AS one"),
              db.endpoint,
            ),
          ).pipe(Effect.map((r) => (r._tag === "Success" ? "ok" : errorCodeOf(r.failure))));
        const attempts: Array<{ t: number; fresh: string; old: string; same: boolean }> = [];
        while (since() < 300) {
          const answered = yield* sdk(Cloud.credentialsMysql({ id: facts.mysqlId }));
          attempts.push({
            t: since(),
            fresh: yield* attempt(db),
            old: yield* attempt(before),
            same: fingerprint(answered.password) === fingerprint(db.password),
          });
          yield* Effect.sleep("5 seconds");
        }
        yield* log("first-rotation", { rotatingUntil: db.rotatingUntil, attempts });
        // Allowed to take a few seconds to start working, never to stop again.
        const firstOk = attempts.findIndex((a) => a.fresh === "ok");
        expect(firstOk).toBeGreaterThanOrEqual(0);
        expect(attempts[firstOk]!.t).toBeLessThan(60);
        expect(attempts.slice(firstOk).filter((a) => a.fresh !== "ok")).toEqual([]);
        expect(attempts.filter((a) => a.old !== "ok" || !a.same)).toEqual([]);
        return;
      }
      case "rotate-settings": {
        // A (non-first) rotation and a settings change in one deploy.
        const facts = requireFacts();
        const rotation = `r${Number((facts.rotation ?? "r1").slice(1)) + 1}`;
        writeJson(factsFile, { ...facts, rotation });
        const record = yield* measureRotation(`settings + rotation (${rotation})`, {
          version: "v2",
          tweak: true,
        });
        const live = yield* getMysql(facts.mysqlId);
        expect(live?.maxAllowedPacket).toEqual(67_108_864);
        expect(record.newPassword.accepted).toEqual(true);
        return;
      }
      case "update-then-rotate": {
        // The old order, out of band, on an instance that has rotated before: a settings
        // update, then at once a rotation. Tells "a rotation right after an update is undone"
        // apart from "an instance's first rotation is undone".
        const facts = requireFacts();
        const live = yield* getMysql(facts.mysqlId);
        const started = Date.now();
        const since = () => Math.round((Date.now() - started) / 100) / 10;
        const prior = yield* sdk(Cloud.credentialsMysql({ id: facts.mysqlId }));
        yield* sdk(Cloud.updateMysql({ id: facts.mysqlId, maxAllowedPacket: 50_331_648 }));
        const updatedAt = since();
        const response = yield* sdk(Cloud.rotateMysqlCredentials({ id: facts.mysqlId }));
        const rotatedAt = since();
        const attempts: Array<unknown> = [];
        let accepted = false;
        while (since() < 200) {
          const a = yield* Effect.result(
            withMy(
              redacted(response.publicUri),
              response.caCertificate,
              (c) => rows(c, "SELECT 1 AS one"),
              live?.endpoint,
            ),
          );
          const entry =
            a._tag === "Success"
              ? { t: since(), ok: true }
              : { t: since(), code: errorCodeOf(a.failure) };
          attempts.push(entry);
          // Keep watching for a while after the first success: the undo came seconds later.
          if (a._tag === "Success") accepted = true;
          if (accepted && since() > rotatedAt + 90) break;
          yield* Effect.sleep("4 seconds");
        }
        const endpointNow = yield* sdk(Cloud.credentialsMysql({ id: facts.mysqlId }));
        const old = yield* Effect.result(
          withMy(
            redacted(prior.publicUri),
            prior.caCertificate,
            (c) => rows(c, "SELECT 1 AS one"),
            live?.endpoint,
          ),
        );
        const record = {
          updatedAt,
          rotatedAt,
          prior: fingerprint(prior.password),
          response: fingerprint(response.password),
          endpointNow: fingerprint(endpointNow.password),
          attempts,
          oldPassword: old._tag === "Success" ? "accepted" : errorCodeOf(old.failure),
        };
        yield* log("update-then-rotate", record);
        expect(attempts.at(-1)).toEqual(expect.objectContaining({ ok: true }));
        return;
      }
      case "restore": {
        // Snapshot known data, restore it into a NEW instance, read it back there.
        // Resumable: a restored instance already in the facts is read, never restored again.
        const facts = requireFacts();
        const admin = (yield* stateAttrs("My")) as BetterStack.Cloud.MySQLAttributes;
        const started = Date.now();
        let restoredId = facts.restoredId;
        let snapshotId = facts.snapshotId;
        if (restoredId === undefined) {
          yield* withMy(
            admin.publicConnectionUri,
            admin.caCertificate,
            (c) => c.query("INSERT INTO notes (body) VALUES ('before-snapshot')"),
            admin.endpoint,
          );
          const { snapshot } = yield* deploy(
            "restore-snapshot",
            { version: "v2", snapshot: true },
            false,
          );
          expect(snapshot?.status).toEqual("available");
          snapshotId = snapshot!.id;
          writeJson(factsFile, { ...requireFacts(), snapshotId });
          yield* withMy(
            admin.publicConnectionUri,
            admin.caCertificate,
            (c) => c.query("INSERT INTO notes (body) VALUES ('after-snapshot')"),
            admin.endpoint,
          );
          const restored = yield* sdk(
            Cloud.restoreMysqlSnapshot({
              mysqlId: facts.mysqlId,
              id: snapshotId,
              name: name("my-restored"),
              replicaCount: 0,
            }),
          );
          restoredId = String(restored.id);
          writeJson(factsFile, { ...requireFacts(), restoredId });
          yield* log("restore: response", restored);
        }
        const ready = yield* pollUntil(
          getMysql(restoredId),
          (m) => m?.status === "running" || ["failed", "destroyed"].includes(m?.status ?? ""),
          (m) => m?.status ?? "absent",
          30,
        );
        yield* log("restore: until running", {
          seconds: Math.round((Date.now() - started) / 1000),
          timeline: ready.timeline,
          instance: ready.value,
        });
        expect(ready.value?.status).toEqual("running");
        const restoredLive = ready.value!;
        if (restoredLive.publicAccess !== true) {
          yield* sdk(Cloud.updateMysql({ id: restoredId, publicAccess: true }));
        }
        if (!(restoredLive.firewallIds ?? []).includes(facts.firewallId)) {
          for (const fw of restoredLive.firewallIds ?? []) {
            yield* sdk(Cloud.detachMysqlFirewall({ id: restoredId, firewallId: fw }));
          }
          yield* sdk(Cloud.attachMysqlFirewall({ id: restoredId, firewallId: facts.firewallId }));
        }
        const reachable = yield* pollUntil(
          getMysql(restoredId),
          (m) =>
            m?.status === "running" &&
            m.publicAccess === true &&
            (m.endpoint?.publicIps ?? []).length > 0 &&
            (m.firewallIds ?? []).includes(facts.firewallId),
          (m) =>
            `${m?.status}|public=${m?.publicAccess}|${m?.endpoint?.publicHostname ?? "-"}|${(m?.endpoint?.publicIps ?? []).length} ips|fw=${(m?.firewallIds ?? []).length}`,
          10,
        );
        yield* log("restore: public access on the restored instance", reachable.timeline);
        const provider = yield* Provider.findProvider(BetterStack.Cloud.MySQL);
        const found = (yield* provider.lookup!({
          id: restoredId,
        })) as BetterStack.Cloud.MySQLAttributes;
        yield* log("restore: lookup attributes (no secrets)", {
          ...found,
          password: found.password ? "<redacted>" : undefined,
          connectionUri: found.connectionUri ? "<redacted>" : undefined,
          publicConnectionUri: found.publicConnectionUri ? "<redacted>" : undefined,
          caCertificate: found.caCertificate ? "<pem>" : undefined,
          adminPasswordSameAsSource:
            Redacted.value(found.password!) === Redacted.value(admin.password!),
        });
        // Public access was just turned on: the port may refuse for a while (bounded retry).
        const readAttempts: Array<string> = [];
        const readNotes = Effect.result(
          withMy(
            found.publicConnectionUri,
            found.caCertificate,
            async (c) => ({
              notes: await rows(c, "SELECT body FROM notes ORDER BY id"),
              migrations: await rows(c, "SELECT name FROM __alchemy_migrations ORDER BY name"),
            }),
            found.endpoint,
          ),
        );
        let read = yield* readNotes;
        for (let i = 0; i < 40 && read._tag === "Failure"; i++) {
          readAttempts.push(
            `+${Math.round((Date.now() - started) / 1000)}s ${errorCodeOf(read.failure)}`,
          );
          yield* Effect.sleep("5 seconds");
          read = yield* readNotes;
        }
        yield* log("restore: read attempts before success", readAttempts);
        yield* log(
          "restore: read back on the restored instance",
          read._tag === "Success" ? read.success : { error: errorCodeOf(read.failure) },
        );
        // The restored instance has never rotated: its FIRST rotation, plain (no settings
        // change), through the SDK, so the rotate response itself is recorded.
        const firstRotation = yield* Effect.gen(function* () {
          const started = Date.now();
          const since = () => Math.round((Date.now() - started) / 100) / 10;
          const prior = yield* sdk(Cloud.credentialsMysql({ id: restoredId }));
          const response = yield* sdk(Cloud.rotateMysqlCredentials({ id: restoredId }));
          const after: Array<unknown> = [];
          for (let i = 0; i < 3; i++) {
            const c = yield* sdk(Cloud.credentialsMysql({ id: restoredId }));
            after.push({
              t: since(),
              password: fingerprint(c.password),
              rotatingUntil: c.rotatingUntil,
            });
            yield* Effect.sleep("2 seconds");
          }
          const attempts: Array<unknown> = [];
          let ok = false;
          while (!ok && since() < 150) {
            const a = yield* Effect.result(
              withMy(
                redacted(response.publicUri),
                response.caCertificate,
                (c) => rows(c, "SELECT 1 AS one"),
                found.endpoint,
              ),
            );
            ok = a._tag === "Success";
            attempts.push(
              ok
                ? { t: since(), ok }
                : { t: since(), code: errorCodeOf((a as { failure: unknown }).failure) },
            );
            if (!ok) yield* Effect.sleep("3 seconds");
          }
          const old = yield* Effect.result(
            withMy(
              redacted(prior.publicUri),
              prior.caCertificate,
              (c) => rows(c, "SELECT 1 AS one"),
              found.endpoint,
            ),
          );
          return {
            prior: fingerprint(prior.password),
            response: {
              password: fingerprint(response.password),
              rotatingUntil: response.rotatingUntil,
              user: response.user,
            },
            endpointAfter: after,
            accepted: ok,
            attempts: attempts.length,
            firstAttempts: attempts.slice(0, 3),
            lastAttempt: attempts.at(-1),
            oldPassword: old._tag === "Success" ? "accepted" : errorCodeOf(old.failure),
          };
        });
        yield* log("restore: first rotation of the restored instance (SDK)", firstRotation);
        // Delete the restored instance and the snapshot now (both bill).
        const deleted = yield* deleteInstance(restoredId);
        yield* log("restore: restored instance deleted", deleted);
        writeJson(factsFile, { ...requireFacts(), restoredId: undefined });
        yield* deploy("restore-snapshot-removed", { version: "v2" }, false);
        const snapAfter = yield* sdk(Cloud.getFlatMysqlSnapshot({ id: snapshotId! })).pipe(
          Effect.map((s) => s.status),
          Effect.catchTag("NotFound", () => Effect.succeed("not-found")),
        );
        yield* log("restore: snapshot after removal", snapAfter);
        expect(read._tag).toEqual("Success");
        if (read._tag === "Success") {
          expect(read.success.notes).toEqual([
            { body: "v1" },
            { body: "v2" },
            { body: "before-snapshot" },
          ]);
        }
        expect(deleted.gone).toEqual(true);
        return;
      }
      case "rescale": {
        const facts = requireFacts();
        const started = Date.now();
        const rescaled = yield* Effect.exit(
          statusTimeline(
            Effect.map(getMysql(facts.mysqlId), (m) => `${m?.status}|${m?.type}`),
            deploy("rescale", { version: "v2", type: "MY2" }, false),
          ),
        );
        let check: unknown;
        if (rescaled._tag === "Success") {
          const db = rescaled.value.result.db;
          check = yield* Effect.result(
            withMy(
              db.publicConnectionUri,
              db.caCertificate,
              async (c) => ({
                notes: (await rows(c, "SELECT count(*) AS n FROM notes"))[0],
                maxConnections: (await rows(c, "SELECT @@max_connections AS m"))[0],
              }),
              db.endpoint,
            ),
          ).pipe(
            Effect.map((r) =>
              r._tag === "Success" ? r.success : { error: errorCodeOf(r.failure) },
            ),
          );
        }
        const live = yield* getMysql(facts.mysqlId);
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
          live: {
            type: live?.type,
            status: live?.status,
            maxConnections: live?.maxConnections,
            usableDiskGb: live?.usableDiskGb,
          },
          connection: check,
        });
        // Whatever happened: the MY2 is destroyed now (budget: at most 10 minutes).
        yield* destroyAll(facts);
        if (rescaled._tag === "Failure") return yield* rescaled;
        expect(rescaled.value.result.db.type).toEqual("MY2");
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
    if (facts?.restoredId !== undefined) {
      yield* log("restored instance left by restore", yield* deleteInstance(facts.restoredId));
    }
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
  rotate: 40 * 60_000,
  "first-rotation": 15 * 60_000,
  "rotate-settings": 15 * 60_000,
  "update-then-rotate": 15 * 60_000,
  restore: 60 * 60_000,
  rescale: 30 * 60_000,
  destroy: 20 * 60_000,
  status: 5 * 60_000,
};

test.skipIf(!active)(
  `mysql live phase: ${phase ?? "(BETTERSTACK_TEST_MYSQL_PHASE unset)"}`,
  Core.withProviders(runPhase(phase ?? "status"), options, scratch.name),
  { tags: ["provider:betterstack:cloud", "live"], timeout: TIMEOUT[phase ?? "status"] },
);
