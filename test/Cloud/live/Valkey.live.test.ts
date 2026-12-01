/**
 * ONE live `VK1` Valkey instance (no replica), with a `Cloud.ValkeySnapshot`
 * and a `Cloud.ValkeyScheduledSnapshot` on it, taken through create, a real
 * TLS connection (`AUTH`, `PING`, `SET`, `GET`), an unchanged redeploy, in-place
 * updates, lookup, drift and destroy — one phase per invocation, resumable
 * (see `./data.ts` for the guard rails and the run loop):
 *
 * ```sh
 * for phase in base noop update lookup drift rotate destroy; do
 *   BETTERSTACK_TEST_DATA_PHASE=$phase BETTERSTACK_TEST_CLOUD=1 BETTERSTACK_TEST_CLOUD_BILLABLE=1 \
 *     bun run test:live test/Cloud/live/Valkey.live.test.ts || break
 * done
 * ```
 *
 * Skipped unless live, `BETTERSTACK_TEST_CLOUD_BILLABLE=1` and a phase is set.
 * Never a rescale, never a replica, never `annual`.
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
  type DataContext,
  eventually,
  guardedDeploy,
  instanceInState,
  ledgerFileFor,
  PHASE_TIMEOUT,
  planActions,
  readLedger,
  requestedPhase,
  valkeyOverTls,
  watching,
  type DataPhase,
} from "./data.ts";
import { stateSummary } from "./shared.ts";

const phase = requestedPhase();
const active = mode === "live" && enabled.cloudBillable && phase !== undefined;

const options: Core.MakeOptions = { providers: providers() };
const scratch = Core.scratchStack(options, "valkey", currentFile());
const { test } = Test.make({ ...options, state: scratch.state });

const listAll = <A>(stream: Stream.Stream<A, unknown, any>) =>
  sdk(Stream.runCollect(stream) as Effect.Effect<Iterable<A>, unknown, any>).pipe(
    Effect.map((items) => Array.from(items)),
  );

const ctx: DataContext = {
  scratch,
  engine: "valkey",
  instanceType: "BetterStack.Cloud.Valkey",
  instances: listAll(Cloud.listValkey.items({})).pipe(
    Effect.map((all) =>
      all.map((v) => ({ id: String(v.id), name: v.name ?? "", status: v.status ?? "" })),
    ),
    Effect.orDie,
  ),
};

const NAME = name("valkey");
const RENAMED = name("valkey-renamed");
const SNAPSHOT = name("valkey-snap");

/** The stack: `base`/`noop` deploy the first configuration, later phases the updated one. */
const stack = (updated: boolean, rotateCredentials?: string) =>
  Effect.gen(function* () {
    const valkey = yield* BetterStack.Cloud.Valkey("Valkey", {
      ...(rotateCredentials === undefined ? {} : { rotateCredentials }),
      name: updated ? RENAMED : NAME,
      type: "VK1",
      replicaCount: 0,
      persistence: "rdb",
      evictionPolicy: updated ? "allkeys-lru" : "noeviction",
      publicAccess: true,
      term: "monthly",
      metadata: updated ? { suite: "l2data", round: "2" } : { suite: "l2data" },
    });
    const snapshot = yield* BetterStack.Cloud.ValkeySnapshot("Snapshot", {
      valkeyId: valkey.id,
      name: SNAPSHOT,
    });
    const schedule = yield* BetterStack.Cloud.ValkeyScheduledSnapshot("Schedule", {
      valkeyId: valkey.id,
      frequency: updated ? "weekly" : "daily",
    });
    return { valkey, snapshot, schedule };
  });

const getValkey = (id: string) =>
  sdk(Cloud.getValkey({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/** The user's metadata (the `alchemy` ownership marker left out). */
const userMetadata = (metadata: Record<string, unknown> | undefined) => {
  const { alchemy: _, ...rest } = metadata ?? {};
  return rest;
};

/** The attributes without secrets, for the log. */
const printable = (attrs: Record<string, unknown>) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(attrs).map(([k, v]) => [
        k,
        Redacted.isRedacted(v) ? "<redacted>" : k === "caCertificate" ? "<pem>" : v,
      ]),
    ),
  );

/** AUTH, PING, SET, GET over the public TLS endpoint with the attributes' token and CA. */
const talk = (valkey: BetterStack.Cloud.ValkeyAttributes, value: string) =>
  Effect.gen(function* () {
    expect(valkey.publicHost).toBeDefined();
    expect(valkey.tlsPort).toBeDefined();
    expect(valkey.authToken).toBeDefined();
    const expected = ["+OK", "+PONG", "+OK", value];
    const started = Date.now();
    const replies = yield* eventually(
      valkeyOverTls({
        host: valkey.publicHost!,
        port: valkey.tlsPort!,
        ca: valkey.caCertificate,
        commands: [
          ["AUTH", valkey.user ?? "default", Redacted.value(valkey.authToken!)],
          ["PING"],
          ["SET", "l2data", value],
          ["GET", "l2data"],
        ],
      }).pipe(
        Effect.tap((got) => Effect.logInfo(`[valkey] replies: ${JSON.stringify(got[0])}`)),
        Effect.filterOrFail(
          (got) => JSON.stringify(got) === JSON.stringify(expected),
          (got) => new Error(`unexpected replies ${JSON.stringify(got)}`),
        ),
      ),
    );
    yield* Effect.logInfo(
      `[valkey] authenticated after ${Math.round((Date.now() - started) / 1000)} s`,
    );
    expect(replies).toEqual(expected);
    yield* Effect.logInfo(`[valkey] TLS ${valkey.publicHost}:${valkey.tlsPort} replies ok`);
  });

/** What the API returns for the instance agrees with the attributes and the config. */
const checkInstance = (valkey: BetterStack.Cloud.ValkeyAttributes, updated: boolean) =>
  Effect.gen(function* () {
    const live = (yield* getValkey(valkey.id))!;
    yield* Effect.logInfo(`[valkey] API: ${JSON.stringify(live)}`);
    yield* Effect.logInfo(`[valkey] attributes: ${printable(valkey as never)}`);
    expect(live.status).toEqual("running");
    expect(live.name).toEqual(updated ? RENAMED : NAME);
    expect(live.type).toEqual("VK1");
    expect(live.replicaCount).toEqual(0);
    expect(live.persistence).toEqual("rdb");
    expect(live.evictionPolicy).toEqual(updated ? "allkeys-lru" : "noeviction");
    expect(live.publicAccess).toEqual(true);
    expect(userMetadata(live.metadata as never)).toEqual(
      updated ? { suite: "l2data", round: "2" } : { suite: "l2data" },
    );
    // The attributes are the API's view plus the connection details.
    expect(valkey.name).toEqual(live.name);
    expect(valkey.evictionPolicy).toEqual(live.evictionPolicy);
    expect(valkey.engineVersion).toEqual(live.engineVersion);
    expect(valkey.host).toEqual(live.endpoint?.hostname);
    expect(valkey.publicHost).toEqual(live.endpoint?.publicHostname ?? undefined);
    expect(valkey.tlsPort).toEqual(live.endpoint?.tlsPort ?? undefined);
    return live;
  });

const program = (phase: DataPhase) =>
  Effect.gen(function* () {
    switch (phase) {
      case "base": {
        const row = yield* checkNoStrayInstance(ctx, NAME);
        const observe = ctx.instances.pipe(
          Effect.map((all) => all.find((v) => v.name === NAME)?.status),
        );
        const { result, transitions } = yield* watching(
          "valkey",
          observe,
          guardedDeploy(ctx, phase, stack(false), row === undefined),
        );
        const { valkey, snapshot, schedule } = result.deployed;
        yield* Effect.logInfo(`[valkey] statuses: ${transitions.join(" → ")}`);
        yield* checkInstance(valkey, false);
        yield* talk(valkey, "base");
        // The snapshot: available, of this instance, read back by id.
        const snap = yield* sdk(Cloud.getFlatValkeySnapshot({ id: snapshot.id }));
        yield* Effect.logInfo(`[valkey] snapshot API: ${JSON.stringify(snap)}`);
        expect(snap.status).toEqual("available");
        expect(String(snap.valkeyId)).toEqual(valkey.id);
        expect(snapshot.name).toEqual(SNAPSHOT);
        // The schedule, read back under the instance.
        const sched = yield* sdk(
          Cloud.getValkeyScheduledSnapshot({ valkeyId: valkey.id, id: schedule.id }),
        );
        yield* Effect.logInfo(`[valkey] schedule API: ${JSON.stringify(sched)}`);
        expect(sched.frequency).toEqual("daily");
        return;
      }
      case "noop": {
        const before = yield* instanceInState(ctx);
        expect(before).toBeDefined();
        const live = (yield* getValkey(String(before!.id)))!;
        const actions = yield* planActions(ctx, stack(false));
        expect(actions).toEqual({ Valkey: "noop", Snapshot: "noop", Schedule: "noop" });
        const { deployed } = yield* guardedDeploy(ctx, phase, stack(false));
        const after = (yield* getValkey(deployed.valkey.id))!;
        // No write: the instance wasn't touched.
        expect(after.updatedAt).toEqual(live.updatedAt);
        return;
      }
      case "update": {
        const { deployed, actions } = yield* guardedDeploy(ctx, phase, stack(true));
        expect(actions.Valkey).toEqual("update");
        expect(actions.Schedule).toEqual("update");
        expect(actions.Snapshot).toEqual("noop");
        yield* checkInstance(deployed.valkey, true);
        const sched = yield* sdk(
          Cloud.getValkeyScheduledSnapshot({
            valkeyId: deployed.valkey.id,
            id: deployed.schedule.id,
          }),
        );
        expect(sched.frequency).toEqual("weekly");
        expect(deployed.schedule.frequency).toEqual("weekly");
        yield* talk(deployed.valkey, "update");
        return;
      }
      case "lookup": {
        const { deployed } = yield* guardedDeploy(ctx, phase, stack(true));
        const { valkey, snapshot, schedule } = deployed;
        const provider = yield* Provider.findProvider(BetterStack.Cloud.Valkey);
        const byId = yield* provider.lookup!({ id: valkey.id });
        expect(byId?.name).toEqual(RENAMED);
        expect(byId?.publicHost).toEqual(valkey.publicHost);
        expect(byId?.authToken).toBeDefined();
        const byName = yield* provider.lookup!({ name: RENAMED });
        expect(byName?.id).toEqual(valkey.id);
        expect(yield* provider.lookup!({ name: name("valkey-absent") })).toBeUndefined();
        expect((yield* provider.list!()).map((v) => v.id)).toContain(valkey.id);
        const snaps = yield* Provider.findProvider(BetterStack.Cloud.ValkeySnapshot);
        expect((yield* snaps.lookup!({ id: snapshot.id }))?.name).toEqual(SNAPSHOT);
        expect((yield* snaps.lookup!({ name: SNAPSHOT, valkeyId: valkey.id }))?.id).toEqual(
          snapshot.id,
        );
        expect((yield* snaps.list!()).map((s) => s.id)).toContain(snapshot.id);
        const schedules = yield* Provider.findProvider(BetterStack.Cloud.ValkeyScheduledSnapshot);
        expect(
          (yield* schedules.lookup!({ valkeyId: valkey.id, id: schedule.id }))?.frequency,
        ).toEqual("weekly");
        expect((yield* schedules.list!()).map((s) => s.id)).toContain(schedule.id);
        return;
      }
      case "drift": {
        const { deployed } = yield* guardedDeploy(ctx, phase, stack(true));
        const { valkey, schedule } = deployed;
        // Out of band: the eviction policy and the schedule's frequency.
        yield* sdk(Cloud.updateValkey({ id: valkey.id, evictionPolicy: "volatile-lru" }));
        yield* sdk(
          Cloud.updateValkeyScheduledSnapshot({
            valkeyId: valkey.id,
            id: schedule.id,
            frequency: "monthly",
          }),
        );
        expect((yield* getValkey(valkey.id))?.evictionPolicy).toEqual("volatile-lru");
        // An unchanged deploy doesn't notice.
        expect(yield* planActions(ctx, stack(true))).toEqual({
          Valkey: "noop",
          Snapshot: "noop",
          Schedule: "noop",
        });
        const meta = { name: scratch.name, stage: scratch.stage };
        const detected = yield* Drift.detect(meta).pipe(Effect.provide(scratch.state));
        yield* Effect.logInfo(
          `[valkey] drift detect: ${JSON.stringify(Object.values(detected.resources).map((r) => [r.fqn, r.action, r.reason]))}`,
        );
        expect(detected.resources.Valkey?.action).toEqual("drifted");
        expect(detected.resources.Schedule?.action).toEqual("drifted");
        expect(detected.resources.Snapshot?.action).toEqual("unchanged");
        const repaired = yield* Drift.repair(meta).pipe(Effect.provide(scratch.state));
        expect(repaired.resources.Valkey?.action).toEqual("repaired");
        expect(repaired.resources.Schedule?.action).toEqual("repaired");
        expect((yield* getValkey(valkey.id))?.evictionPolicy).toEqual("allkeys-lru");
        expect(
          (yield* sdk(Cloud.getValkeyScheduledSnapshot({ valkeyId: valkey.id, id: schedule.id })))
            .frequency,
        ).toEqual("weekly");
        // After the repair, the state agrees with the API: detect finds nothing.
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
        const before = yield* sdk(Cloud.credentialsValkey({ id: String(row!.id) }));
        const { deployed, actions } = yield* guardedDeploy(ctx, phase, stack(true, "r1"));
        yield* Effect.logInfo(`[valkey] rotate actions: ${JSON.stringify(actions)}`);
        if (actions.Valkey === "update") {
          expect(reveal(deployed.valkey.authToken)).not.toEqual(reveal(before.authToken));
        }
        // The attributes hold what the credentials endpoint now answers.
        const now = yield* sdk(Cloud.credentialsValkey({ id: String(row!.id) }));
        yield* Effect.logInfo(
          `[valkey] stored token = API token: ${reveal(deployed.valkey.authToken) === reveal(now.authToken)}; rotatingUntil: ${deployed.valkey.rotatingUntil} (API ${now.rotatingUntil})`,
        );
        expect(reveal(deployed.valkey.authToken)).toEqual(reveal(now.authToken));
        yield* talk(deployed.valkey, "rotated");
        // The same value again never rotates.
        expect(yield* planActions(ctx, stack(true, "r1"))).toEqual({
          Valkey: "noop",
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
          `[valkey] destroyed in ${Math.round((Date.now() - started) / 1000)} s`,
        );
        if (id !== undefined) {
          const gone = yield* getValkey(id);
          yield* Effect.logInfo(`[valkey] after destroy: ${JSON.stringify(gone ?? null)}`);
          expect(gone === undefined || gone.status === "destroyed").toBe(true);
          const snapshotsOf = listAll(Cloud.listFlatValkeySnapshot.items({ valkeyId: id }));
          // The stack's own snapshot went with the stack; what the schedule took is left.
          const left = (yield* snapshotsOf)
            .filter((s) => s.status !== "deleting")
            .map((s) => ({ id: String(s.id), name: s.name, type: s.snapshotType }));
          yield* Effect.logInfo(`[valkey] snapshots of ${id} left: ${JSON.stringify(left)}`);
          expect(left.filter((s) => s.type !== "scheduled")).toEqual([]);
          yield* drainSnapshots("valkey", snapshotsOf, (snapshotId) =>
            sdk(Cloud.deleteFlatValkeySnapshot({ id: snapshotId })),
          );
        }
        expect(yield* stateSummary(scratch)).toEqual([]);
        const named = (yield* ctx.instances).filter(
          (v) => v.name.startsWith(name("valkey")) && v.status !== "destroyed",
        );
        expect(named).toEqual([]);
        return;
      }
      case "status": {
        const text = JSON.stringify(
          {
            stack: scratch.name,
            stage: scratch.stage,
            ledger: readLedger(ledgerFileFor(ctx.engine, scratch.stage)),
            state: yield* stateSummary(scratch),
            account: yield* ctx.instances,
            snapshots: (yield* listAll(Cloud.listFlatValkeySnapshot.items({}))).map((s) => ({
              id: String(s.id),
              name: s.name,
              status: s.status,
              valkeyId: s.valkeyId,
            })),
          },
          null,
          2,
        );
        console.log(text);
        return;
      }
    }
  });

test.skipIf(!active)(
  `valkey phase: ${phase ?? "(BETTERSTACK_TEST_DATA_PHASE unset)"}`,
  Core.withProviders(program(phase ?? "status"), options, scratch.name),
  { tags: ["provider:betterstack:cloud", "live"], timeout: PHASE_TIMEOUT[phase ?? "status"] },
);
