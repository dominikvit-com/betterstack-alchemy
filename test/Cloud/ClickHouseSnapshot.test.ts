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

// Offline, poll the mock every few milliseconds and give up after two seconds.
const waits =
  mode === "offline"
    ? Layer.succeed(WaitBudgets, { "*": { timeout: "2 seconds", interval: "10 millis" } })
    : Layer.empty;
const { test } = Test.make({ providers: providers().pipe(Layer.provide(waits)) });
const adopting = Test.make({ providers: providers().pipe(Layer.provide(waits)), adopt: true });
/** Accounts of their own for the tests that inject answers into every snapshot read. */
const failing = isolated("failing");
const failingTest = Test.make({ providers: failing.providers().pipe(Layer.provide(waits)) }).test;
const slow = isolated("slow");
const slowTest = Test.make({ providers: slow.providers().pipe(Layer.provide(waits)) }).test;

const options = {
  tags: ["provider:betterstack:cloud", mode === "live" ? "live" : "unit"],
  timeout: mode === "live" ? 3_600_000 : 60_000,
};
// The snapshot and its instance bill: live only behind BETTERSTACK_TEST_CLOUD_BILLABLE=1.
const run = test.provider.skipIf(!enabled.cloudBillable);
const offline = test.provider.skipIf(mode !== "offline");

const team = mode === "offline" ? { teamId: "t1" } : {};

const here = forFile(import.meta.path);

/**
 * Run `effect` while the mock's pending snapshots (of `account`) turn `available`.
 *
 * FIXME(spec): `spec/manual/cloud.json` has no `x-wait` on `create_clickhouse_snapshot`
 * (the reference says "After you create a snapshot, get it until its `status` is
 * `available`"), so the mock answers `pending` forever. With the wait in the spec the
 * mock settles it by itself and this goes away. Live, the API settles it.
 */
const settling = <A, E, R>(effect: Effect.Effect<A, E, R>, account = here.mock) =>
  mode !== "offline"
    ? effect
    : Effect.gen(function* () {
        const settle = Effect.sync(() => {
          for (const record of account.all("cloud", "Cloud.ClickHouseSnapshot")) {
            if (
              !record.deleted &&
              [undefined, "pending"].includes(record.attributes.status as never)
            ) {
              account.update("cloud", "Cloud.ClickHouseSnapshot", record.id, {
                status: "available",
                size_bytes: 1_073_741_824,
              });
            }
          }
        });
        const fiber = yield* Effect.forkChild(
          Effect.forever(Effect.andThen(settle, Effect.sleep("5 millis"))),
        );
        return yield* Effect.ensuring(effect, Fiber.interrupt(fiber));
      });

/** The snapshot by its own id, or `undefined` once it is gone (404 or `deleting`). */
const getSnapshot = (id: string) =>
  sdk(Cloud.getFlatClickhouseSnapshot({ id })).pipe(
    Effect.map((snapshot) => (snapshot.status === "deleting" ? undefined : snapshot)),
    Effect.catchTag("NotFound", () => Effect.undefined),
  );

const writes = () =>
  mode === "offline" ? mock.requests().filter((r) => r.method !== "GET").length : 0;

/** An instance (logical id `parent`) with one on-demand snapshot. */
const stackOf = (
  suffix: string,
  snapshot: Partial<BetterStack.Cloud.ClickHouseSnapshotProps> = {},
  parent = "Db",
) =>
  Effect.gen(function* () {
    const db = yield* BetterStack.Cloud.ClickHouse(parent, {
      ...team,
      name: name(`ch-snapshot-${suffix}-${parent.toLowerCase()}`),
      type: "CH1",
    });
    const taken = yield* BetterStack.Cloud.ClickHouseSnapshot("Snapshot", {
      clickhouseId: db.id,
      ...snapshot,
    });
    return { db, snapshot: taken };
  });

run(
  "create (waited until available), no-op, replace on a new name, list, lookup and delete",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        const snapName = name("ch-snapshot-main");
        const { db, snapshot } = yield* stack.deploy(
          stackOf("main", { name: snapName, metadata: { reason: "test" } }),
        );
        expect(snapshot.id).toEqual(expect.any(String));
        expect(snapshot.clickhouseId).toEqual(db.id);
        expect(snapshot.name).toEqual(snapName);
        expect(snapshot.status).toEqual("available");
        expect(snapshot.metadata).toEqual({ reason: "test" });
        const live = yield* getSnapshot(snapshot.id);
        expect(live?.status).toEqual("available");
        expect(live?.clickhouseId).toEqual(db.id);
        if (mode === "offline") {
          // Created through the instance's address, with the ownership marker.
          const [create] = mock.requests({ operationId: "create_clickhouse_snapshot" });
          expect(create!.path).toEqual(`/v1/clickhouse/${db.id}/snapshots`);
          const body = create!.body as { name: string; metadata: Record<string, string> };
          expect(body.name).toEqual(snapName);
          expect(body.metadata.reason).toEqual("test");
          expect(body.metadata.alchemy).toContain("/Snapshot#");
        }

        // No-op redeploy: no write reaches the API
        const before = writes();
        yield* stack.deploy(stackOf("main", { name: snapName, metadata: { reason: "test" } }));
        expect(writes()).toEqual(before);

        // No update operation: a new name takes a new snapshot and deletes the old one
        const renamed = name("ch-snapshot-main-2");
        const replaced = yield* stack.deploy(
          stackOf("main", { name: renamed, metadata: { reason: "test" } }),
        );
        expect(replaced.snapshot.id).not.toEqual(snapshot.id);
        expect(replaced.snapshot.name).toEqual(renamed);
        expect(yield* getSnapshot(snapshot.id)).toBeUndefined();
        expect((yield* getSnapshot(replaced.snapshot.id))?.name).toEqual(renamed);

        // list (Alchemy-created only) and lookup by id, by name and by name under the instance
        const provider = yield* Provider.findProvider(BetterStack.Cloud.ClickHouseSnapshot);
        expect((yield* provider.list()).map((item) => item.id)).toContain(replaced.snapshot.id);
        expect((yield* provider.lookup!({ id: replaced.snapshot.id }))?.name).toEqual(renamed);
        expect((yield* provider.lookup!({ name: renamed }))?.id).toEqual(replaced.snapshot.id);
        expect((yield* provider.lookup!({ name: renamed, clickhouseId: db.id }))?.id).toEqual(
          replaced.snapshot.id,
        );
        expect(
          yield* provider.lookup!({ name: renamed, clickhouseId: "999999999" }),
        ).toBeUndefined();

        // Delete
        yield* stack.destroy();
        expect(yield* getSnapshot(replaced.snapshot.id)).toBeUndefined();
      }),
    ),
  options,
);

offline(
  "moving the snapshot to another instance replaces it",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        const first = yield* stack.deploy(stackOf("move", {}, "Db"));
        const second = yield* stack.deploy(stackOf("move", {}, "Other"));
        expect(second.db.id).not.toEqual(first.db.id);
        expect(second.snapshot.id).not.toEqual(first.snapshot.id);
        expect(second.snapshot.clickhouseId).toEqual(second.db.id);
        expect(yield* getSnapshot(first.snapshot.id)).toBeUndefined();
        yield* stack.destroy();
        expect(yield* getSnapshot(second.snapshot.id)).toBeUndefined();
      }),
    ),
  options,
);

run(
  "a snapshot deleted out of band: an unchanged deploy doesn't notice, drift repair takes it again",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        const { snapshot } = yield* stack.deploy(stackOf("oob"));
        const drift = { name: stack.name, stage: stack.stage };
        yield* sdk(Cloud.deleteFlatClickhouseSnapshot({ id: snapshot.id }));
        yield* stack.deploy(stackOf("oob"));
        expect(yield* getSnapshot(snapshot.id)).toBeUndefined();
        const repaired = yield* Drift.repair(drift).pipe(Effect.provide(stack.state));
        expect(repaired.resources.Snapshot?.action).toEqual("recreated");
        const again = repaired.resources.Snapshot?.attr as { id: string };
        expect(again.id).not.toEqual(snapshot.id);
        expect((yield* getSnapshot(again.id))?.status).toEqual("available");
        yield* stack.destroy();
        expect(yield* getSnapshot(again.id)).toBeUndefined();
      }),
    ),
  options,
);

run(
  "the snapshot outlives its instance and is still deleted by its id",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        const { db, snapshot } = yield* stack.deploy(stackOf("parent"));
        if (mode === "offline") {
          // FIXME(mock): the mock purges an instance's snapshots with it (it removes every
          // child of a deleted parent), but "The instance's snapshots stay" and snapshots
          // "of a removed database" can still be restored. Offline the instance is put in
          // the state a delete leaves it in ("The instance's `status` becomes `destroyed`
          // at once") without that purge.
          mock.update("cloud", "Cloud.ClickHouse", db.id, { status: "destroyed" });
        } else {
          yield* sdk(Cloud.deleteClickhouse({ id: db.id }));
        }
        // The snapshot is still there, read by its own id.
        expect((yield* getSnapshot(snapshot.id))?.status).toEqual("available");
        const provider = yield* Provider.findProvider(BetterStack.Cloud.ClickHouseSnapshot);
        expect((yield* provider.lookup!({ id: snapshot.id }))?.clickhouseId).toEqual(db.id);
        yield* stack.destroy();
        expect(yield* getSnapshot(snapshot.id)).toBeUndefined();
      }),
    ),
  options,
);

adopting.test.provider.skipIf(!enabled.cloudBillable)(
  "an existing snapshot with the same name on the instance is adopted",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        const db = yield* stack.deploy(
          BetterStack.Cloud.ClickHouse("Db", {
            ...team,
            name: name("ch-snapshot-adopt"),
            type: "CH1",
          }),
        );
        const snapName = name("ch-snapshot-adopt-snap");
        const outside = yield* sdk(
          Cloud.createClickhouseSnapshot({ clickhouseId: db.id, name: snapName }),
        );
        const program = Effect.gen(function* () {
          const instance = yield* BetterStack.Cloud.ClickHouse("Db", {
            ...team,
            name: name("ch-snapshot-adopt"),
            type: "CH1",
          });
          return yield* BetterStack.Cloud.ClickHouseSnapshot("Snapshot", {
            clickhouseId: instance.id,
            name: snapName,
          });
        });
        const mark = mode === "offline" ? mock.mark() : 0;
        const adopted = yield* stack.deploy(program);
        expect(adopted.id).toEqual(String(outside.id));
        if (mode === "offline") {
          expect(mock.requests({ operationId: "create_clickhouse_snapshot", since: mark })).toEqual(
            [],
          );
        }
        yield* stack.destroy();
        expect(yield* getSnapshot(adopted.id)).toBeUndefined();
      }),
    ),
  options,
);

offline(
  "a name lookup matching two snapshots fails with AmbiguousLookup",
  () =>
    Effect.gen(function* () {
      const instance = mock.seed("cloud", "Cloud.ClickHouse", {
        name: name("ch-snapshot-amb-db"),
        status: "running",
      });
      const twice = name("ch-snapshot-amb");
      for (let i = 0; i < 2; i++) {
        mock.seed(
          "cloud",
          "Cloud.ClickHouseSnapshot",
          { name: twice, clickhouse_id: instance.id, status: "available" },
          { scope: { clickhouse_id: instance.id } },
        );
      }
      const provider = yield* Provider.findProvider(BetterStack.Cloud.ClickHouseSnapshot);
      const error = yield* Effect.flip(provider.lookup!({ name: twice }));
      expect(error._tag).toEqual("AmbiguousLookup");
    }),
  options,
);

run(
  "a rejected create fails with the typed 422",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        // The spec has no constraint the mock can check: offline it is told to refuse it.
        if (mode === "offline") {
          mock.failNext(
            { operationId: "create_clickhouse_snapshot" },
            {
              status: 422,
              body: { error: { code: "validation_failed", message: "Validation failed" } },
            },
          );
        }
        const error = yield* Effect.flip(stack.deploy(stackOf("bad", { name: "ch-snapshot-bad" })));
        expect(error._tag).toEqual("ValidationFailed");
        yield* stack.destroy();
      }),
    ),
  options,
);

offline(
  "a pending snapshot refusing the delete (409) is retried until it can be deleted",
  (stack) =>
    settling(
      Effect.gen(function* () {
        yield* stack.destroy();
        const { snapshot } = yield* stack.deploy(stackOf("busy"));
        const path = `/v1/clickhouse-snapshots/${snapshot.id}`;
        // The database snapshots document no code for it: a plain 409 (`Conflict`).
        mock.failNext(
          { operationId: "delete_flat_clickhouse_snapshot", path },
          { status: 409, times: 2 },
        );
        const mark = mock.mark();
        yield* stack.destroy();
        const deletes = mock
          .requests({ operationId: "delete_flat_clickhouse_snapshot", since: mark })
          .filter((r) => r.path === path);
        expect(deletes.map((r) => r.status)).toEqual([409, 409, 202]);
        expect(yield* getSnapshot(snapshot.id)).toBeUndefined();
      }),
    ),
  options,
);

failingTest.provider.skipIf(mode !== "offline")(
  "a snapshot that ends `failed` fails with WaitFailed and is deleted again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      failing.mock.failNext(
        { operationId: "get_flat_clickhouse_snapshot" },
        { status: 200, body: { id: "x", status: "failed", failure_reason: "disk full" } },
      );
      const error = yield* Effect.flip(stack.deploy(stackOf("failed")));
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
      slow.mock.failNext(
        { operationId: "get_flat_clickhouse_snapshot" },
        { status: 200, body: { id: "x", status: "pending" }, times: 1_000 },
      );
      const error = yield* Effect.flip(stack.deploy(stackOf("slow")));
      expect(error._tag).toEqual("WaitTimeout");
      expect((error as { last?: { status?: string } }).last?.status).toEqual("pending");
      // The pending snapshot is kept for the next deploy (its marker identifies it).
      const left = slow.mock.all("cloud", "Cloud.ClickHouseSnapshot").filter((r) => !r.deleted);
      expect(left).toHaveLength(1);
      slow.mock.reset();
      yield* stack.destroy();
    }),
  options,
);

offline(
  "the documentation examples plan",
  (stack) =>
    Effect.gen(function* () {
      const plan = yield* stack.plan(
        Effect.gen(function* () {
          const db = yield* BetterStack.Cloud.ClickHouse("db", { type: "CH1" });
          const beforeMigration = yield* BetterStack.Cloud.ClickHouseSnapshot("before-migration", {
            clickhouseId: db.id,
            name: "analytics-before-migration",
            metadata: { reason: "migration" },
          });
          return beforeMigration;
        }),
      );
      expect(Object.keys(plan.resources).sort()).toEqual(["before-migration", "db"]);
      // The JSDoc lookup example, type-checked only: a lookup resolves during a deploy
      // (see the list and lookup cases above), and this id doesn't exist.
      void BetterStack.Cloud.ClickHouseSnapshot.lookup({
        clickhouseId: "42",
        name: "analytics-before-migration",
      });
    }),
  { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 },
);
