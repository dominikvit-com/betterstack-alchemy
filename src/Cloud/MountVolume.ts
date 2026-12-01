// Adapted from @alchemy.run/hetzner@2.0.0-beta.87 (Apache-2.0), src/MountVolume.ts; modified.
import { readFileSync } from "node:fs";
import * as Binding from "alchemy/Binding";
import type { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ServerBinding } from "./Server.ts";
import type { Volume } from "./Volume.ts";

/**
 * What a mount path may be: absolute, letters, digits, `.`, `_`, `-` and `/`,
 * no `..` segment. It goes into a systemd unit (`RequiresMountsFor=`, where a
 * newline would inject directives and `%` expands), an `/etc/fstab` line
 * (where a space shifts fields) and shell scripts, so anything else is
 * refused with {@link MountPathInvalid} before anything runs.
 */
export const isValidMountPath = (path: string): boolean =>
  /^\/[A-Za-z0-9._/-]+$/.test(path) && !path.split("/").includes("..");

/** A `Cloud.MountVolume` path that isn't a plain absolute path ({@link isValidMountPath}). */
export class MountPathInvalid extends Data.TaggedError("MountPathInvalid")<{
  readonly message: string;
  readonly path: string;
}> {}

/** Options of {@link MountVolume}. */
export interface MountVolumeOptions {
  /**
   * Absolute path on the server the volume is mounted at (e.g. `/data`):
   * letters, digits, `.`, `_`, `-` and `/` only ({@link isValidMountPath});
   * anything else fails the deploy with {@link MountPathInvalid}.
   */
  path: string;
}

/**
 * Runtime view of a volume mounted into a `Cloud.Service`: the path and the
 * device.
 */
export interface MountedVolume {
  /** Mount path on the server (same value as {@link MountVolumeOptions.path}). */
  path: string;
  /**
   * The block device mounted at {@link path}, as the server's kernel reports
   * it (`/proc/self/mounts`, e.g. `/dev/sdb`), read when the running Service
   * binds the volume. `""` at deploy time (the volume is attached and mounted
   * later in the same deploy) and when nothing is mounted at the path.
   */
  device: string;
}

/**
 * What a `Cloud.Service` collects from what binds to it: env and volumes to
 * attach and mount. Same shape as the `Cloud.Server` binding contract.
 */
export type ServiceBinding = ServerBinding;

/** Undo the octal escapes `/proc/mounts` uses for space, tab, newline and backslash. */
const unescapeMountField = (field: string) =>
  field.replaceAll(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );

/** The source mounted at `path` in a `/proc/self/mounts` text, or `""`. */
export const deviceMountedAt = (path: string, mounts: string): string => {
  let device = "";
  for (const line of mounts.split("\n")) {
    const [source, target] = line.split(" ");
    if (source !== undefined && target !== undefined && unescapeMountField(target) === path) {
      device = unescapeMountField(source); // the last one wins: it is the one on top
    }
  }
  return device;
};

/** At runtime on the server: the device mounted at `path` now. */
const runtimeDevice = (path: string): string => {
  try {
    return deviceMountedAt(path, readFileSync("/proc/self/mounts", "utf8"));
  } catch {
    return "";
  }
};

const isService = (value: unknown): value is Resource<string, any, any, ServiceBinding> =>
  typeof value === "object" &&
  value !== null &&
  (value as { Type?: string }).Type === "BetterStack.Cloud.Service";

/**
 * Mount a Better Stack Cloud volume into a `Cloud.Service`, the port of
 * `@alchemy.run/hetzner`'s `MountVolume`.
 *
 * `yield* BetterStack.Cloud.MountVolume(volume, { path: "/data" })` inside
 * a Service's implementation registers `{ volumes: [{ volumeId, path }] }`
 * on the Service. On deploy the Service attaches the volume to its server
 * through the Cloud API (detaching it from another server first), then over
 * SSH creates the directory, mounts the device and appends an `/etc/fstab`
 * line (`defaults,nofail`) so the mount survives reboots; the unit gets
 * `RequiresMountsFor=<path>`. Every step is idempotent, and two Services
 * mounting the same `(volume, path)` on one server share one attach and
 * one mount.
 *
 * Mounts are reference-counted per unit: when a Service stops binding the
 * volume (the binding is removed or the Service is deleted) and no other
 * Service on the server uses that path, the volume is unmounted and its
 * `/etc/fstab` line removed. The volume stays attached: detaching it is the
 * `Cloud.Volume`'s business (`serverId: null`).
 *
 * The volume needs a filesystem (`format: "ext4"` or `"xfs"`); an
 * unformatted one fails the deploy with `MountVolumeError` (`reason:
 * "unformatted"`). A volume created with `autoMount: true` is mounted by the
 * server under `/mnt` first; the Service moves it to `path`. Give the
 * `Cloud.Volume` the Service's `serverId` (or leave `serverId` out after
 * create) so the two don't fight over the attachment.
 *
 * Bound anywhere else than a `Cloud.Service` (no host, or a `Cloud.Server`
 * host) it only returns the path and device: `Cloud.Server` declares the
 * same binding contract but does not act on it.
 *
 * ### Mounting volumes
 * **Example:** Share a volume between two Services
 * ```typescript
 * const volume = yield* BetterStack.Cloud.Volume("data", {
 *   serverId: server.id,
 *   sizeGb: 10,
 *   format: "ext4",
 * });
 * const mount = yield* BetterStack.Cloud.MountVolume(volume, { path: "/data" });
 * // mount.path === "/data"
 * // mount.device: the device mounted at /data, read on the server at runtime ("" at deploy)
 * ```
 *
 * @see https://betterstack.com/docs/cloud/volumes/volumes/
 *
 * @binding
 * @product Cloud
 */
export interface MountVolume extends Binding.Service<
  MountVolume,
  "BetterStack.Cloud.MountVolume",
  (volume: Volume, options: MountVolumeOptions) => Effect.Effect<MountedVolume>
> {}

export const MountVolume = Binding.Service<MountVolume>("BetterStack.Cloud.MountVolume");

/** The {@link MountVolume} implementation: provide it to the Service's implementation. */
export const MountVolumeLive = Layer.effect(
  MountVolume,
  Effect.succeed(
    Effect.fn(function* (volume: Volume, options: MountVolumeOptions) {
      // The Volume resource's `devicePath` here is a deploy-time Output, not a string: the
      // device is only known on the server, at runtime (finding Y14).
      const device = globalThis.__ALCHEMY_RUNTIME__ ? runtimeDevice(options.path) : "";
      if (!globalThis.__ALCHEMY_RUNTIME__) {
        const host = yield* Binding.Host;
        if (isService(host)) {
          yield* host.bind`Allow(${host}, BetterStack.Cloud.MountVolume(${volume}))`({
            volumes: [{ volumeId: volume.id, path: options.path }],
          });
        }
      }
      return { path: options.path, device };
    }),
  ),
);
