/**
 * ONE live `CH1` ClickHouse instance, with a `Cloud.ClickHouseSnapshot` and a
 * `Cloud.ClickHouseScheduledSnapshot` on it, taken through create, a real
 * query (`SELECT 1` over HTTPS, a TLS handshake on the native TLS port), an
 * unchanged redeploy, in-place updates, lookup, drift and destroy — one phase
 * per invocation, resumable (see `./data.ts` for the guard rails):
 *
 * ```sh
 * for phase in base noop update lookup drift rotate destroy; do
 *   BETTERSTACK_TEST_DATA_PHASE=$phase BETTERSTACK_TEST_CLOUD=1 BETTERSTACK_TEST_CLOUD_BILLABLE=1 \
 *     bun run test:live test/Cloud/live/ClickHouse.live.test.ts || break
 * done
 * ```
 *
 * Skipped unless live, `BETTERSTACK_TEST_CLOUD_BILLABLE=1` and a phase is set.
 * Never a rescale, never `annual`.
 */
import { currentFile, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Core from "@alchemy.run/test/Core";
import * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as BetterStack from "../../../src/index.ts";
import * as Cloud from "../../../src/sdk/services/cloud.ts";
import { enabled, mode, name, providers, sdk } from "../../support/index.ts";
import {
  checkNoStrayInstance,
  drainSnapshots,
  clickhouseQuery,
  type DataContext,
  eventually,
  guardedDeploy,
  instanceInState,
  ledgerFileFor,
  PHASE_TIMEOUT,
  planActions,
  readLedger,
  requestedPhase,
  tlsHandshake,
  watching,
  type DataPhase,
} from "./data.ts";
import { stateSummary } from "./shared.ts";

const phase = requestedPhase();
const active = mode === "live" && enabled.cloudBillable && phase !== undefined;

const options: Core.MakeOptions = { providers: providers() };
const scratch = Core.scratchStack(options, "clickhouse", currentFile());
const { test } = Test.make({ ...options, state: scratch.state });

const listAll = <A>(stream: Stream.Stream<A, unknown, any>) =>
  sdk(Stream.runCollect(stream) as Effect.Effect<Iterable<A>, unknown, any>).pipe(
    Effect.map((items) => Array.from(items)),
  );

const ctx: DataContext = {
  scratch,
  engine: "clickhouse",
  instanceType: "BetterStack.Cloud.ClickHouse",
  instances: listAll(Cloud.listClickhouse.items({})).pipe(
    Effect.map((all) =>
      all.map((c) => ({ id: String(c.id), name: c.name ?? "", status: c.status ?? "" })),
    ),
    Effect.orDie,
  ),
};

const NAME = name("clickhouse");
const RENAMED = name("clickhouse-renamed");
const SNAPSHOT = name("clickhouse-snap");

/** The stack: `base`/`noop` deploy the first configuration, later phases the updated one. */
const stack = (updated: boolean, rotateCredentials?: string) =>
  Effect.gen(function* () {
    const clickhouse = yield* BetterStack.Cloud.ClickHouse("ClickHouse", {
      ...(rotateCredentials === undefined ? {} : { rotateCredentials }),
      name: updated ? RENAMED : NAME,
      type: "CH1",
      publicAccess: true,
      term: "monthly",
      timezone: updated ? "Europe/Prague" : "UTC",
      metadata: updated ? { suite: "l2data", round: "2" } : { suite: "l2data" },
    });
    const snapshot = yield* BetterStack.Cloud.ClickHouseSnapshot("Snapshot", {
      clickhouseId: clickhouse.id,
      name: SNAPSHOT,
    });
    const schedule = yield* BetterStack.Cloud.ClickHouseScheduledSnapshot("Schedule", {
      clickhouseId: clickhouse.id,
      frequency: updated ? "weekly" : "daily",
    });
    return { clickhouse, snapshot, schedule };
  });

const getClickHouse = (id: string) =>
  sdk(Cloud.getClickhouse({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

const userMetadata = (metadata: Record<string, unknown> | undefined) => {
  const { alchemy: _, ...rest } = metadata ?? {};
  return rest;
};

const printable = (attrs: Record<string, unknown>) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(attrs).map(([k, v]) => [
        k,
        Redacted.isRedacted(v) ? "<redacted>" : k === "caCertificate" ? "<pem>" : v,
      ]),
    ),
  );

/** `SELECT 1` (and the time zone) over the public HTTPS URL; a TLS handshake on the native TLS port. */
const talk = (clickhouse: BetterStack.Cloud.ClickHouseAttributes, timezone: string) =>
  Effect.gen(function* () {
    expect(clickhouse.publicHttpsUrl).toBeDefined();
    expect(clickhouse.password).toBeDefined();
    const query = (sql: string, database?: string) =>
      clickhouseQuery({
        url: clickhouse.publicHttpsUrl!,
        user: clickhouse.user ?? "admin",
        password: Redacted.value(clickhouse.password!),
        ca: clickhouse.caCertificate,
        sql,
        database,
      });
    const run = (sql: string, database?: string) => eventually(query(sql, database));
    const started = Date.now();
    expect(yield* run("SELECT 1")).toEqual("1");
    // The server's time zone follows the instance's `timezone` (waited on: a change may
    // reach the server some time after the API answers it).
    const zone = yield* eventually(
      query("SELECT timezone()").pipe(
        Effect.tap((tz) => Effect.logInfo(`[clickhouse] timezone(): ${tz}`)),
        Effect.filterOrFail(
          (tz) => tz === timezone,
          (tz) => new Error(`timezone() is ${tz}, expected ${timezone}`),
        ),
      ),
    );
    yield* Effect.logInfo(
      `[clickhouse] timezone() = ${zone} after ${Math.round((Date.now() - started) / 1000)} s`,
    );
    // Without `?database=` the HTTP interface lands in ClickHouse's `default`
    // database (observed live); the credentials' `database` exists and is selectable.
    yield* Effect.logInfo(
      `[clickhouse] currentDatabase(): ${yield* run("SELECT currentDatabase()")}`,
    );
    yield* Effect.logInfo(
      `[clickhouse] databases: ${yield* run("SELECT groupArray(name) FROM system.databases")}`,
    );
    expect(clickhouse.database).toBeDefined();
    expect(yield* run("SELECT currentDatabase()", clickhouse.database)).toEqual(
      clickhouse.database,
    );
    const nativeTls = clickhouse.endpoint?.ports?.nativeTls;
    if (clickhouse.publicHost !== undefined && nativeTls !== undefined) {
      const hello = yield* eventually(
        tlsHandshake(clickhouse.publicHost, nativeTls, clickhouse.caCertificate),
      );
      expect(hello.authorized).toBe(true);
    }
    yield* Effect.logInfo(`[clickhouse] HTTPS ${clickhouse.publicHttpsUrl} SELECT 1 ok`);
  });

const checkInstance = (clickhouse: BetterStack.Cloud.ClickHouseAttributes, updated: boolean) =>
  Effect.gen(function* () {
    const live = (yield* getClickHouse(clickhouse.id))!;
    yield* Effect.logInfo(`[clickhouse] API: ${JSON.stringify(live)}`);
    yield* Effect.logInfo(`[clickhouse] attributes: ${printable(clickhouse as never)}`);
    expect(live.status).toEqual("running");
    expect(live.name).toEqual(updated ? RENAMED : NAME);
    expect(live.type).toEqual("CH1");
    expect(live.publicAccess).toEqual(true);
    expect(live.timezone).toEqual(updated ? "Europe/Prague" : "UTC");
    expect(userMetadata(live.metadata as never)).toEqual(
      updated ? { suite: "l2data", round: "2" } : { suite: "l2data" },
    );
    expect(clickhouse.name).toEqual(live.name);
    expect(clickhouse.timezone).toEqual(live.timezone);
    expect(clickhouse.engineVersion).toEqual(live.engineVersion);
    expect(clickhouse.host).toEqual(live.endpoint?.hostname || undefined);
    expect(clickhouse.publicHost).toEqual(live.endpoint?.publicHostname || undefined);
    return live;
  });

const program = (phase: DataPhase) =>
  Effect.gen(function* () {
    switch (phase) {
      case "base": {
        const row = yield* checkNoStrayInstance(ctx, NAME);
        const observe = ctx.instances.pipe(
          Effect.map((all) => all.find((c) => c.name === NAME)?.status),
        );
        const { result, transitions } = yield* watching(
          "clickhouse",
          observe,
          guardedDeploy(ctx, phase, stack(false), row === undefined),
        );
        const { clickhouse, snapshot, schedule } = result.deployed;
        yield* Effect.logInfo(`[clickhouse] statuses: ${transitions.join(" → ")}`);
        yield* checkInstance(clickhouse, false);
        yield* talk(clickhouse, "UTC");
        const snap = yield* sdk(Cloud.getFlatClickhouseSnapshot({ id: snapshot.id }));
        yield* Effect.logInfo(`[clickhouse] snapshot API: ${JSON.stringify(snap)}`);
        expect(snap.status).toEqual("available");
        expect(String(snap.clickhouseId)).toEqual(clickhouse.id);
        expect(snapshot.name).toEqual(SNAPSHOT);
        const sched = yield* sdk(
          Cloud.getClickhouseScheduledSnapshot({ clickhouseId: clickhouse.id, id: schedule.id }),
        );
        yield* Effect.logInfo(`[clickhouse] schedule API: ${JSON.stringify(sched)}`);
        expect(sched.frequency).toEqual("daily");
        return;
      }
      case "noop": {
        const before = yield* instanceInState(ctx);
        expect(before).toBeDefined();
        const live = (yield* getClickHouse(String(before!.id)))!;
        const actions = yield* planActions(ctx, stack(false));
        expect(actions).toEqual({ ClickHouse: "noop", Snapshot: "noop", Schedule: "noop" });
        const { deployed } = yield* guardedDeploy(ctx, phase, stack(false));
        const after = (yield* getClickHouse(deployed.clickhouse.id))!;
        expect(after.updatedAt).toEqual(live.updatedAt);
        return;
      }
      case "update": {
        const { deployed, actions } = yield* guardedDeploy(ctx, phase, stack(true));
        // A re-run of the phase (after a fix) plans no change.
        const rerun = actions.ClickHouse === "noop";
        expect(actions).toEqual(
          rerun
            ? { ClickHouse: "noop", Snapshot: "noop", Schedule: "noop" }
            : { ClickHouse: "update", Snapshot: "noop", Schedule: "update" },
        );
        yield* checkInstance(deployed.clickhouse, true);
        const sched = yield* sdk(
          Cloud.getClickhouseScheduledSnapshot({
            clickhouseId: deployed.clickhouse.id,
            id: deployed.schedule.id,
          }),
        );
        expect(sched.frequency).toEqual("weekly");
        yield* talk(deployed.clickhouse, "Europe/Prague");
        return;
      }
      case "lookup": {
        const { deployed } = yield* guardedDeploy(ctx, phase, stack(true));
        const { clickhouse, snapshot, schedule } = deployed;
        const provider = yield* Provider.findProvider(BetterStack.Cloud.ClickHouse);
        const byId = yield* provider.lookup!({ id: clickhouse.id });
        expect(byId?.name).toEqual(RENAMED);
        expect(byId?.publicHttpsUrl).toEqual(clickhouse.publicHttpsUrl);
        expect(byId?.password).toBeDefined();
        expect((yield* provider.lookup!({ name: RENAMED }))?.id).toEqual(clickhouse.id);
        expect(yield* provider.lookup!({ name: name("clickhouse-absent") })).toBeUndefined();
        expect((yield* provider.list!()).map((c) => c.id)).toContain(clickhouse.id);
        const snaps = yield* Provider.findProvider(BetterStack.Cloud.ClickHouseSnapshot);
        expect((yield* snaps.lookup!({ id: snapshot.id }))?.name).toEqual(SNAPSHOT);
        expect((yield* snaps.lookup!({ name: SNAPSHOT, clickhouseId: clickhouse.id }))?.id).toEqual(
          snapshot.id,
        );
        expect((yield* snaps.list!()).map((s) => s.id)).toContain(snapshot.id);
        const schedules = yield* Provider.findProvider(
          BetterStack.Cloud.ClickHouseScheduledSnapshot,
        );
        expect(
          (yield* schedules.lookup!({ clickhouseId: clickhouse.id, id: schedule.id }))?.frequency,
        ).toEqual("weekly");
        expect((yield* schedules.list!()).map((s) => s.id)).toContain(schedule.id);
        return;
      }
      case "drift": {
        const { deployed } = yield* guardedDeploy(ctx, phase, stack(true));
        const { clickhouse, schedule } = deployed;
        // Out of band: the name and the schedule's frequency.
        yield* sdk(Cloud.updateClickhouse({ id: clickhouse.id, name: name("clickhouse-oob") }));
        yield* sdk(
          Cloud.updateClickhouseScheduledSnapshot({
            clickhouseId: clickhouse.id,
            id: schedule.id,
            frequency: "monthly",
          }),
        );
        expect((yield* getClickHouse(clickhouse.id))?.name).toEqual(name("clickhouse-oob"));
        expect(yield* planActions(ctx, stack(true))).toEqual({
          ClickHouse: "noop",
          Snapshot: "noop",
          Schedule: "noop",
        });
        const meta = { name: scratch.name, stage: scratch.stage };
        const detected = yield* Drift.detect(meta).pipe(Effect.provide(scratch.state));
        yield* Effect.logInfo(
          `[clickhouse] drift detect: ${JSON.stringify(Object.values(detected.resources).map((r) => [r.fqn, r.action, r.reason]))}`,
        );
        expect(detected.resources.ClickHouse?.action).toEqual("drifted");
        expect(detected.resources.Schedule?.action).toEqual("drifted");
        expect(detected.resources.Snapshot?.action).toEqual("unchanged");
        const repaired = yield* Drift.repair(meta).pipe(Effect.provide(scratch.state));
        expect(repaired.resources.ClickHouse?.action).toEqual("repaired");
        expect(repaired.resources.Schedule?.action).toEqual("repaired");
        expect((yield* getClickHouse(clickhouse.id))?.name).toEqual(RENAMED);
        expect(
          (yield* sdk(
            Cloud.getClickhouseScheduledSnapshot({ clickhouseId: clickhouse.id, id: schedule.id }),
          )).frequency,
        ).toEqual("weekly");
        const again = yield* Drift.detect(meta).pipe(Effect.provide(scratch.state));
        expect(
          Object.values(again.resources)
            .filter((r) => r.action !== "unchanged")
            .map((r) => [r.fqn, r.action]),
        ).toEqual([]);
        return;
      }
      case "rotate": {
        const row = yield* instanceInState(ctx);
        const reveal = (v: unknown) => (Redacted.isRedacted(v) ? Redacted.value(v) : v);
        const before = yield* sdk(Cloud.credentialsClickhouse({ id: String(row!.id) }));
        const { deployed, actions } = yield* guardedDeploy(ctx, phase, stack(true, "r1"));
        yield* Effect.logInfo(`[clickhouse] rotate actions: ${JSON.stringify(actions)}`);
        if (actions.ClickHouse === "update") {
          expect(reveal(deployed.clickhouse.password)).not.toEqual(reveal(before.password));
        }
        const now = yield* sdk(Cloud.credentialsClickhouse({ id: String(row!.id) }));
        expect(reveal(deployed.clickhouse.password)).toEqual(reveal(now.password));
        yield* Effect.logInfo(
          `[clickhouse] rotatingUntil: ${deployed.clickhouse.rotatingUntil} (API ${now.rotatingUntil})`,
        );
        const started = Date.now();
        yield* talk(deployed.clickhouse, "Europe/Prague");
        yield* Effect.logInfo(
          `[clickhouse] new password accepted after ${Math.round((Date.now() - started) / 1000)} s`,
        );
        expect(yield* planActions(ctx, stack(true, "r1"))).toEqual({
          ClickHouse: "noop",
          Snapshot: "noop",
          Schedule: "noop",
        });
        return;
      }
      case "destroy": {
        const row = yield* instanceInState(ctx);
        const id = row === undefined ? undefined : String(row.id);
        const started = Date.now();
        yield* scratch.destroy();
        yield* Effect.logInfo(
          `[clickhouse] destroyed in ${Math.round((Date.now() - started) / 1000)} s`,
        );
        if (id !== undefined) {
          const gone = yield* getClickHouse(id);
          yield* Effect.logInfo(`[clickhouse] after destroy: ${JSON.stringify(gone ?? null)}`);
          expect(gone === undefined || gone.status === "destroyed").toBe(true);
          const snapshotsOf = listAll(Cloud.listFlatClickhouseSnapshot.items({ clickhouseId: id }));
          // The stack's own snapshot went with the stack; what the schedule took is left.
          const left = (yield* snapshotsOf)
            .filter((s) => s.status !== "deleting")
            .map((s) => ({ id: String(s.id), name: s.name, type: s.snapshotType }));
          yield* Effect.logInfo(`[clickhouse] snapshots of ${id} left: ${JSON.stringify(left)}`);
          expect(left.filter((s) => s.type !== "scheduled")).toEqual([]);
          yield* drainSnapshots("clickhouse", snapshotsOf, (snapshotId) =>
            sdk(Cloud.deleteFlatClickhouseSnapshot({ id: snapshotId })),
          );
        }
        expect(yield* stateSummary(scratch)).toEqual([]);
        const named = (yield* ctx.instances).filter(
          (c) => c.name.startsWith(name("clickhouse")) && c.status !== "destroyed",
        );
        expect(named).toEqual([]);
        return;
      }
      case "status": {
        console.log(
          JSON.stringify(
            {
              stack: scratch.name,
              stage: scratch.stage,
              ledger: readLedger(ledgerFileFor(ctx.engine, scratch.stage)),
              state: yield* stateSummary(scratch),
              account: yield* ctx.instances,
              snapshots: (yield* listAll(Cloud.listFlatClickhouseSnapshot.items({}))).map((s) => ({
                id: String(s.id),
                name: s.name,
                status: s.status,
                clickhouseId: s.clickhouseId,
              })),
            },
            null,
            2,
          ),
        );
        return;
      }
    }
  });

test.skipIf(!active)(
  `clickhouse phase: ${phase ?? "(BETTERSTACK_TEST_DATA_PHASE unset)"}`,
  Core.withProviders(program(phase ?? "status"), options, scratch.name),
  { tags: ["provider:betterstack:cloud", "live"], timeout: PHASE_TIMEOUT[phase ?? "status"] },
);
