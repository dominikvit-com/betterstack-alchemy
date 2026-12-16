/**
 * `Cloud.Volume` offline: a volume needs a server, and the live budget is one
 * server, so live coverage is in `test/Cloud/live/SharedServer.live.test.ts`.
 * Servers are seeded into the mock; every wait polls every few milliseconds.
 */
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as BetterStack from "../../src/index.ts";
import { WaitBudgets } from "../../src/internal/budget.ts";
import { withoutOwner } from "../../src/internal/ownership.ts";
import * as Cloud from "../../src/sdk/services/cloud.ts";
import { forFile, mode, name, providers } from "../support/index.ts";

/**
 * This file's mock account, bound explicitly: the bare `mock` / `sdk` helpers
 * find the caller's file on the stack, which fails intermittently under load.
 */
const { mock, sdk } = forFile(import.meta.path);

const fast = (budgets: WaitBudgets) =>
  providers().pipe(Layer.provide(Layer.succeed(WaitBudgets, budgets)));
const FAST: WaitBudgets = { "*": { timeout: "10 seconds", interval: "5 millis" } };
const { test } = Test.make({ providers: fast(FAST) });
const adopting = Test.make({ providers: fast(FAST), adopt: true });

const options = { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 };
const alone = { ...options, exclusive: true };
const run = test.provider.skipIf(mode !== "offline");

const seedServer = (label: string) =>
  mock.seed("cloud", "server", { name: name(label), status: "running", team_id: "t1" }).id;

const getVolume = (id: string) =>
  sdk(Cloud.getVolume({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));
const isGone = (id: string) =>
  Effect.map(getVolume(id), (v) => v === undefined || v.status === "destroyed");
const writes = () => mock.requests().filter((r) => r.method !== "GET");
const opsSince = (mark: number) =>
  mock
    .requests({ since: mark } as never)
    .map((r) => r.operationId ?? "")
    .filter((op) => op !== "get_volume" && op !== "list_volume");

run(
  "create attached, no-op, rename, grow, move, detach, re-attach, list, lookup and delete while attached",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      mock.setPolls({ create_volume: 3, attach_volume: 2, detach_volume: 2, resize_volume: 2 });
      const server = { id: seedServer("volume-host-a") };
      const other = { id: seedServer("volume-host-b") };
      const volumeName = name("volume-data");
      const deploy = (props: Partial<BetterStack.Cloud.VolumeProps>) =>
        stack.deploy(
          BetterStack.Cloud.Volume("data", {
            name: volumeName,
            serverId: server.id,
            sizeGb: 10,
            format: "ext4",
            autoMount: true,
            ...props,
          }),
        );

      // Create: waits until attached to the server.
      const volume = yield* deploy({});
      expect(volume.id).toEqual(expect.any(String));
      expect(volume.status).toEqual("attached");
      expect(volume.serverId).toEqual(server.id);
      expect(volume.sizeGb).toEqual(10);
      // The server's team: a global API token must name it.
      const sent = mock.requests({ operationId: "create_volume" }).at(-1);
      expect((sent?.body as { team_id?: string } | undefined)?.team_id).toEqual("t1");
      expect((yield* getVolume(volume.id))?.status).toEqual("attached");

      // No-op
      let before = writes().length;
      yield* deploy({});
      expect(writes().length).toEqual(before);

      // Rename and tags in place.
      let mark = mock.mark();
      const renamed = yield* deploy({ name: `${volumeName}-2`, metadata: { tier: "hot" } });
      expect(opsSince(mark)).toEqual(["update_volume"]);
      expect(renamed.id).toEqual(volume.id);
      expect((yield* getVolume(volume.id))?.name).toEqual(`${volumeName}-2`);
      const kept = { name: `${volumeName}-2`, metadata: { tier: "hot" } };

      // Grow: resize, wait until the new size settles.
      mark = mock.mark();
      const grown = yield* deploy({ ...kept, sizeGb: 20 });
      expect(opsSince(mark)).toEqual(["resize_volume"]);
      expect(grown.sizeGb).toEqual(20);
      expect(grown.status).toEqual("attached");
      expect((yield* getVolume(volume.id))?.sizeGb).toEqual(20);
      before = writes().length;
      yield* deploy({ ...kept, sizeGb: 20 });
      expect(writes().length).toEqual(before);

      // Shrink is refused with a typed error, before any write.
      mark = mock.mark();
      const shrink = yield* Effect.flip(deploy({ ...kept, sizeGb: 15 }));
      expect(shrink._tag).toEqual("VolumeShrinkRefused");
      expect(opsSince(mark)).toEqual([]);
      expect((yield* getVolume(volume.id))?.sizeGb).toEqual(20);

      // Move to another server: detach, then attach, each waited for.
      mark = mock.mark();
      const moved = yield* deploy({ ...kept, sizeGb: 20, serverId: other.id });
      expect(opsSince(mark)).toEqual(["detach_volume", "attach_volume"]);
      expect(moved.serverId).toEqual(other.id);
      expect(moved.status).toEqual("attached");
      expect((yield* getVolume(volume.id))?.serverId).toEqual(other.id);
      before = writes().length;
      yield* deploy({ ...kept, sizeGb: 20, serverId: other.id });
      expect(writes().length).toEqual(before);

      // Detach.
      mark = mock.mark();
      const detached = yield* deploy({ ...kept, sizeGb: 20, serverId: null });
      expect(opsSince(mark)).toEqual(["detach_volume"]);
      expect(detached.status).toEqual("available");
      expect(detached.serverId ?? null).toEqual(null);
      before = writes().length;
      yield* deploy({ ...kept, sizeGb: 20, serverId: null });
      expect(writes().length).toEqual(before);

      // Re-attach.
      const back = yield* deploy({ ...kept, sizeGb: 20 });
      expect(back.serverId).toEqual(server.id);

      // list and lookup
      const provider = yield* Provider.findProvider(BetterStack.Cloud.Volume);
      expect((yield* provider.list()).map((v) => v.id)).toContain(volume.id);
      expect((yield* provider.lookup!({ id: volume.id }))?.name).toEqual(`${volumeName}-2`);

      // Delete while attached: detached first, then deleted and waited until gone.
      mark = mock.mark();
      yield* stack.destroy();
      expect(opsSince(mark)).toEqual(["detach_volume", "delete_volume"]);
      expect(yield* isGone(volume.id)).toBe(true);
    }),
  alone,
);

run(
  "the documented examples: create formatted, then grow and move",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = { id: seedServer("volume-doc-a") };
      const other = { id: seedServer("volume-doc-b") };
      const volume = yield* stack.deploy(
        BetterStack.Cloud.Volume("data", {
          serverId: server.id,
          sizeGb: 10,
          format: "ext4",
          autoMount: true,
        }),
      );
      expect(volume.format).toEqual("ext4");
      const moved = yield* stack.deploy(
        BetterStack.Cloud.Volume("data", {
          serverId: other.id,
          sizeGb: 20,
          format: "ext4",
          autoMount: true,
        }),
      );
      expect([moved.id, moved.serverId, moved.sizeGb]).toEqual([volume.id, other.id, 20]);
      const off = yield* stack.deploy(
        BetterStack.Cloud.Volume("data", {
          serverId: null,
          sizeGb: 20,
          format: "ext4",
          autoMount: true,
        }),
      );
      expect(off.serverId ?? null).toEqual(null);
      yield* stack.destroy();
      expect(yield* isGone(volume.id)).toBe(true);
    }),
  options,
);

run(
  "replace via a create-only field (format)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = seedServer("volume-replace-host");
      const first = yield* stack.deploy(
        BetterStack.Cloud.Volume("data", { serverId: server, sizeGb: 5, format: "ext4" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Cloud.Volume("data", { serverId: server, sizeGb: 5, format: "xfs" }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.format).toEqual("xfs");
      expect(yield* isGone(first.id)).toBe(true);
      yield* stack.destroy();
      expect(yield* isGone(second.id)).toBe(true);
    }),
  options,
);

run(
  "a volume deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = seedServer("volume-oob-host");
      const first = yield* stack.deploy(
        BetterStack.Cloud.Volume("data", { serverId: server, sizeGb: 5, metadata: { v: "1" } }),
      );
      yield* sdk(Cloud.detachVolume({ id: first.id }));
      mock.settle();
      yield* sdk(Cloud.deleteVolume({ id: first.id }));
      mock.settle();
      const again = yield* stack.deploy(
        BetterStack.Cloud.Volume("data", { serverId: server, sizeGb: 5, metadata: { v: "2" } }),
      );
      expect(again.id).not.toEqual(first.id);
      expect(withoutOwner((yield* getVolume(again.id))?.metadata)).toEqual({ v: "2" });
      yield* stack.destroy();
      expect(yield* isGone(again.id)).toBe(true);
    }),
  options,
);

adopting.test.provider.skipIf(mode !== "offline")(
  "an existing volume with the same name is adopted",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = seedServer("volume-adopt-host");
      const volumeName = name("volume-adopt");
      const existing = yield* sdk(
        Cloud.createVolume({ name: volumeName, serverId: server, sizeGb: 5 }),
      );
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.Volume("data", {
          name: volumeName,
          serverId: server,
          sizeGb: 5,
          metadata: { from: "stack" },
        }),
      );
      expect(adopted.id).toEqual(String(existing.id));
      expect(withoutOwner((yield* getVolume(adopted.id))?.metadata)).toEqual({ from: "stack" });
      yield* stack.destroy();
      expect(yield* isGone(adopted.id)).toBe(true);
    }),
  options,
);

run(
  "a create without a server fails with a typed error before any write",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const mark = mock.mark();
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Cloud.Volume("loose", { sizeGb: 5 })),
      );
      expect(error._tag).toEqual("VolumeServerRequired");
      expect(opsSince(mark)).toEqual([]);
      yield* stack.destroy();
    }),
  options,
);

run(
  "a size the API rejects fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = seedServer("volume-bad-host");
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Cloud.Volume("bad", { serverId: server, sizeGb: 0 })),
      );
      expect(error._tag).toEqual("ValidationFailed");
      yield* stack.destroy();
    }),
  options,
);

run(
  "a volume that ends up available instead of attached is a typed WaitFailed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = seedServer("volume-fail-host");
      // Settled `available` on every read (past the grace reads after the action).
      mock.failNext(
        { operationId: "get_volume" },
        { status: 200, body: { status: "available", failure_reason: "host full" }, times: 3 },
      );
      const mark = mock.mark();
      const error = yield* Effect.flip(
        stack.deploy(BetterStack.Cloud.Volume("unlucky", { serverId: server, sizeGb: 5 })),
      );
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { message: string }).message).toContain("host full");
      // The failed volume is deleted, not left billing (finding Y5).
      const ops = mock.requests({ since: mark } as never).map((r) => r.operationId);
      expect(ops).toContain("create_volume");
      expect(ops).toContain("delete_volume");
      const left = mock
        .all("cloud", "volume")
        .filter((v) => !v.deleted && v.attributes.status !== "destroyed");
      expect(left.filter((v) => String(v.attributes.name ?? "").includes("unlucky"))).toEqual([]);
      yield* stack.destroy();
    }),
  alone,
);

run(
  "a volume whose create ends `failed` is dead: not deleted (the API refuses with volume_destroyed), not re-found by the next deploy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = seedServer("volume-dead-host");
      // Observed live 2026-12-01: the create answers, the volume turns `failed` within
      // seconds ("Volume provisioning failed. Please try again in a few moments."), and a
      // delete of it answers 409 `volume_destroyed`. It keeps being listed as `failed`.
      const reason = "Volume provisioning failed. Please try again in a few moments.";
      mock.failNext(
        { operationId: "get_volume" },
        {
          status: 200,
          body: { status: "failed", server_id: null, failure_reason: reason },
          times: 3,
        },
      );
      mock.failNext(
        { operationId: "delete_volume" },
        {
          status: 409,
          body: { error: { code: "volume_destroyed", message: "Volume has been destroyed." } },
        },
      );
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.Volume("dead", {
            name: name("volume-dead"),
            serverId: server,
            sizeGb: 1,
          }),
        ),
      );
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { message: string }).message).toContain(reason);
      const dead = mock
        .all("cloud", "volume")
        .filter((v) => !v.deleted && v.attributes.name === name("volume-dead"));
      expect(dead.length).toEqual(1);
      mock.update("cloud", "volume", dead[0]!.id, { status: "failed", server_id: null });
      // The next deploy creates a fresh volume instead of re-finding the dead one by its marker.
      const volume = yield* stack.deploy(
        BetterStack.Cloud.Volume("dead", {
          name: name("volume-dead"),
          serverId: server,
          sizeGb: 1,
        }),
      );
      expect(volume.id).not.toEqual(dead[0]!.id);
      expect(volume.status).toEqual("attached");
      yield* stack.destroy();
      expect(mock.get("cloud", "volume", dead[0]!.id)?.attributes.status).toEqual("failed");
    }),
  alone,
);

run(
  "right after an action the old state is not a failure: a first read still `available` after the create is waited out (finding Y7)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = seedServer("volume-stale-read-host");
      mock.failNext(
        { operationId: "get_volume" },
        { status: 200, body: { status: "available" }, times: 1 },
      );
      const volume = yield* stack.deploy(
        BetterStack.Cloud.Volume("stale-read", { serverId: server, sizeGb: 5 }),
      );
      expect(volume.status).toEqual("attached");
      yield* stack.destroy();
    }),
  alone,
);

run(
  "delete waits until the volume is gone, also when the API answers the delete before it finishes",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = seedServer("volume-slow-delete-host");
      const volume = yield* stack.deploy(
        BetterStack.Cloud.Volume("slow-delete", { serverId: server, sizeGb: 5 }),
      );
      // The API accepts the delete (202) but the volume is still there; it goes away later.
      mock.failNext({ operationId: "delete_volume" }, { status: 202, body: {} });
      let removedAt = 0;
      const release = Effect.gen(function* () {
        for (let i = 0; i < 2000; i++) {
          if (mock.requests().some((r) => r.operationId === "delete_volume")) break;
          yield* Effect.sleep("2 millis");
        }
        yield* Effect.sleep("150 millis");
        mock.update("cloud", "volume", volume.id, { status: "deleting" });
        yield* Effect.sleep("150 millis");
        mock.remove("cloud", "volume", volume.id);
        removedAt = Date.now();
      });
      const [destroyedAt] = yield* Effect.all(
        [stack.destroy().pipe(Effect.map(() => Date.now())), release],
        { concurrency: 2 },
      );
      expect(removedAt).toBeGreaterThan(0);
      expect(destroyedAt).toBeGreaterThanOrEqual(removedAt);
      expect(yield* isGone(volume.id)).toBe(true);
    }),
  alone,
);

run(
  "autoMount replaces the volume; writing the volumeType the API filled in explicitly does not",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = seedServer("volume-automount-host");
      // The live API fills `volume_type` ("nvme") on a create that leaves it out; the mock doesn't.
      const fill = Effect.sync(() => {
        for (const v of mock.all("cloud", "volume")) {
          if (!v.deleted && v.attributes.volume_type == null) {
            mock.update("cloud", "volume", v.id, { volume_type: "nvme" });
          }
        }
      }).pipe(Effect.repeat(Schedule.spaced("1 millis")), Effect.andThen(Effect.never));
      const first = yield* Effect.raceFirst(
        stack.deploy(
          BetterStack.Cloud.Volume("auto", { serverId: server, sizeGb: 5, format: "ext4" }),
        ),
        fill,
      );
      expect(first.volumeType).toEqual("nvme");
      const mark = mock.mark();
      const same = yield* stack.deploy(
        BetterStack.Cloud.Volume("auto", {
          serverId: server,
          sizeGb: 5,
          format: "ext4",
          volumeType: "nvme",
        }),
      );
      expect(same.id).toEqual(first.id);
      expect(opsSince(mark)).not.toContain("create_volume");
      const second = yield* stack.deploy(
        BetterStack.Cloud.Volume("auto", {
          serverId: server,
          sizeGb: 5,
          format: "ext4",
          volumeType: "nvme",
          autoMount: true,
        }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.autoMount).toBe(true);
      expect(yield* isGone(first.id)).toBe(true);
      yield* stack.destroy();
    }),
  options,
);

run(
  "a replacement keeping an explicit name deletes the old volume first (names are unique)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = seedServer("volume-named-replace-host");
      const volumeName = name("volume-named-replace");
      const first = yield* stack.deploy(
        BetterStack.Cloud.Volume("named", {
          name: volumeName,
          serverId: server,
          sizeGb: 5,
          format: "ext4",
        }),
      );
      const mark = mock.mark();
      const second = yield* stack.deploy(
        BetterStack.Cloud.Volume("named", {
          name: volumeName,
          serverId: server,
          sizeGb: 5,
          format: "xfs",
        }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.name).toEqual(volumeName);
      const ops = opsSince(mark);
      expect(ops.indexOf("delete_volume")).toBeGreaterThanOrEqual(0);
      expect(ops.indexOf("delete_volume")).toBeLessThan(ops.indexOf("create_volume"));
      yield* stack.destroy();
    }),
  options,
);
