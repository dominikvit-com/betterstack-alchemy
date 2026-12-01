/**
 * Live, billable, resumable (one phase per invocation, see `phased.ts`):
 * server and volume snapshots and their schedules, moving a volume between
 * two servers with its data, a server rescale `AM1` → `AM2`, and a server
 * replacement — on two `AM1` servers (three server creates in all: A, B,
 * and A's replacement).
 *
 * ```sh
 * export BETTERSTACK_AVAILABILITY_ZONE=us-west-2a BETTERSTACK_TEST_CLOUD=1 \
 *   BETTERSTACK_TEST_CLOUD_SERVER=1 BETTERSTACK_TEST_CLOUD_BILLABLE=1 ALCHEMY_TEST_STAGE=…
 * for phase in base changed trimmed rescale replace destroy; do
 *   BETTERSTACK_TEST_SERVER_CHANGES_PHASE=$phase BETTERSTACK_API_TOKEN=… bun run test:live \
 *     test/Cloud/live/ServerChanges.live.test.ts || break
 * done
 * ```
 *
 * Phases:
 * - `base`: servers A and B, a 1 GB ext4 volume on A (a file written to it
 *   over SSH), a snapshot of A, a daily schedule of A, a snapshot of the
 *   volume, a daily schedule of the volume, an unused placement group.
 * - `changed`: snapshots renamed / re-tagged, schedules weekly (in place);
 *   the volume moved to B (`serverId`), the file read back on B.
 * - `trimmed`: snapshots and schedules removed from the stack (deleted).
 * - `rescale`: A `AM1` → `AM2` in place, the API's statuses recorded.
 * - `replace`: A gets the placement group (create-only) and `AM1` again: a
 *   new server, the old one deleted; deploy key and ownership marker checked.
 * - `destroy`: everything, then a census.
 */
import { currentFile, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Core from "@alchemy.run/test/Core";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as BetterStack from "../../../src/index.ts";
import { WaitBudgets } from "../../../src/internal/budget.ts";
import * as Cloud from "../../../src/sdk/services/cloud.ts";
import { enabled, mode, name, providers, sdk } from "../../support/index.ts";
import { guardedDeploy, phaseFromEnv, readJson, recordTransitions, writeJson } from "./phased.ts";
import { LIVE_BUDGETS, liveProbe } from "./shared.ts";

const PHASES = ["base", "changed", "trimmed", "rescale", "replace", "destroy"] as const;
type Phase = (typeof PHASES)[number];
const phase = phaseFromEnv("BETTERSTACK_TEST_SERVER_CHANGES_PHASE", PHASES);
const active = mode === "live" && enabled.cloudBillable && phase !== undefined;

const options: Core.MakeOptions = {
  providers: providers().pipe(Layer.provide(Layer.succeed(WaitBudgets, LIVE_BUDGETS))),
};
const scratch = Core.scratchStack(options, "server-changes", currentFile());
const { test } = Test.make({ ...options, state: scratch.state });

const DATA = "l2net-volume-data";

interface Config {
  readonly snapshots: "v1" | "v2" | "none";
  readonly volumeOn: "a" | "b";
  readonly aType: "AM1" | "AM2";
  readonly aInGroup: boolean;
}

const CONFIG: Record<Exclude<Phase, "destroy">, Config> = {
  base: { snapshots: "v1", volumeOn: "a", aType: "AM1", aInGroup: false },
  changed: { snapshots: "v2", volumeOn: "b", aType: "AM1", aInGroup: false },
  trimmed: { snapshots: "none", volumeOn: "b", aType: "AM1", aInGroup: false },
  rescale: { snapshots: "none", volumeOn: "b", aType: "AM2", aInGroup: false },
  replace: { snapshots: "none", volumeOn: "b", aType: "AM1", aInGroup: true },
};

const stackFor = (config: Config) =>
  Effect.gen(function* () {
    const group = yield* BetterStack.Cloud.PlacementGroup("Group", {
      name: name("sc-group"),
      placementType: "spread",
    });
    const a = yield* BetterStack.Cloud.Server("A", {
      serverType: config.aType,
      image: "ubuntu-26-04",
      term: "monthly",
      metadata: { suite: "server-changes" },
      ...(config.aInGroup ? { placementGroupId: group.id } : {}),
    });
    const b = yield* BetterStack.Cloud.Server("B", {
      serverType: "AM1",
      image: "ubuntu-26-04",
      term: "monthly",
      metadata: { suite: "server-changes" },
    });
    const volume = yield* BetterStack.Cloud.Volume("Volume", {
      name: name("sc-volume"),
      serverId: config.volumeOn === "a" ? a.id : b.id,
      sizeGb: 1,
      format: "ext4",
      autoMount: true,
    });
    if (config.snapshots === "none") return { group, a, b, volume, snaps: undefined };
    const v2 = config.snapshots === "v2";
    const snapshot = yield* BetterStack.Cloud.Snapshot("Snapshot", {
      serverId: a.id,
      name: name(v2 ? "sc-snapshot-renamed" : "sc-snapshot"),
      metadata: { suite: "server-changes", ...(v2 ? { phase: "changed" } : {}) },
    });
    const schedule = yield* BetterStack.Cloud.ScheduledSnapshot("Schedule", {
      serverId: a.id,
      frequency: v2 ? "weekly" : "daily",
    });
    const volumeSnapshot = yield* BetterStack.Cloud.VolumeSnapshot("VolumeSnapshot", {
      volumeId: volume.id,
      name: name("sc-volume-snapshot"),
      metadata: { suite: "server-changes", ...(v2 ? { phase: "changed" } : {}) },
    });
    const volumeSchedule = yield* BetterStack.Cloud.ScheduledVolumeSnapshot("VolumeSchedule", {
      volumeId: volume.id,
      frequency: v2 ? "weekly" : "daily",
    });
    return {
      group,
      a,
      b,
      volume,
      snaps: { snapshot, schedule, volumeSnapshot, volumeSchedule },
    };
  });

interface Facts {
  aId: string;
  aDeployKeySlug?: string;
  bId: string;
  volumeId: string;
  snapshotId?: string;
  scheduleId?: string;
  volumeSnapshotId?: string;
  volumeScheduleId?: string;
  groupId: string;
  observations: Record<string, unknown>;
}
const factsFile = `${process.cwd()}/.alchemy/live/server-changes-${scratch.stage}.json`;
const facts = () => readJson<Facts>(factsFile);
const record = (patch: Partial<Facts>) => writeJson(factsFile, { ...facts(), ...patch });
const observe = (key: string, value: unknown) =>
  record({ observations: { ...facts()?.observations, [key]: value } });

const orUndefined = <A, E extends { _tag: string }>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.map((a): A | undefined => a),
    Effect.catchTag("NotFound" as never, () => Effect.succeed(undefined)),
  );

const ownerMarker = (metadata: unknown) =>
  (metadata as Record<string, string> | undefined)?.alchemy;

const run = (current: Phase) =>
  Effect.gen(function* () {
    if (current === "destroy") {
      const before = facts();
      yield* scratch.destroy();
      const servers = yield* sdk(Stream.runCollect(Cloud.listServer.items({})));
      const mine = Array.from(servers).filter(
        (s) =>
          [before?.aId, before?.bId].includes(String(s.id)) ||
          ownerMarker(s.metadata)?.includes("server-changes"),
      );
      observe(
        "destroy.servers",
        mine.map((s) => ({ id: s.id, status: s.status })),
      );
      for (const s of mine) expect(s.status).toEqual("destroyed");
      const volumes = Array.from(yield* sdk(Stream.runCollect(Cloud.listVolume.items({}))));
      const ours = volumes.filter((v) => v.name === name("sc-volume"));
      observe(
        "destroy.volumes",
        ours.map((v) => ({ id: v.id, status: v.status })),
      );
      // The volume this suite used is destroyed; a create the platform failed stays
      // listed as `failed` (the API refuses to delete it: `volume_destroyed`).
      expect(ours.find((v) => String(v.id) === before?.volumeId)?.status).toEqual("destroyed");
      expect(ours.filter((v) => v.status !== "destroyed" && v.status !== "failed")).toEqual([]);
      return;
    }
    const config = CONFIG[current];
    const { deployed: d, actions } = yield* guardedDeploy(scratch, current, stackFor(config));
    const deployed = d as unknown as {
      group: BetterStack.Cloud.PlacementGroupAttributes;
      a: BetterStack.Cloud.ServerAttributes;
      b: BetterStack.Cloud.ServerAttributes;
      volume: BetterStack.Cloud.VolumeAttributes;
      snaps?: {
        snapshot: BetterStack.Cloud.SnapshotAttributes;
        schedule: BetterStack.Cloud.ScheduledSnapshotAttributes;
        volumeSnapshot: BetterStack.Cloud.VolumeSnapshotAttributes;
        volumeSchedule: BetterStack.Cloud.ScheduledVolumeSnapshotAttributes;
      };
    };
    const { a, b, volume, snaps } = deployed;
    observe(
      `${current}.actions`,
      actions.filter((x) => x.action !== "noop"),
    );

    switch (current) {
      case "base": {
        record({
          aId: a.id,
          aDeployKeySlug: a.deployKeySlug,
          bId: b.id,
          volumeId: volume.id,
          groupId: deployed.group.id,
          snapshotId: snaps!.snapshot.id,
          scheduleId: snaps!.schedule.id,
          volumeSnapshotId: snaps!.volumeSnapshot.id,
          volumeScheduleId: snaps!.volumeSchedule.id,
        });
        // What the API really answers, for the report.
        observe("base.snapshot", yield* sdk(Cloud.getSnapshot({ id: snaps!.snapshot.id })));
        observe(
          "base.schedule",
          yield* sdk(Cloud.getScheduledSnapshot({ id: snaps!.schedule.id })),
        );
        observe(
          "base.volumeSnapshot",
          yield* sdk(Cloud.getVolumeSnapshot({ id: snaps!.volumeSnapshot.id })),
        );
        observe(
          "base.volumeSchedule",
          yield* sdk(Cloud.getScheduledVolumeSnapshot({ id: snaps!.volumeSchedule.id })),
        );
        observe("base.volume", yield* sdk(Cloud.getVolume({ id: volume.id })));
        expect(snaps!.snapshot.status).toEqual("available");
        expect(snaps!.snapshot.serverId).toEqual(a.id);
        expect(snaps!.volumeSnapshot.status).toEqual("available");
        expect(snaps!.schedule.frequency).toEqual("daily");
        expect(snaps!.volumeSchedule.frequency).toEqual("daily");
        const liveSnap = yield* sdk(Cloud.getSnapshot({ id: snaps!.snapshot.id }));
        expect(ownerMarker(liveSnap.metadata)).toEqual(expect.any(String));
        expect(liveSnap.name).toEqual(name("sc-snapshot"));
        // Lookups by name.
        const snapProvider = yield* Provider.findProvider(BetterStack.Cloud.Snapshot);
        expect((yield* snapProvider.lookup!({ name: name("sc-snapshot") }))?.id).toEqual(
          snaps!.snapshot.id,
        );
        // The volume, mounted on A: write the file.
        expect(volume.serverId).toEqual(a.id);
        const mount = yield* liveProbe.ssh(
          a,
          `findmnt -n -o TARGET ${volume.devicePath ?? ""} || true`,
        );
        observe("base.mountOnA", {
          devicePath: volume.devicePath,
          mountPath: volume.mountPath,
          findmnt: mount.stdout.trim(),
        });
        const target = mount.stdout.trim().split("\n")[0] || volume.mountPath;
        expect(target).toEqual(expect.any(String));
        yield* liveProbe.ssh(
          a,
          `echo -n ${DATA} > ${target}/probe.txt && sync && cat ${target}/probe.txt`,
        );
        break;
      }
      case "changed": {
        const f = facts()!;
        expect(snaps!.snapshot.id).toEqual(f.snapshotId);
        expect(snaps!.schedule.id).toEqual(f.scheduleId);
        expect(snaps!.volumeSnapshot.id).toEqual(f.volumeSnapshotId);
        expect(snaps!.volumeSchedule.id).toEqual(f.volumeScheduleId);
        const liveSnap = yield* sdk(Cloud.getSnapshot({ id: f.snapshotId! }));
        expect(liveSnap.name).toEqual(name("sc-snapshot-renamed"));
        expect((liveSnap.metadata as Record<string, string>).phase).toEqual("changed");
        expect(ownerMarker(liveSnap.metadata)).toEqual(expect.any(String));
        const liveVSnap = yield* sdk(Cloud.getVolumeSnapshot({ id: f.volumeSnapshotId! }));
        expect((liveVSnap.metadata as Record<string, string>).phase).toEqual("changed");
        expect((yield* sdk(Cloud.getScheduledSnapshot({ id: f.scheduleId! }))).frequency).toEqual(
          "weekly",
        );
        expect(
          (yield* sdk(Cloud.getScheduledVolumeSnapshot({ id: f.volumeScheduleId! }))).frequency,
        ).toEqual("weekly");
        // The volume moved to B, same id, data intact.
        expect(volume.id).toEqual(f.volumeId);
        const liveVolume = yield* sdk(Cloud.getVolume({ id: f.volumeId }));
        observe("changed.volume", liveVolume);
        expect(liveVolume.serverId).toEqual(b.id);
        const mount = yield* liveProbe.ssh(
          b,
          `findmnt -n -o TARGET ${volume.devicePath ?? ""} || true`,
        );
        let target = mount.stdout.trim().split("\n")[0];
        observe("changed.mountOnB", { devicePath: volume.devicePath, findmnt: target });
        if (!target) {
          // Not mounted by the platform on the new server: mount it ourselves.
          yield* liveProbe.ssh(b, `mkdir -p /mnt/l2net && mount ${volume.devicePath} /mnt/l2net`);
          target = "/mnt/l2net";
        }
        const read = yield* liveProbe.ssh(b, `cat ${target}/probe.txt`);
        expect(read.stdout).toEqual(DATA);
        // A no longer has it.
        const onA = yield* liveProbe.ssh(a, `ls ${volume.devicePath ?? "/nonexistent"} 2>&1; true`);
        observe("changed.deviceOnA", onA.stdout.trim());
        break;
      }
      case "trimmed": {
        const f = facts()!;
        expect(snaps).toBeUndefined();
        const snap = yield* orUndefined(sdk(Cloud.getSnapshot({ id: f.snapshotId! })));
        const vsnap = yield* orUndefined(sdk(Cloud.getVolumeSnapshot({ id: f.volumeSnapshotId! })));
        observe("trimmed.snapshots", {
          snap: snap?.status ?? "404",
          vsnap: vsnap?.status ?? "404",
        });
        expect(snap === undefined || snap.status === "deleting").toBe(true);
        expect(vsnap === undefined || vsnap.status === "deleting").toBe(true);
        expect(
          yield* orUndefined(sdk(Cloud.getScheduledSnapshot({ id: f.scheduleId! }))),
        ).toBeUndefined();
        expect(
          yield* orUndefined(sdk(Cloud.getScheduledVolumeSnapshot({ id: f.volumeScheduleId! }))),
        ).toBeUndefined();
        break;
      }
      case "rescale": {
        // `guardedDeploy` already ran; statuses were recorded by the poller around it (see below).
        const f = facts()!;
        expect(a.id).toEqual(f.aId);
        expect(a.serverType).toEqual("AM2");
        const live = yield* sdk(Cloud.getServer({ id: a.id }));
        expect(live.serverType).toEqual("AM2");
        expect(live.status).toEqual("running");
        expect(ownerMarker(live.metadata)).toEqual(expect.any(String));
        expect(a.deployKeySlug).toEqual(f.aDeployKeySlug);
        expect((yield* liveProbe.ssh(a, "whoami")).stdout.trim()).toEqual("root");
        observe(
          "rescale.nproc+mem",
          (yield* liveProbe.ssh(a, "nproc; free -m | awk '/^Mem:/ {print $2}'")).stdout.trim(),
        );
        break;
      }
      case "replace": {
        const f = facts()!;
        expect(a.id).not.toEqual(f.aId);
        expect(a.serverType).toEqual("AM1");
        expect(a.placementGroupId).toEqual(f.groupId);
        expect(a.deployKeySlug).not.toEqual(f.aDeployKeySlug);
        const live = yield* sdk(Cloud.getServer({ id: a.id }));
        observe("replace.newServer", {
          id: live.id,
          status: live.status,
          metadata: live.metadata,
          sshKeys: live.sshKeys,
        });
        expect(live.status).toEqual("running");
        expect(ownerMarker(live.metadata)).toEqual(expect.any(String));
        const old = yield* orUndefined(sdk(Cloud.getServer({ id: f.aId })));
        observe("replace.oldServer", old === undefined ? "404" : { status: old.status });
        expect(old === undefined || old.status === "destroyed").toBe(true);
        const oldKey = yield* orUndefined(sdk(Cloud.getSshKey({ slug: f.aDeployKeySlug! })));
        expect(oldKey).toBeUndefined();
        const newKey = yield* sdk(Cloud.getSshKey({ slug: a.deployKeySlug! }));
        expect(newKey.publicKey).toEqual(a.deployPublicKey);
        expect((yield* liveProbe.ssh(a, "whoami")).stdout.trim()).toEqual("root");
        record({ aId: a.id, aDeployKeySlug: a.deployKeySlug });
        break;
      }
    }
  });

/** The rescale phase records the server's statuses while it runs. */
const program = (current: Phase) =>
  current !== "rescale"
    ? run(current)
    : Effect.gen(function* () {
        const seen: Array<string> = [];
        const aId = facts()!.aId;
        const poller = yield* Effect.forkChild(
          recordTransitions(
            sdk(Cloud.getServer({ id: aId })),
            (s) => `${s.status}/${s.serverType}`,
            seen,
          ),
        );
        const exit = yield* Effect.exit(run(current));
        yield* Fiber.interrupt(poller);
        observe("rescale.transitions", seen);
        yield* Effect.logInfo(`rescale transitions: ${seen.join(" | ")}`);
        return yield* exit;
      });

test.skipIf(!active)(
  `server changes phase: ${phase ?? "(BETTERSTACK_TEST_SERVER_CHANGES_PHASE unset)"}`,
  Core.withProviders(program(phase ?? "destroy"), options, scratch.name),
  { tags: ["provider:betterstack:cloud", "live"], timeout: 45 * 60_000 },
);
