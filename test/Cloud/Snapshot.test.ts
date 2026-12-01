/**
 * `Cloud.Snapshot` offline: a snapshot needs a server and bills per stored
 * byte, so the whole suite runs against the mock with seeded servers (the
 * live budget is one server, whose suite is `test/Cloud/live/`). Every wait
 * polls every few milliseconds.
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
// Offline only (seeded servers); live it would also need BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(mode !== "offline" || !enabled.cloudBillable);

const here = forFile(import.meta.path);

/**
 * Run `effect` while the mock's pending snapshots (of `account`) turn `available`.
 *
 * FIXME(spec): `spec/manual/cloud.json` has no `x-wait` on `create_snapshot` (the
 * reference says "After you create a snapshot, get it until its `status` is
 * `available`"), so the mock answers it without a status forever. With the wait in
 * the spec the mock settles it by itself and this goes away.
 */
const settling = <A, E, R>(effect: Effect.Effect<A, E, R>, account = here.mock) =>
  Effect.gen(function* () {
    const settle = Effect.sync(() => {
      for (const record of account.all("cloud", "Cloud.Snapshot")) {
        if (!record.deleted && [undefined, "pending"].includes(record.attributes.status as never)) {
          account.update("cloud", "Cloud.Snapshot", record.id, {
            status: "available",
            size_bytes: 21_474_836_480,
          });
        }
      }
    });
    const fiber = yield* Effect.forkChild(
      Effect.forever(Effect.andThen(settle, Effect.sleep("5 millis"))),
    );
    return yield* Effect.ensuring(effect, Fiber.interrupt(fiber));
  });

const seedServer = (label: string, account = mock) =>
  account.seed("cloud", "server", { name: name(label), status: "running", team_id: "t1" }).id;

/** The snapshot, or `undefined` once it is gone (404 or `deleting`). */
const getSnapshot = (id: string) =>
  sdk(Cloud.getSnapshot({ id })).pipe(
    Effect.map((snapshot) => (snapshot.status === "deleting" ? undefined : snapshot)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

const writes = () => mock.requests().filter((r) => r.method !== "GET").length;

const snapshotOf = (props: BetterStack.Cloud.SnapshotProps) =>
  BetterStack.Cloud.Snapshot("Snapshot", props);

run(
  "create (waited until available), no-op, rename and retag in place, replace, list, lookup and delete",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        const server = seedServer("snapshot-host-a");
        const other = seedServer("snapshot-host-b");
        const snapName = name("snapshot-main");
        const props = { serverId: server, name: snapName, metadata: { role: "web" } };

        const created = yield* stack.deploy(snapshotOf(props));
        expect(created.id).toEqual(expect.any(String));
        expect(created.serverId).toEqual(server);
        expect(created.status).toEqual("available");
        expect(created.metadata).toEqual({ role: "web" });
        expect((yield* getSnapshot(created.id))?.name).toEqual(snapName);
        const [create] = mock.requests({ operationId: "create_snapshot" });
        const body = create!.body as { server_id: string; metadata: Record<string, string> };
        expect(body.server_id).toEqual(server);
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
          "update_snapshot",
        ]);
        const live = yield* getSnapshot(created.id);
        expect(live?.name).toEqual(`${snapName}-2`);
        expect((live?.metadata as Record<string, string> | undefined)?.role).toEqual("api");
        expect((live?.metadata as Record<string, string> | undefined)?.alchemy).toContain(
          "/Snapshot#",
        );
        expect(renamed.metadata).toEqual({ role: "api" });

        // Another server: a new snapshot, the old one deleted
        const moved = yield* stack.deploy(
          snapshotOf({
            ...props,
            serverId: other,
            name: `${snapName}-2`,
            metadata: { role: "api" },
          }),
        );
        expect(moved.id).not.toEqual(created.id);
        expect(moved.serverId).toEqual(other);
        expect(yield* getSnapshot(created.id)).toBeUndefined();

        // list (Alchemy-created only: a scheduled snapshot without the marker isn't listed)
        const scheduled = mock.seed("cloud", "Cloud.Snapshot", {
          name: name("snapshot-scheduled"),
          server_id: other,
          snapshot_type: "scheduled",
          status: "available",
        }).id;
        const provider = yield* Provider.findProvider(BetterStack.Cloud.Snapshot);
        const listed = (yield* provider.list()).map((item) => item.id);
        expect(listed).toContain(moved.id);
        expect(listed).not.toContain(scheduled);

        // lookup by id, by name, by name of one server
        expect((yield* provider.lookup!({ id: moved.id }))?.name).toEqual(`${snapName}-2`);
        expect((yield* provider.lookup!({ name: `${snapName}-2` }))?.id).toEqual(moved.id);
        expect((yield* provider.lookup!({ name: `${snapName}-2`, serverId: other }))?.id).toEqual(
          moved.id,
        );
        expect(
          yield* provider.lookup!({ name: `${snapName}-2`, serverId: server }),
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
        const props = { serverId: seedServer("snapshot-host-oob"), name: name("snapshot-oob") };
        const first = yield* stack.deploy(snapshotOf(props));
        const drift = { name: stack.name, stage: stack.stage };

        yield* sdk(Cloud.updateSnapshot({ id: first.id, name: `${props.name}-by-hand` }));
        yield* stack.deploy(snapshotOf(props));
        expect((yield* getSnapshot(first.id))?.name).toEqual(`${props.name}-by-hand`);
        const detected = yield* Drift.detect(drift).pipe(Effect.provide(stack.state));
        expect(detected.resources.Snapshot?.action).toEqual("drifted");
        const repaired = yield* Drift.repair(drift).pipe(Effect.provide(stack.state));
        expect(repaired.resources.Snapshot?.action).toEqual("repaired");
        expect((yield* getSnapshot(first.id))?.name).toEqual(props.name);

        yield* sdk(Cloud.deleteSnapshot({ id: first.id }));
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
  "the snapshot outlives its server; the attributes keep the server it was taken from",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        const server = seedServer("snapshot-host-gone");
        const props = { serverId: server, name: name("snapshot-orphan") };
        const created = yield* stack.deploy(snapshotOf(props));
        yield* sdk(Cloud.deleteServer({ id: server }));
        // "The ID of the server the snapshot was taken from, or `null` once that server is deleted."
        mock.update("cloud", "Cloud.Snapshot", created.id, { server_id: null });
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

run(
  "a server pool boots from the snapshot (snapshotId), and a new snapshot replaces the pool",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        const server = seedServer("snapshot-host-pool");
        const other = seedServer("snapshot-host-pool-2");
        const program = (serverId: string) =>
          Effect.gen(function* () {
            const golden = yield* BetterStack.Cloud.Snapshot("golden", {
              serverId,
              name: name("snapshot-golden"),
              metadata: { role: "web" },
            });
            const pool = yield* BetterStack.Cloud.ServerPool("web-pool", {
              snapshotId: golden.id,
              minSize: 1,
              maxSize: 2,
            });
            return { golden, pool };
          });
        const first = yield* stack.deploy(program(server));
        expect(first.pool.snapshotId).toEqual(first.golden.id);
        const [create] = mock.requests({ operationId: "create_server_pool" });
        expect((create!.body as { snapshot_id: string }).snapshot_id).toEqual(first.golden.id);

        // A new snapshot (of another server) replaces the pool that boots from it: the
        // pool's `snapshotId` is unresolved at plan time, so it is planned as a replace.
        const second = yield* stack.deploy(program(other));
        expect(second.golden.id).not.toEqual(first.golden.id);
        expect(second.pool.id).not.toEqual(first.pool.id);
        expect(second.pool.snapshotId).toEqual(second.golden.id);
        yield* stack.destroy();
      }),
    ),
  options,
);

adopting.test.provider.skipIf(mode !== "offline")(
  "an existing snapshot with the same name of the server is adopted and converged",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        const server = seedServer("snapshot-host-adopt");
        const snapName = name("snapshot-adopt");
        const outside = yield* sdk(Cloud.createSnapshot({ serverId: server, name: snapName }));
        const mark = mock.mark();
        const adopted = yield* stack.deploy(
          snapshotOf({ serverId: server, name: snapName, metadata: { role: "adopted" } }),
        );
        expect(adopted.id).toEqual(String(outside.id));
        expect(mock.requests({ operationId: "create_snapshot", since: mark })).toEqual([]);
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
      const twice = name("snapshot-amb");
      for (let i = 0; i < 2; i++) {
        mock.seed("cloud", "Cloud.Snapshot", { name: twice, status: "available" });
      }
      const provider = yield* Provider.findProvider(BetterStack.Cloud.Snapshot);
      const error = yield* Effect.flip(provider.lookup!({ name: twice }));
      expect(error._tag).toEqual("AmbiguousLookup");
    }),
  options,
);

run(
  "a server that can't be snapshotted fails with its typed error",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = seedServer("snapshot-host-destroyed");
      mock.failNext(
        { operationId: "create_snapshot" },
        {
          status: 409,
          body: { error: { code: "server_destroyed", message: "The server is destroyed." } },
        },
      );
      const error = yield* Effect.flip(
        stack.deploy(snapshotOf({ serverId: server, name: name("snapshot-destroyed") })),
      );
      expect(error._tag).toEqual("ServerDestroyed");
      yield* stack.destroy();
    }),
  options,
);

run(
  "a server busy with another snapshot is retried; a snapshot still being taken delays its delete",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        const server = seedServer("snapshot-host-busy");
        mock.failNext(
          { operationId: "create_snapshot" },
          {
            status: 409,
            body: { error: { code: "server_snapshotting", message: "Snapshot in progress." } },
            times: 2,
          },
        );
        const mark = mock.mark();
        const created = yield* stack.deploy(
          snapshotOf({ serverId: server, name: name("snapshot-busy") }),
        );
        expect(
          mock.requests({ operationId: "create_snapshot", since: mark }).map((r) => r.status),
        ).toEqual([409, 409, 202]);

        const path = `/v1/snapshots/${created.id}`;
        mock.failNext(
          { operationId: "delete_snapshot", path },
          {
            status: 409,
            body: { error: { code: "snapshot_busy", message: "The snapshot is busy." } },
            times: 2,
          },
        );
        const deleteMark = mock.mark();
        yield* stack.destroy();
        const deletes = mock
          .requests({ operationId: "delete_snapshot", since: deleteMark })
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
      const server = seedServer("snapshot-host-failed", failing.mock);
      failing.mock.failNext(
        { operationId: "get_snapshot" },
        { status: 200, body: { id: "x", status: "failed", failure_reason: "disk error" } },
      );
      const error = yield* Effect.flip(
        stack.deploy(snapshotOf({ serverId: server, name: name("snapshot-failed") })),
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
      const server = seedServer("snapshot-host-slow", slow.mock);
      slow.mock.failNext(
        { operationId: "get_snapshot" },
        { status: 200, body: { id: "x", status: "pending" }, times: 1_000 },
      );
      const error = yield* Effect.flip(
        stack.deploy(snapshotOf({ serverId: server, name: name("snapshot-slow") })),
      );
      expect(error._tag).toEqual("WaitTimeout");
      expect((error as { last?: { status?: string } }).last?.status).toEqual("pending");
      // Kept for the next deploy, which finds it by its marker.
      expect(slow.mock.all("cloud", "Cloud.Snapshot").filter((r) => !r.deleted)).toHaveLength(1);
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
          const golden = yield* BetterStack.Cloud.Snapshot("golden", {
            serverId: server.id,
            name: "web-golden",
            metadata: { role: "web" },
          });
          yield* BetterStack.Cloud.ServerPool("web-pool", {
            snapshotId: golden.id,
            minSize: 1,
            maxSize: 2,
          });
        }),
      );
      expect(Object.keys(plan.resources).sort()).toEqual(["golden", "web-pool"]);
    }),
  options,
);
