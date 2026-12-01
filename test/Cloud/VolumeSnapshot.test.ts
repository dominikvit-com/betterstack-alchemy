/**
 * `Cloud.VolumeSnapshot` offline: a snapshot needs a volume (on a server) and
 * bills by the volume's size, so the whole suite runs against the mock with
 * seeded volumes (the live budget is one server, whose suite is
 * `test/Cloud/live/`). Every wait polls every few milliseconds.
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { enabled, forFile, isolated, mock, mode, name, providers, sdk } from "../support/index.ts";

const waits = Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } });
const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });
const adopting = Test.make({ providers: providers().pipe(Layer.provide(waits)), adopt: true });
/** Accounts of their own for the tests that inject answers into every snapshot read. */
const failing = isolated("failing");
const failingTest = Test.make({ providers: failing.providers().pipe(Layer.provide(waits)) }).test;
const slow = isolated("slow");
const slowTest = Test.make({ providers: slow.providers().pipe(Layer.provide(waits)) }).test;

const options = { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 };
// Offline only (seeded volumes); live it would also need BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(mode !== "offline" || !enabled.cloudBillable);

const here = forFile(import.meta.path);

/**
 * Run `effect` while the mock's pending snapshots (of `account`) turn `available`.
 *
 * FIXME(spec): `spec/manual/cloud.json` has no `x-wait` on `create_volume_snapshot` (the
 * reference says "A new snapshot is ready when it's `available`"), so the mock answers it without a status forever. With the wait in
 * the spec the mock settles it by itself and this goes away.
 */
const settling = <A, E, R>(effect: Effect.Effect<A, E, R>, account = here.mock) =>
  Effect.gen(function* () {
    const settle = Effect.sync(() => {
      for (const record of account.all("cloud", "Cloud.VolumeSnapshot")) {
        if (!record.deleted && [undefined, "pending"].includes(record.attributes.status as never)) {
          account.update("cloud", "Cloud.VolumeSnapshot", record.id, {
            status: "available",
            size_bytes: 10_737_418_240,
            size_gb: 10,
          });
        }
      }
    });
    const fiber = yield* Effect.forkChild(
      Effect.forever(Effect.andThen(settle, Effect.sleep("5 millis"))),
    );
    return yield* Effect.ensuring(effect, Fiber.interrupt(fiber));
  });

const seedVolume = (label: string, account = mock) =>
  account.seed("cloud", "volume", {
    name: name(label),
    status: "attached",
    size_gb: 10,
    team_id: "t1",
  }).id;

/** The snapshot, or `undefined` once it is gone (404 or `deleting`). */
const getSnapshot = (id: string) =>
  sdk(Cloud.getVolumeSnapshot({ id })).pipe(
    Effect.map((snapshot) => (snapshot.status === "deleting" ? undefined : snapshot)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

const writes = () => mock.requests().filter((r) => r.method !== "GET").length;

const snapshotOf = (props: BetterStack.Cloud.VolumeSnapshotProps) =>
  BetterStack.Cloud.VolumeSnapshot("Snapshot", props);

run(
  "create (waited until available), no-op, rename and retag in place, replace, list, lookup and delete",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        const volume = seedVolume("volume-snapshot-src-a");
        const other = seedVolume("volume-snapshot-src-b");
        const snapName = name("volume-snapshot-main");
        const props = { volumeId: volume, name: snapName, metadata: { role: "web" } };

        const created = yield* stack.deploy(snapshotOf(props));
        expect(created.id).toEqual(expect.any(String));
        expect(created.volumeId).toEqual(volume);
        expect(created.status).toEqual("available");
        expect(created.metadata).toEqual({ role: "web" });
        expect((yield* getSnapshot(created.id))?.name).toEqual(snapName);
        const [create] = mock.requests({ operationId: "create_volume_snapshot" });
        const body = create!.body as { volume_id: string; metadata: Record<string, string> };
        expect(body.volume_id).toEqual(volume);
        expect(body.metadata.alchemy).toContain("/Snapshot#");

        // No-op redeploy: no write reaches the API
        const before = writes();
        yield* stack.deploy(snapshotOf(props));
        expect(writes()).toEqual(before);

        // Rename and retag in place (the marker stays)
        const mark = mock.mark();
        const renamed = yield* stack.deploy(
          snapshotOf({ ...props, name: `${snapName}-2`, metadata: { role: "api" } }),
        );
        expect(renamed.id).toEqual(created.id);
        expect(mock.requests({ since: mark, writes: true }).map((r) => r.operationId)).toEqual([
          "update_volume_snapshot",
        ]);
        const live = yield* getSnapshot(created.id);
        expect(live?.name).toEqual(`${snapName}-2`);
        expect((live?.metadata as Record<string, string> | undefined)?.role).toEqual("api");
        expect((live?.metadata as Record<string, string> | undefined)?.alchemy).toContain(
          "/Snapshot#",
        );
        expect(renamed.metadata).toEqual({ role: "api" });

        // Another volume: a new snapshot, the old one deleted
        const moved = yield* stack.deploy(
          snapshotOf({
            ...props,
            volumeId: other,
            name: `${snapName}-2`,
            metadata: { role: "api" },
          }),
        );
        expect(moved.id).not.toEqual(created.id);
        expect(moved.volumeId).toEqual(other);
        expect(yield* getSnapshot(created.id)).toBeUndefined();

        // list (Alchemy-created only: a scheduled snapshot without the marker isn't listed)
        const scheduled = mock.seed("cloud", "Cloud.VolumeSnapshot", {
          name: name("volume-snapshot-scheduled"),
          volume_id: other,
          snapshot_type: "scheduled",
          status: "available",
        }).id;
        const provider = yield* Provider.findProvider(BetterStack.Cloud.VolumeSnapshot);
        const listed = (yield* provider.list()).map((item) => item.id);
        expect(listed).toContain(moved.id);
        expect(listed).not.toContain(scheduled);

        // lookup by id, by name, by name of one volume
        expect((yield* provider.lookup!({ id: moved.id }))?.name).toEqual(`${snapName}-2`);
        expect((yield* provider.lookup!({ name: `${snapName}-2` }))?.id).toEqual(moved.id);
        expect((yield* provider.lookup!({ name: `${snapName}-2`, volumeId: other }))?.id).toEqual(
          moved.id,
        );
        expect(
          yield* provider.lookup!({ name: `${snapName}-2`, volumeId: volume }),
        ).toBeUndefined();

        // Delete
        yield* stack.destroy();
        expect(yield* getSnapshot(moved.id)).toBeUndefined();
      }),
    ),
  options,
);

run(
  "edited or deleted out of band: an unchanged deploy doesn't notice, drift repair converges",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        const props = {
          volumeId: seedVolume("volume-snapshot-src-oob"),
          name: name("volume-snapshot-oob"),
        };
        const first = yield* stack.deploy(snapshotOf(props));
        const drift = { name: stack.name, stage: stack.stage };

        yield* sdk(Cloud.updateVolumeSnapshot({ id: first.id, name: `${props.name}-by-hand` }));
        yield* stack.deploy(snapshotOf(props));
        expect((yield* getSnapshot(first.id))?.name).toEqual(`${props.name}-by-hand`);
        const detected = yield* Drift.detect(drift).pipe(Effect.provide(stack.state));
        expect(detected.resources.Snapshot?.action).toEqual("drifted");
        const repaired = yield* Drift.repair(drift).pipe(Effect.provide(stack.state));
        expect(repaired.resources.Snapshot?.action).toEqual("repaired");
        expect((yield* getSnapshot(first.id))?.name).toEqual(props.name);

        yield* sdk(Cloud.deleteVolumeSnapshot({ id: first.id }));
        yield* stack.deploy(snapshotOf(props));
        expect(yield* getSnapshot(first.id)).toBeUndefined();
        const recreated = yield* Drift.repair(drift).pipe(Effect.provide(stack.state));
        expect(recreated.resources.Snapshot?.action).toEqual("recreated");
        const again = recreated.resources.Snapshot?.attr as { id: string };
        expect(again.id).not.toEqual(first.id);
        expect((yield* getSnapshot(again.id))?.status).toEqual("available");
        yield* stack.destroy();
        expect(yield* getSnapshot(again.id)).toBeUndefined();
      }),
    ),
  options,
);

run(
  "the snapshot outlives its volume; the attributes keep the volume it was taken from",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        const volume = seedVolume("volume-snapshot-src-gone");
        const props = { volumeId: volume, name: name("volume-snapshot-orphan") };
        const created = yield* stack.deploy(snapshotOf(props));
        yield* sdk(Cloud.deleteVolume({ id: volume }));
        // "The ID of the volume the snapshot was taken from, or `null` once that volume is deleted."
        mock.update("cloud", "Cloud.VolumeSnapshot", created.id, { volume_id: null });
        expect((yield* getSnapshot(created.id))?.status).toEqual("available");
        const drift = { name: stack.name, stage: stack.stage };
        const detected = yield* Drift.detect(drift).pipe(Effect.provide(stack.state));
        expect(detected.resources.Snapshot?.action).toEqual("unchanged");
        yield* stack.destroy();
        expect(yield* getSnapshot(created.id)).toBeUndefined();
      }),
    ),
  options,
);

adopting.test.provider.skipIf(mode !== "offline")(
  "an existing snapshot with the same name of the volume is adopted and converged",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        const volume = seedVolume("volume-snapshot-src-adopt");
        const snapName = name("volume-snapshot-adopt");
        const outside = yield* sdk(
          Cloud.createVolumeSnapshot({ volumeId: volume, name: snapName }),
        );
        const mark = mock.mark();
        const adopted = yield* stack.deploy(
          snapshotOf({ volumeId: volume, name: snapName, metadata: { role: "adopted" } }),
        );
        expect(adopted.id).toEqual(String(outside.id));
        expect(mock.requests({ operationId: "create_volume_snapshot", since: mark })).toEqual([]);
        // Converged: the tags (and this stack's marker) are written to it.
        const live = yield* getSnapshot(adopted.id);
        expect((live?.metadata as Record<string, string> | undefined)?.role).toEqual("adopted");
        yield* stack.destroy();
        expect(yield* getSnapshot(adopted.id)).toBeUndefined();
      }),
    ),
  options,
);

run(
  "a name lookup matching two snapshots fails with AmbiguousLookup",
  () =>
    Effect.gen(function* () {
      const twice = name("volume-snapshot-amb");
      for (let i = 0; i < 2; i++) {
        mock.seed("cloud", "Cloud.VolumeSnapshot", { name: twice, status: "available" });
      }
      const provider = yield* Provider.findProvider(BetterStack.Cloud.VolumeSnapshot);
      const error = yield* Effect.flip(provider.lookup!({ name: twice }));
      expect(error._tag).toEqual("AmbiguousLookup");
    }),
  options,
);

run(
  "a deleted volume can't be snapshotted: the typed error",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const volume = seedVolume("volume-snapshot-src-destroyed");
      mock.failNext(
        { operationId: "create_volume_snapshot" },
        {
          status: 409,
          body: { error: { code: "volume_destroyed", message: "The volume is deleted." } },
        },
      );
      const error = yield* Effect.flip(
        stack.deploy(snapshotOf({ volumeId: volume, name: name("volume-snapshot-destroyed") })),
      );
      expect(error._tag).toEqual("VolumeDestroyed");
      yield* stack.destroy();
    }),
  options,
);

run(
  "a volume busy with another change is retried; a snapshot still being taken delays its delete",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        const volume = seedVolume("volume-snapshot-src-busy");
        mock.failNext(
          { operationId: "create_volume_snapshot" },
          {
            status: 409,
            body: { error: { code: "volume_busy", message: "Another change is in progress." } },
            times: 2,
          },
        );
        const mark = mock.mark();
        const created = yield* stack.deploy(
          snapshotOf({ volumeId: volume, name: name("volume-snapshot-busy") }),
        );
        expect(
          mock
            .requests({ operationId: "create_volume_snapshot", since: mark })
            .map((r) => r.status),
        ).toEqual([409, 409, 202]);

        const path = `/v1/volumes/snapshots/${created.id}`;
        mock.failNext(
          { operationId: "delete_volume_snapshot", path },
          {
            status: 409,
            body: { error: { code: "volume_snapshot_busy", message: "The snapshot is busy." } },
            times: 2,
          },
        );
        const deleteMark = mock.mark();
        yield* stack.destroy();
        const deletes = mock
          .requests({ operationId: "delete_volume_snapshot", since: deleteMark })
          .filter((r) => r.path === path);
        expect(deletes.map((r) => r.status)).toEqual([409, 409, 202]);
        expect(yield* getSnapshot(created.id)).toBeUndefined();
      }),
    ),
  options,
);

failingTest.provider.skipIf(mode !== "offline")(
  "a snapshot that ends `failed` fails with WaitFailed and is deleted again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const volume = seedVolume("volume-snapshot-src-failed", failing.mock);
      failing.mock.failNext(
        { operationId: "get_volume_snapshot" },
        { status: 200, body: { id: "x", status: "failed", failure_reason: "disk error" } },
      );
      const error = yield* Effect.flip(
        stack.deploy(snapshotOf({ volumeId: volume, name: name("volume-snapshot-failed") })),
      );
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { phase?: string }).phase).toEqual("create");
      // Deleted again: the delete was accepted (the API deletes asynchronously, 202).
      const deletes = failing.mock.requests({ writes: true }).filter((r) => r.verb === "delete");
      expect(deletes.map((r) => r.status)).toEqual([202]);
      yield* stack.destroy();
    }),
  options,
);

slowTest.provider.skipIf(mode !== "offline")(
  "a snapshot still pending after the budget fails with WaitTimeout",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const volume = seedVolume("volume-snapshot-src-slow", slow.mock);
      slow.mock.failNext(
        { operationId: "get_volume_snapshot" },
        { status: 200, body: { id: "x", status: "pending" }, times: 1_000 },
      );
      const error = yield* Effect.flip(
        stack.deploy(snapshotOf({ volumeId: volume, name: name("volume-snapshot-slow") })),
      );
      expect(error._tag).toEqual("WaitTimeout");
      expect((error as { last?: { status?: string } }).last?.status).toEqual("pending");
      // Kept for the next deploy, which finds it by its marker.
      expect(slow.mock.all("cloud", "Cloud.VolumeSnapshot").filter((r) => !r.deleted)).toHaveLength(
        1,
      );
      slow.mock.reset();
      yield* stack.destroy();
    }),
  options,
);

test.provider.skipIf(mode !== "offline")(
  "the documentation examples plan",
  (stack) =>
    Effect.gen(function* () {
      const server = { id: "1" };
      const plan = yield* stack.plan(
        Effect.gen(function* () {
          const data = yield* BetterStack.Cloud.Volume("data", {
            serverId: server.id,
            sizeGb: 20,
            format: "ext4",
          });
          yield* BetterStack.Cloud.VolumeSnapshot("pre-upgrade", {
            volumeId: data.id,
            name: "pg-data-pre-upgrade",
          });
        }),
      );
      expect(Object.keys(plan.resources).sort()).toEqual(["data", "pre-upgrade"]);
    }),
  options,
);
